package com.kidslock.app

import android.app.AppOpsManager
import android.app.admin.DevicePolicyManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import android.os.Process
import android.provider.Settings
import android.telecom.TelecomManager
import android.view.inputmethod.InputMethodManager
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale

data class AppInfo(val pkg: String, val label: String)

/** 기기 정보: 설치 앱, 필수 앱, 권한 상태, 사용량 */
object Device {
    private val labelCache = HashMap<String, String>()

    fun today(t: Long = System.currentTimeMillis()): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(t))

    fun startOfDay(t: Long = System.currentTimeMillis()): Long = Calendar.getInstance().apply {
        timeInMillis = t
        set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0); set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
    }.timeInMillis

    fun label(ctx: Context, pkg: String): String = labelCache.getOrPut(pkg) {
        runCatching {
            val pm = ctx.packageManager
            pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)).toString()
        }.getOrDefault(pkg)
    }

    /** 실행 가능한(런처에 보이는) 앱 목록 */
    fun launchableApps(ctx: Context): List<AppInfo> {
        val pm = ctx.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        return pm.queryIntentActivities(intent, 0)
            .map { AppInfo(it.activityInfo.packageName, it.loadLabel(pm).toString()) }
            .filter { it.pkg != ctx.packageName }
            .distinctBy { it.pkg }
            .sortedBy { it.label }
    }

    fun homePackages(ctx: Context): Set<String> {
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
        return ctx.packageManager.queryIntentActivities(intent, 0).map { it.activityInfo.packageName }.toSet()
    }

    private var essentialCache: Set<String>? = null
    private var essentialAt = 0L

    /** 언제나 허용: 키즈락 자신, 시스템 UI, 전화(긴급 통화), 키보드, 권한 화면 */
    fun essentialPackages(ctx: Context): Set<String> {
        val now = System.currentTimeMillis()
        essentialCache?.let { if (now - essentialAt < 60_000) return it }
        val set = mutableSetOf(
            ctx.packageName, "android", "com.android.systemui",
            "com.android.phone", "com.android.server.telecom", "com.android.incallui", "com.samsung.android.incallui",
            "com.android.emergency", "com.google.android.dialer", "com.samsung.android.dialer",
            "com.android.permissioncontroller", "com.google.android.permissioncontroller",
        )
        runCatching { (ctx.getSystemService(Context.TELECOM_SERVICE) as TelecomManager).defaultDialerPackage }.getOrNull()?.let { set += it }
        runCatching {
            (ctx.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager).enabledInputMethodList.forEach { set += it.packageName }
        }
        essentialCache = set
        essentialAt = now
        return set
    }

    fun isSettings(pkg: String) = pkg == "com.android.settings" || pkg == "com.samsung.android.settings" ||
        pkg.endsWith(".settings") && pkg.startsWith("com.android")

    // ---------- 권한 ----------
    fun hasUsageAccess(ctx: Context): Boolean {
        val ops = ctx.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        val mode = if (Build.VERSION.SDK_INT >= 29)
            ops.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
        else @Suppress("DEPRECATION") ops.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), ctx.packageName)
        return mode == AppOpsManager.MODE_ALLOWED
    }

    fun hasAccessibility(ctx: Context): Boolean {
        val enabled = Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES) ?: return false
        val me = ComponentName(ctx, GuardAccessibilityService::class.java)
        return enabled.split(':').any { ComponentName.unflattenFromString(it) == me }
    }

    fun hasOverlay(ctx: Context) = Settings.canDrawOverlays(ctx)

    fun ignoresBattery(ctx: Context) = (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).isIgnoringBatteryOptimizations(ctx.packageName)

    fun isAdmin(ctx: Context) = (ctx.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager)
        .isAdminActive(ComponentName(ctx, AdminReceiver::class.java))

    fun hasSms(ctx: Context) = ctx.checkSelfPermission(android.Manifest.permission.SEND_SMS) == PackageManager.PERMISSION_GRANTED

    fun isInteractive(ctx: Context) = (ctx.getSystemService(Context.POWER_SERVICE) as PowerManager).isInteractive

    // ---------- 사용량 ----------
    /**
     * 오늘 앱별 화면에 띄운 시간(ms). UsageEvents 로 직접 계산 (queryUsageStats 는 하루 경계가 부정확함).
     * 동시에 마지막으로 앞에 나온 앱도 돌려준다.
     */
    fun todayUsage(ctx: Context): Pair<Map<String, Long>, String?> {
        val now = System.currentTimeMillis()
        val (out, cur) = usageBetween(ctx, startOfDay(now), now)
        if (cur != null && isInteractive(ctx)) out[cur.first] = (out[cur.first] ?: 0) + (now - cur.second).coerceAtLeast(0)
        return out to cur?.first
    }

    /**
     * 지난 날 하루(자정~자정)의 앱별 사용 시간(ms). 휴대폰을 껐다 켜도 Android 가 사용 기록을 보관하므로 다시 계산할 수 있다.
     * 자정까지 앞에 있던 앱은 자정까지 센다.
     */
    fun dayUsage(ctx: Context, dayStart: Long): Map<String, Long> {
        val end = startOfDay(dayStart + 36 * 3600_000L)   // 다음 날 자정 (서머타임에도 맞게)
        val (out, cur) = usageBetween(ctx, dayStart, end)
        if (cur != null) out[cur.first] = (out[cur.first] ?: 0) + (end - cur.second).coerceAtLeast(0)
        return out
    }

    /** [start, end) 의 사용 시간과, 끝날 때 아직 앞에 있던 앱(패키지, 시작 시각) */
    private fun usageBetween(ctx: Context, start: Long, end: Long): Pair<HashMap<String, Long>, Pair<String, Long>?> {
        val usm = ctx.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
        val events = usm.queryEvents(start, end)
        val out = HashMap<String, Long>()
        var cur: String? = null
        var curStart = start
        var first = true
        val e = UsageEvents.Event()
        fun close(t: Long) {
            cur?.let { out[it] = (out[it] ?: 0) + (t - curStart).coerceAtLeast(0) }
            cur = null
        }
        while (events.hasNextEvent()) {
            events.getNextEvent(e)
            when (e.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED -> {
                    if (cur != e.packageName) { close(e.timeStamp); cur = e.packageName; curStart = e.timeStamp }
                }
                UsageEvents.Event.ACTIVITY_PAUSED -> {
                    // 자정 전부터 켜져 있던 앱: 첫 이벤트가 PAUSED 면 자정부터 계산
                    if (first && cur == null) { cur = e.packageName; curStart = start }
                    if (cur == e.packageName) close(e.timeStamp)
                }
                UsageEvents.Event.SCREEN_NON_INTERACTIVE, UsageEvents.Event.KEYGUARD_SHOWN,
                UsageEvents.Event.DEVICE_SHUTDOWN -> close(e.timeStamp)
            }
            first = false
        }
        return out to cur?.let { it to curStart }
    }

    /** 지금 앞에 있는 앱 (최근 이벤트 기준, 접근성 서비스가 없을 때 사용) */
    fun foregroundFromEvents(ctx: Context): String? {
        val usm = ctx.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
        val now = System.currentTimeMillis()
        val events = usm.queryEvents(now - 30 * 60_000, now)
        val e = UsageEvents.Event()
        var fg: String? = null
        while (events.hasNextEvent()) {
            events.getNextEvent(e)
            if (e.eventType == UsageEvents.Event.ACTIVITY_RESUMED) fg = e.packageName
        }
        return fg
    }
}
