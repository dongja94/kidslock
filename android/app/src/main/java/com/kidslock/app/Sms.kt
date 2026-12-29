package com.kidslock.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.telephony.SmsManager

/** 서버가 문자를 못 보낼 때 아이 폰에서 부모에게 직접 문자를 보낸다 */
object Sms {
    /** 성공하면 null, 실패하면 사유 */
    fun send(ctx: Context, phone: String, text: String): String? {
        if (phone.isBlank()) return "부모님 전화번호가 등록되지 않았어요"
        if (Device.hasSms(ctx)) {
            return runCatching {
                val sm = if (Build.VERSION.SDK_INT >= 31) ctx.getSystemService(SmsManager::class.java)
                else @Suppress("DEPRECATION") SmsManager.getDefault()
                val parts = sm.divideMessage(text)
                if (parts.size > 1) sm.sendMultipartTextMessage(phone, null, parts, null, null)
                else sm.sendTextMessage(phone, null, text, null, null)
                null
            }.getOrElse { openComposer(ctx, phone, text); null }
        }
        // 권한이 없으면 문자 앱을 열어 아이가 '보내기'만 누르게 한다
        return if (openComposer(ctx, phone, text)) null else "문자를 보낼 수 없어요"
    }

    private fun openComposer(ctx: Context, phone: String, text: String): Boolean = runCatching {
        ctx.startActivity(
            Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:$phone")).putExtra("sms_body", text)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        true
    }.getOrDefault(false)
}
