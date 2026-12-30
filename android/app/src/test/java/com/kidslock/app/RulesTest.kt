package com.kidslock.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Calendar

class RulesTest {
    private fun cal(dayOfWeek: Int, h: Int, m: Int) = Calendar.getInstance().apply {
        set(2026, Calendar.DECEMBER, 27 + dayOfWeek, h, m)   // 2026-12-27 = 일요일
    }

    private fun state(policy: Policy, grants: Grants = Grants(date = "2026-12-30")) =
        PolicyState(1, "폰", policy, grants, "", "", "", "", false, emptyList(), emptyList(), 0)

    private val now = 1_000_000L

    @Test fun schedule() {
        val w = listOf(Window(setOf(1, 2, 3, 4, 5), 15 * 60, 21 * 60))
        assertTrue(Rules.inSchedule(w, cal(3, 16, 0)))
        assertFalse(Rules.inSchedule(w, cal(3, 21, 0)))
        assertFalse(Rules.inSchedule(w, cal(0, 16, 0)))
        val night = listOf(Window(setOf(5), 20 * 60, 2 * 60))           // 금 20:00 ~ 토 02:00
        assertTrue(Rules.inSchedule(night, cal(6, 1, 0)))
        assertFalse(Rules.inSchedule(night, cal(6, 3, 0)))
    }

    @Test fun dailyLimitAndExtra() {
        val c = cal(3, 16, 0)
        val p = Policy(dailyLimitMinutes = 60)
        assertEquals(Reason.DAILY_LIMIT, Rules.check("game", state(p), 0, 3600, now, "2026-12-30", c, false).reason)
        val extra = state(p, Grants(date = "2026-12-30", extraMinutes = 30))
        assertTrue(Rules.check("game", extra, 0, 3600, now, "2026-12-30", c, false).allowed)
        // 다른 날짜의 추가 시간은 무시
        assertFalse(Rules.check("game", extra, 0, 3600, now, "2026-12-31", c, false).allowed)
    }

    @Test fun allowedBlockedAndUnlock() {
        val c = cal(3, 16, 0)
        val p = Policy(mode = "locked", allowedApps = setOf("calc"), blockedApps = setOf("bad"), appLimits = mapOf("yt" to 30))
        assertTrue(Rules.check("calc", state(p), 0, 0, now, "2026-12-30", c, false).allowed)
        assertEquals(Reason.LOCKED, Rules.check("yt", state(p), 0, 0, now, "2026-12-30", c, false).reason)
        val unlocked = state(p, Grants(unlockUntil = now + 1000))
        assertTrue(Rules.check("yt", unlocked, 0, 0, now, "2026-12-30", c, false).allowed)
        assertEquals(Reason.BLOCKED_APP, Rules.check("bad", unlocked, 0, 0, now, "2026-12-30", c, false).reason)
        val appOk = state(p, Grants(appUnlocks = mapOf("bad" to now + 1000)))
        assertTrue(Rules.check("bad", appOk, 0, 0, now, "2026-12-30", c, false).allowed)
        val normal = state(p.copy(mode = "normal"))
        assertEquals(Reason.APP_LIMIT, Rules.check("yt", normal, 1800, 0, now, "2026-12-30", c, false).reason)
        assertEquals(Reason.SETTINGS, Rules.check("com.android.settings", normal, 0, 0, now, "2026-12-30", c, true).reason)
    }
}
