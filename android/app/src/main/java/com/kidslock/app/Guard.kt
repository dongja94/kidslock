package com.kidslock.app

import android.content.Context
import android.content.Intent
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import java.util.Calendar
import java.util.concurrent.ConcurrentHashMap

data class GuardUi(
    val policy: PolicyState? = null,
    val usage: Map<String, Long> = emptyMap(),   // 오늘 앱별 사용(ms)
    val countedSeconds: Long = 0,                 // 하루 제한에 세는 시간
    val foreground: String? = null,
    val decision: Decision = Decision(true, Reason.NONE),
    val lastSync: Long = 0,
    val syncError: String? = null,
)

/** 감시 엔진: 접근성 서비스·포그라운드 서비스·잠금 화면이 함께 쓰는 상태와 판정 */
object Guard {
    private val _ui = MutableStateFlow(GuardUi())
    val ui: StateFlow<GuardUi> = _ui

    val syncRequests = Channel<Unit>(Channel.CONFLATED)
    fun requestSync() { syncRequests.trySend(Unit) }

    // 접근성 서비스가 알려 준 앞 화면 앱
    @Volatile var accessibilityForeground: String? = null

    // 문자 앱 등 잠시 허용 (조르기 문자 보내기용)
    private val tempAllowed = ConcurrentHashMap<String, Long>()
    fun allowTemporarily(pkg: String, ms: Long) { tempAllowed[pkg] = System.currentTimeMillis() + ms }

    // 사용량 스냅숏 (매번 이벤트를 다시 읽지 않도록, 지난 스냅숏 + 경과 시간으로 추정)
    @Volatile private var snapshot: Map<String, Long> = emptyMap()
    @Volatile private var snapshotAt = 0L
    @Volatile private var snapshotFg: String? = null
    @Volatile private var snapshotDay = ""

    fun setUsage(ctx: Context, usage: Map<String, Long>, fg: String?) {
        snapshot = usage; snapshotAt = System.currentTimeMillis(); snapshotFg = fg; snapshotDay = Device.today()
        update(ctx)
    }

    fun setPolicy(ctx: Context, s: PolicyState?, error: String? = null) {
        _ui.value = _ui.value.copy(policy = s, lastSync = if (error == null) System.currentTimeMillis() else _ui.value.lastSync, syncError = error)
        update(ctx)
    }

    private fun liveUsage(): Map<String, Long> {
        if (snapshotDay != Device.today()) return emptyMap()
        val fg = snapshotFg ?: return snapshot
        val add = System.currentTimeMillis() - snapshotAt
        return snapshot + (fg to ((snapshot[fg] ?: 0) + add))
    }

    /** 하루 제한에 세는 시간: 항상 허용 앱, 홈 화면, 필수 앱은 빼고 */
    fun countedSeconds(ctx: Context, usage: Map<String, Long>, s: PolicyState?): Long {
        val skip = Device.essentialPackages(ctx) + Device.homePackages(ctx) + (s?.policy?.allowedApps ?: emptySet())
        return usage.filterKeys { it !in skip }.values.sum() / 1000
    }

    fun evaluate(ctx: Context, pkg: String?): Decision {
        val prefs = Prefs(ctx)
        val now = System.currentTimeMillis()
        if (pkg == null || !prefs.paired || prefs.adminUntil > now) return Decision(true, Reason.NONE)
        if (pkg in Device.essentialPackages(ctx)) return Decision(true, Reason.NONE)
        if ((tempAllowed[pkg] ?: 0) > now) return Decision(true, Reason.NONE)
        val s = _ui.value.policy ?: return Decision(true, Reason.NONE)
        if (!Device.hasAccessibility(ctx)) return Decision(false, Reason.PROTECTION_OFF)
        val serverNow = now + s.serverTimeOffset
        val usage = liveUsage()
        val counted = countedSeconds(ctx, usage, s)
        val cal = Calendar.getInstance()
        val today = Device.today()
        if (pkg in Device.homePackages(ctx)) {
            val r = Rules.deviceReason(s, counted, serverNow, today, cal)
            // '허용 앱만'에서는 홈 화면·앱 목록을 열어 둬야 허용된 앱을 실행할 수 있다
            if (r == Reason.WHITELIST) return Decision(true, Reason.NONE)
            return Decision(r == Reason.NONE, r)
        }
        return Rules.check(pkg, s, (usage[pkg] ?: 0) / 1000, counted, serverNow, today, cal, Device.isSettings(pkg))
    }

    fun update(ctx: Context, fg: String? = _ui.value.foreground): Decision {
        val d = evaluate(ctx, fg)
        val usage = liveUsage()
        _ui.value = _ui.value.copy(usage = usage, countedSeconds = countedSeconds(ctx, usage, _ui.value.policy), foreground = fg, decision = d)
        return d
    }

    private var lastLockAt = 0L
    private var lastLockPkg: String? = null

    /** 앱을 확인하고 막아야 하면 잠금 화면을 띄운다 */
    fun enforce(ctx: Context, pkg: String?) {
        val d = update(ctx, pkg)
        if (d.allowed || pkg == null) return
        val now = System.currentTimeMillis()
        if (pkg == lastLockPkg && now - lastLockAt < 1500) return
        lastLockPkg = pkg; lastLockAt = now
        ctx.startActivity(
            Intent(ctx, LockActivity::class.java)
                .putExtra(LockActivity.EXTRA_APP, pkg)
                .putExtra(LockActivity.EXTRA_REASON, d.reason.name)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NO_ANIMATION)
        )
    }
}
