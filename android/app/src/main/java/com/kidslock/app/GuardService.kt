package com.kidslock.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject

/** 항상 돌아가는 감시 서비스: 규칙 동기화, 사용량 계산·보고, 앞 화면 앱 판정 */
class GuardService : LifecycleService() {
    private lateinit var prefs: Prefs
    private lateinit var api: Api
    private var loop: Job? = null
    private var lastSync = 0L
    private var lastReport = 0L
    private var lastUsage = 0L
    private var lastNotify = ""
    private var knownRequestStatus = HashMap<Long, String>()

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        api = Api(prefs)
        createChannels(this)
        val n = notification("보호 중")
        ServiceCompat.startForeground(
            this, NOTIFY_ID, n,
            if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0,
        )
        prefs.policy()?.let { Guard.setPolicy(this, it) }
        loop = lifecycleScope.launch { run() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        Guard.requestSync()
        return START_STICKY
    }

    private suspend fun run() {
        while (lifecycleScope.isActive) {
            val wake = withTimeoutOrNull(1000) { Guard.syncRequests.receive() } != null
            if (!prefs.paired) { delay(1000); continue }
            val now = System.currentTimeMillis()
            val pending = Guard.ui.value.policy?.requests?.any { it.status == "pending" } == true

            if (Device.hasUsageAccess(this) && (now - lastUsage > 10_000 || wake)) {
                runCatching { Device.todayUsage(this) }.getOrNull()?.let { (usage, fg) -> Guard.setUsage(this, usage, fg) }
                lastUsage = now
            }
            if (wake || now - lastSync > (if (pending) 5_000 else 30_000)) { sync(); lastSync = now }
            if (now - lastReport > 60_000) { report(); lastReport = now }

            if (Device.isInteractive(this)) {
                val fg = if (Device.hasAccessibility(this)) Guard.accessibilityForeground ?: Guard.ui.value.foreground
                else if (Device.hasUsageAccess(this)) Device.foregroundFromEvents(this) else null
                Guard.enforce(this, fg)
            }
            updateNotification()
        }
    }

    private suspend fun sync() {
        try {
            val json = api.policy()
            val before = prefs.policy()?.version
            prefs.policyJson = json.toString()
            val s = PolicyState.parse(json)
            // 부모가 웹에서 규칙·잠금을 바꾸면 기기의 관리 모드(제한 멈춤)를 끝내 바로 반영한다
            if (before != null && s.version > before && prefs.adminUntil > System.currentTimeMillis()) {
                prefs.adminUntil = 0
                lastReport = 0   // 바뀐 상태를 곧 웹에 알림
            }
            prefs.deviceName = s.deviceName
            notifyDecisions(s)
            Guard.setPolicy(this, s)
        } catch (e: ApiException) {
            if (e.status == 401) {
                // 부모가 웹에서 기기를 삭제함 → 연결 해제하고 제한을 멈춘다
                prefs.unpair()
                Guard.setPolicy(this, null, e.message)
                stopSelf()
            } else Guard.setPolicy(this, Guard.ui.value.policy, e.message)
        } catch (e: Exception) {
            Guard.setPolicy(this, Guard.ui.value.policy, "서버에 연결할 수 없어요 (마지막 규칙으로 동작 중)")
        }
    }

    private fun notifyDecisions(s: PolicyState) {
        for (r in s.requests) {
            val before = knownRequestStatus[r.id]
            if (before == "pending" && r.status != "pending") {
                val text = if (r.status == "approved") "부모님이 ${r.decidedMinutes}분 허락했어요! 🎉" else "부모님이 이번에는 안 된대요"
                val nm = getSystemService(NotificationManager::class.java)
                nm.notify(
                    REQUEST_NOTIFY_ID + r.id.toInt(),
                    NotificationCompat.Builder(this, CHANNEL_REQUEST).setSmallIcon(R.drawable.ic_notify)
                        .setContentTitle(text).setContentText(r.note.ifBlank { "키즈락" })
                        .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(true).build(),
                )
            }
            knownRequestStatus[r.id] = r.status
        }
    }

