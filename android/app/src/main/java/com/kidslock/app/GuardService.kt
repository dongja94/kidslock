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
    private var lastLocation = 0L
    private var locateNow = false
    private var locJob: Job? = null
    private var fgWithLocation: Boolean? = null
    private val launchedMedia = HashSet<Long>()   // 팝업을 띄운 요청
    private val notifiedMedia = HashSet<Long>()   // 알림을 띄운 요청

    override fun onCreate() {
        super.onCreate()
        prefs = Prefs(this)
        api = Api(prefs)
        createChannels(this)
        startFg()
        prefs.policy()?.let { Guard.setPolicy(this, it) }
        loop = lifecycleScope.launch { run() }
    }

    /**
     * 포그라운드 서비스로 올린다. 위치 권한이 있으면 '위치' 종류도 함께 (앱을 안 보고 있어도 위치를 잴 수 있게).
     * Android 14 이상에서 권한 없이 위치 종류를 쓰면 예외가 나므로, 그때는 위치 없이 다시 올린다.
     */
    private fun startFg() {
        val withLoc = Locator.hasForeground(this)
        if (fgWithLocation == withLoc) return
        val n = notification(lastNotify.ifBlank { "보호 중" })
        if (Build.VERSION.SDK_INT < 34) {
            ServiceCompat.startForeground(this, NOTIFY_ID, n, 0)
        } else {
            val special = ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            try {
                ServiceCompat.startForeground(this, NOTIFY_ID, n, if (withLoc) special or ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else special)
            } catch (e: SecurityException) {
                ServiceCompat.startForeground(this, NOTIFY_ID, n, special)
            }
        }
        fgWithLocation = withLoc
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        startFg()   // 위치 권한을 새로 켰으면 위치 종류를 더해 다시 올림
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
            if ((locateNow || now - lastLocation > Locator.INTERVAL_MS) && locJob?.isActive != true) {
                val urgent = locateNow
                locateNow = false
                lastLocation = now
                locJob = lifecycleScope.launch { sendLocation(urgent) }
            }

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
            // 부모가 웹에서 '지금 위치 확인'을 눌렀으면 바로 잰다
            val locateReq = json.optLong("locateRequest")
            if (locateReq > prefs.lastLocateReq) { prefs.lastLocateReq = locateReq; locateNow = true }
            notifyDecisions(s)
            Guard.setPolicy(this, s)
            maybeLaunchMedia(s)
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

    // 부모가 음성·영상을 요청하면 아이에게 알림과 팝업(동의 화면)을 띄운다. 녹음·녹화는 아이가 승인해야 시작된다.
    //  - 알림은 요청이 끝날 때(보냄·거절·취소·만료)까지 남겨 둔다: 아이가 홈 버튼으로 나가도 알림으로 다시 들어올 수 있게
    //  - 팝업은 화면이 켜져 있고 잠금이 풀려 있을 때만 바로 띄운다 (꺼져 있으면 알림만, 켜진 뒤 다음 동기화 때 팝업)
    private fun maybeLaunchMedia(s: PolicyState) {
        val nm = getSystemService(NotificationManager::class.java)
        val active = s.mediaRequests.map { it.id }.toSet()
        // 끝난 요청의 알림은 지운다
        notifiedMedia.filter { it !in active }.forEach { nm.cancel(mediaNotifyId(it)); notifiedMedia.remove(it) }

        val req = s.mediaRequests.lastOrNull() ?: return   // 가장 최근 요청
        val intent = Intent(this, MediaRequestActivity::class.java)
            .putExtra(MediaRequestActivity.EXTRA_ID, req.id)
            .putExtra(MediaRequestActivity.EXTRA_KIND, req.kind)
            .putExtra(MediaRequestActivity.EXTRA_MAX, req.maxSeconds)
        if (req.id !in notifiedMedia) {
            notifiedMedia.add(req.id)
            val pi = PendingIntent.getActivity(
                this, 2000 + (req.id % 100_000).toInt(), Intent(intent).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            nm.notify(
                mediaNotifyId(req.id),
                NotificationCompat.Builder(this, CHANNEL_REQUEST).setSmallIcon(R.drawable.ic_notify)
                    .setContentTitle(if (req.kind == "video") "부모님이 영상을 보내달래요" else "부모님이 음성을 보내달래요")
                    .setContentText("눌러서 보낼지 정하세요 (승인해야 녹화돼요)")
                    .setPriority(NotificationCompat.PRIORITY_HIGH).setAutoCancel(false).setContentIntent(pi).build(),
            )
        }
        if (req.id in launchedMedia) return
        val keyguard = getSystemService(android.app.KeyguardManager::class.java)
        if (!Device.isInteractive(this) || keyguard.isKeyguardLocked) return
        launchedMedia.add(req.id)
        runCatching {
            startActivity(Intent(intent).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NO_ANIMATION))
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

    /** 위치를 한 번 재서 (못 보낸 것과 함께) 서버로 보낸다 */
    private suspend fun sendLocation(urgent: Boolean) {
        if (!Locator.hasForeground(this)) return
        val loc = runCatching { Locator.current(this) }.getOrNull()
        if (loc != null) {
            val p = Locator.toJson(loc)
            // 기기 시계가 틀려도 서버 시각 기준으로 맞춘다
            Guard.ui.value.policy?.serverTimeOffset?.let { p.put("at", p.getLong("at") + it) }
            Locator.enqueue(prefs, p)
        }
        val queue = runCatching { org.json.JSONArray(prefs.locationQueue) }.getOrElse { org.json.JSONArray() }
        if (queue.length() == 0) return
        val sent = runCatching { api.location(queue) }.isSuccess
        if (sent) prefs.locationQueue = "[]"
        else if (urgent) lastLocation = System.currentTimeMillis() - Locator.INTERVAL_MS + 60_000   // 1분 뒤 다시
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
                    .put("overlay", Device.hasOverlay(this)).put("admin", Device.isAdmin(this)).put("sms", Device.hasSms(this))
                    .put("location", Locator.hasForeground(this)).put("locationAlways", Locator.hasBackground(this))
                    .put("locationOn", Locator.enabled(this)))
                .put("adminMode", prefs.adminUntil > System.currentTimeMillis())
                .put("adminUntil", prefs.adminUntil)
                .put("appVersion", BuildConfig.VERSION_NAME)
                .put("model", "${Build.MANUFACTURER} ${Build.MODEL}"))
        // 지난 7일 기록은 하루 한 번 (자정 직전 몫, 인터넷이 끊겼던 날을 채운다. 서버가 큰 값으로 합친다)
        val today = Device.today()
        if (prefs.lastPastReport != today && Device.hasUsageAccess(this)) {
            body.put("past", JSONArray().apply {
                var dayStart = Device.startOfDay()
                repeat(7) {
                    dayStart = Device.startOfDay(dayStart - 12 * 3600_000L)
                    val usage = runCatching { Device.dayUsage(this@GuardService, dayStart) }.getOrNull() ?: return@repeat
                    val list = JSONArray()
                    usage.filter { it.value >= 1000 && it.key != packageName }.forEach { (pkg, ms) ->
                        list.put(JSONObject().put("app", pkg).put("label", Device.label(this@GuardService, pkg)).put("seconds", ms / 1000))
                    }
                    if (list.length() > 0) put(JSONObject().put("date", Device.today(dayStart)).put("usage", list))
                }
            })
        }
        // 설치 앱 목록은 하루 한 번 (부모가 웹에서 허용/차단 앱을 고를 수 있게)
        if (prefs.lastAppsReport != Device.today()) {
            body.put("apps", JSONArray().apply {
                Device.launchableApps(this@GuardService).forEach { put(JSONObject().put("app", it.pkg).put("label", it.label)) }
            })
        }
        runCatching {
            api.report(body)
            if (body.has("apps")) prefs.lastAppsReport = today
            if (body.has("past")) prefs.lastPastReport = today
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

        /** 음성·영상 요청 알림 번호 (조르기 알림 번호와 겹치지 않게) */
        fun mediaNotifyId(id: Long) = 2_000_000 + (id % 1_000_000).toInt()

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
