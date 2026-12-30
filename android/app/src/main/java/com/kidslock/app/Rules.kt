package com.kidslock.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.Calendar

/** 서버에서 받은 규칙과 허락 상태 (GET /api/device/policy) */
data class Policy(
    val mode: String = "normal",                 // normal | whitelist | locked
    val dailyLimitMinutes: Int? = null,
    val schedule: List<Window> = emptyList(),
    val allowedApps: Set<String> = emptySet(),
    val blockedApps: Set<String> = emptySet(),
    val appLimits: Map<String, Int> = emptyMap(),
    val blockSettings: Boolean = true,
)

data class Window(val days: Set<Int>, val start: Int, val end: Int)   // 분 단위 (0~1440)

data class Grants(
    val date: String = "",
    val extraMinutes: Int = 0,
    val unlockUntil: Long = 0,
    val appUnlocks: Map<String, Long> = emptyMap(),
)

data class RequestInfo(
    val id: Long, val kind: String, val minutes: Int, val app: String?, val appLabel: String?,
    val status: String, val decidedMinutes: Int?, val note: String, val createdAt: Long,
)

data class MediaRequest(val id: Long, val kind: String, val maxSeconds: Int, val createdAt: Long)

data class PolicyState(
    val version: Long,
    val deviceName: String,
    val policy: Policy,
    val grants: Grants,
    val parentName: String,
    val parentPhone: String,
    val pinSalt: String,
    val pinHash: String,
    val serverSms: Boolean,
    val requests: List<RequestInfo>,
    val mediaRequests: List<MediaRequest>,
    val serverTimeOffset: Long,   // 서버 시각 - 기기 시각
) {
    companion object {
        fun parse(json: JSONObject): PolicyState {
            val p = json.getJSONObject("policy")
            val g = json.getJSONObject("grants")
            val parent = json.optJSONObject("parent") ?: JSONObject()
            return PolicyState(
                version = json.optLong("version"),
                deviceName = json.optJSONObject("device")?.optString("name") ?: "",
                policy = Policy(
                    mode = p.optString("mode", "normal"),
                    dailyLimitMinutes = if (p.isNull("dailyLimitMinutes")) null else p.optInt("dailyLimitMinutes"),
                    schedule = p.optJSONArray("schedule").objects().map { w ->
                        Window(
                            days = w.optJSONArray("days").ints().toSet(),
                            start = hm(w.optString("start", "00:00")),
                            end = hm(w.optString("end", "24:00")),
                        )
                    },
                    allowedApps = p.optJSONArray("allowedApps").strings().toSet(),
                    blockedApps = p.optJSONArray("blockedApps").strings().toSet(),
                    appLimits = p.optJSONObject("appLimits")?.let { o -> o.keys().asSequence().associateWith { o.optInt(it) } } ?: emptyMap(),
                    blockSettings = p.optBoolean("blockSettings", true),
                ),
                grants = Grants(
                    date = g.optString("date"),
                    extraMinutes = g.optInt("extraMinutes"),
                    unlockUntil = g.optLong("unlockUntil"),
                    appUnlocks = g.optJSONArray("appUnlocks").objects().associate { it.optString("app") to it.optLong("until") },
                ),
                parentName = parent.optString("name"),
                parentPhone = parent.optString("phone"),
                pinSalt = parent.optString("pinSalt"),
                pinHash = parent.optString("pinHash"),
                serverSms = json.optBoolean("serverSms"),
                requests = json.optJSONArray("requests").objects().map {
                    RequestInfo(
                        id = it.optLong("id"), kind = it.optString("kind"), minutes = it.optInt("minutes"),
                        app = if (it.isNull("app")) null else it.optString("app"),
                        appLabel = if (it.isNull("appLabel")) null else it.optString("appLabel"),
                        status = it.optString("status"),
                        decidedMinutes = if (it.isNull("decidedMinutes")) null else it.optInt("decidedMinutes"),
                        note = it.optString("note"), createdAt = it.optLong("createdAt"),
                    )
                },
                mediaRequests = json.optJSONArray("mediaRequests").objects().map {
                    MediaRequest(id = it.optLong("id"), kind = it.optString("kind"), maxSeconds = it.optInt("max_seconds", 15), createdAt = it.optLong("created_at"))
                },
                serverTimeOffset = json.optLong("serverTime", System.currentTimeMillis()) - System.currentTimeMillis(),
            )
        }

        fun hm(s: String): Int {
            val parts = s.split(":")
            return ((parts.getOrNull(0)?.toIntOrNull() ?: 0) * 60 + (parts.getOrNull(1)?.toIntOrNull() ?: 0)).coerceIn(0, 1440)
        }
    }
}

private fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull { optJSONObject(it) }
private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else (0 until length()).map { optString(it) }.filter { it.isNotBlank() }
private fun JSONArray?.ints(): List<Int> = if (this == null) emptyList() else (0 until length()).map { optInt(it) }

enum class Reason(val deviceWide: Boolean) {
    NONE(false), LOCKED(true), WHITELIST(true), SCHEDULE(true), DAILY_LIMIT(true),
    APP_LIMIT(false), BLOCKED_APP(false), SETTINGS(false), PROTECTION_OFF(true),
}

data class Decision(val allowed: Boolean, val reason: Reason)

/**
 * 규칙 판정 (PC 앱의 Rules.cs 와 같은 규칙).
 * 우선순위: 필수 앱 → 차단 앱 → 전체 해제 → 앱 잠시 허용 → 항상 허용 → 잠금/허용 앱만 → 시간대 → 하루 시간 → 앱별 시간
 */
object Rules {
    /** 기기 전체 상태 (앱과 무관): NONE 이면 자유롭게 사용 가능 */
    fun deviceReason(s: PolicyState, countedSeconds: Long, now: Long, today: String, cal: Calendar): Reason {
        if (s.grants.unlockUntil > now) return Reason.NONE
        when (s.policy.mode) {
            "locked" -> return Reason.LOCKED
            "whitelist" -> return Reason.WHITELIST
        }
        if (!inSchedule(s.policy.schedule, cal)) return Reason.SCHEDULE
        val limit = s.policy.dailyLimitMinutes
        if (limit != null) {
            val extra = if (s.grants.date == today) s.grants.extraMinutes else 0
            if (countedSeconds >= (limit + extra) * 60L) return Reason.DAILY_LIMIT
        }
        return Reason.NONE
    }

    fun check(
        app: String, s: PolicyState, appSeconds: Long, countedSeconds: Long,
        now: Long, today: String, cal: Calendar, isSettings: Boolean,
    ): Decision {
        val appUnlocked = (s.grants.appUnlocks[app] ?: 0) > now
        if (app in s.policy.blockedApps && !appUnlocked) return Decision(false, Reason.BLOCKED_APP)
        if (s.grants.unlockUntil > now || appUnlocked) return Decision(true, Reason.NONE)
        if (app in s.policy.allowedApps) return Decision(true, Reason.NONE)
        if (isSettings && s.policy.blockSettings) return Decision(false, Reason.SETTINGS)
        val dev = deviceReason(s, countedSeconds, now, today, cal)
        if (dev != Reason.NONE) return Decision(false, dev)
        val appLimit = s.policy.appLimits[app]
        if (appLimit != null && appSeconds >= appLimit * 60L) return Decision(false, Reason.APP_LIMIT)
        return Decision(true, Reason.NONE)
    }

    fun inSchedule(windows: List<Window>, cal: Calendar): Boolean {
        if (windows.isEmpty()) return true
        val day = cal.get(Calendar.DAY_OF_WEEK) - 1          // 0=일
        val yesterday = (day + 6) % 7
        val t = cal.get(Calendar.HOUR_OF_DAY) * 60 + cal.get(Calendar.MINUTE)
        return windows.any { w ->
            if (w.start <= w.end) day in w.days && t >= w.start && t < w.end
            else (day in w.days && t >= w.start) || (yesterday in w.days && t < w.end)   // 자정을 넘는 시간대
        }
    }

    /** 다음 사용 가능 시각 설명 (잠금 화면 안내용) */
    fun scheduleText(windows: List<Window>): String =
        windows.joinToString(", ") { w ->
            val days = if (w.days.size == 7) "매일" else w.days.sorted().joinToString("") { "일월화수목금토"[it].toString() }
            "$days ${fmt(w.start)}~${fmt(w.end)}"
        }

    private fun fmt(m: Int) = "%02d:%02d".format(m / 60, m % 60)
}
