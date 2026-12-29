package com.kidslock.app

import android.app.Application
import android.app.admin.DeviceAdminReceiver
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class KidsLockApp : Application() {
    override fun onCreate() {
        super.onCreate()
        GuardService.createChannels(this)
        GuardService.start(this)
    }
}

/** 부팅·앱 업데이트 후 감시 서비스를 다시 켠다 */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        GuardService.start(context)
    }
}

/** 기기 관리자: 켜 두면 아이가 앱을 바로 지울 수 없다 (먼저 관리자 해제가 필요하고, 설정 앱은 차단됨) */
class AdminReceiver : DeviceAdminReceiver() {
    override fun onDisableRequested(context: Context, intent: Intent): CharSequence =
        context.getString(R.string.admin_disable_warning)
}
