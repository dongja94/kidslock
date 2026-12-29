package com.kidslock.app

import android.accessibilityservice.AccessibilityService
import android.content.ComponentName
import android.view.accessibility.AccessibilityEvent

/** 앱 화면이 바뀌는 순간을 감지해 바로 판정한다 (화면 내용은 읽지 않음) */
class GuardAccessibilityService : AccessibilityService() {
    private val activityCache = HashMap<String, Boolean>()

    override fun onServiceConnected() {
        GuardService.start(this)
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event?.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString() ?: return
        val cls = event.className?.toString() ?: return
        // 대화상자·키보드·토스트가 아닌 실제 액티비티 전환만 앞 화면 앱으로 본다
        val isActivity = activityCache.getOrPut("$pkg/$cls") {
            runCatching { packageManager.getActivityInfo(ComponentName(pkg, cls), 0); true }.getOrDefault(false)
        }
        if (!isActivity) return
        Guard.accessibilityForeground = pkg
        Guard.enforce(this, pkg)
    }

    override fun onInterrupt() {}
}