    private suspend fun report() {
        val ui = Guard.ui.value
        val body = JSONObject()
            .put("date", Device.today())
            .put("usage", JSONArray().apply {
                ui.usage.filter { it.value >= 1000 && it.key != packageName }.forEach { (pkg, ms) ->
                    put(JSONObject().put("app", pkg).put("label", Device.label(this@GuardService, pkg)).put("seconds", ms / 1000))
                }
            })
            .put("status", JSONObject()
                .put("currentApp", ui.foreground)
                .put("currentLabel", ui.foreground?.let { Device.label(this, it) })
                .put("blocked", !ui.decision.allowed)
                .put("reason", ui.decision.reason.name)
                .put("countedSeconds", ui.countedSeconds)
                .put("protectionOff", !Device.hasAccessibility(this) || !Device.hasUsageAccess(this))
                .put("permissions", JSONObject()
                    .put("usage", Device.hasUsageAccess(this)).put("accessibility", Device.hasAccessibility(this))
                    .put("overlay", Device.hasOverlay(this)).put("admin", Device.isAdmin(this)).put("sms", Device.hasSms(this)))
                .put("adminMode", prefs.adminUntil > System.currentTimeMillis())
                .put("adminUntil", prefs.adminUntil)
                .put("appVersion", BuildConfig.VERSION_NAME)
                .put("model", "${Build.MANUFACTURER} ${Build.MODEL}"))
        // 설치 앱 목록은 하루 한 번 (부모가 웹에서 허용/차단 앱을 고를 수 있게)
        if (prefs.lastAppsReport != Device.today()) {
            body.put("apps", JSONArray().apply {
                Device.launchableApps(this@GuardService).forEach { put(JSONObject().put("app", it.pkg).put("label", it.label)) }
            })
        }
        runCatching {
            api.report(body)
            if (body.has("apps")) prefs.lastAppsReport = Device.today()
        }
    }

    private fun updateNotification() {
        val ui = Guard.ui.value
        val s = ui.policy
        val text = when {
            prefs.adminUntil > System.currentTimeMillis() -> "관리 모드 (제한 멈춤)"
            s == null -> "규칙을 받는 중"
            s.grants.unlockUntil > System.currentTimeMillis() -> "잠금 해제 중"
            s.policy.mode == "locked" -> "잠금"
            s.policy.mode == "whitelist" -> "허용 앱만 사용 가능"
            s.policy.dailyLimitMinutes != null -> {
                val extra = if (s.grants.date == Device.today()) s.grants.extraMinutes else 0
                "오늘 ${ui.countedSeconds / 60}분 / ${s.policy.dailyLimitMinutes + extra}분"
            }
            else -> "오늘 ${ui.countedSeconds / 60}분 사용"
        }
        if (text == lastNotify) return
        lastNotify = text
        getSystemService(NotificationManager::class.java).notify(NOTIFY_ID, notification(text))
    }

    private fun notification(text: String): Notification =
        NotificationCompat.Builder(this, CHANNEL_GUARD)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle("키즈락")
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE))
            .build()

    companion object {
        const val NOTIFY_ID = 1
        const val REQUEST_NOTIFY_ID = 1000
        const val CHANNEL_GUARD = "guard"
        const val CHANNEL_REQUEST = "request"

        fun start(ctx: Context) {
            if (!Prefs(ctx).paired) return
            runCatching { ctx.startForegroundService(Intent(ctx, GuardService::class.java)) }
        }

        fun createChannels(ctx: Context) {
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(CHANNEL_GUARD, "보호 상태", NotificationManager.IMPORTANCE_LOW))
            nm.createNotificationChannel(NotificationChannel(CHANNEL_REQUEST, "조르기 결과", NotificationManager.IMPORTANCE_HIGH))
        }
    }
}
