package com.kidslock.app

import android.content.Context
import org.json.JSONObject
import java.security.MessageDigest

/** 기기에 저장하는 값 (연결 정보, 마지막으로 받은 규칙) */
class Prefs(ctx: Context) {
    private val sp = ctx.getSharedPreferences("kidslock", Context.MODE_PRIVATE)

    var server: String
        get() = sp.getString("server", BuildConfig.DEFAULT_SERVER)!!
        set(v) = sp.edit().putString("server", v.trimEnd('/')).apply()
    var token: String?
        get() = sp.getString("token", null)
        set(v) = sp.edit().putString("token", v).apply()
    var deviceName: String
        get() = sp.getString("deviceName", "")!!
        set(v) = sp.edit().putString("deviceName", v).apply()
    var policyJson: String?
        get() = sp.getString("policy", null)
        set(v) = sp.edit().putString("policy", v).apply()
    /** 부모 PIN 으로 연 관리 모드: 이 시각까지 모든 제한을 멈춤 */
    var adminUntil: Long
        get() = sp.getLong("adminUntil", 0)
        set(v) = sp.edit().putLong("adminUntil", v).apply()
    var lastAppsReport: String
        get() = sp.getString("lastAppsReport", "")!!
        set(v) = sp.edit().putString("lastAppsReport", v).apply()
    var lastPastReport: String
        get() = sp.getString("lastPastReport", "")!!
        set(v) = sp.edit().putString("lastPastReport", v).apply()

    /** 서버로 아직 못 보낸 위치들 (JSON 배열) */
    var locationQueue: String
        get() = sp.getString("locationQueue", "[]")!!
        set(v) = sp.edit().putString("locationQueue", v).apply()
    /** 마지막으로 처리한 부모의 '지금 위치 확인' 요청 시각 */
    var lastLocateReq: Long
        get() = sp.getLong("lastLocateReq", 0)
        set(v) = sp.edit().putLong("lastLocateReq", v).apply()

    val paired get() = token != null

    fun policy(): PolicyState? = policyJson?.let { runCatching { PolicyState.parse(JSONObject(it)) }.getOrNull() }

    fun unpair() {
        sp.edit().remove("token").remove("policy").remove("deviceName").remove("lastAppsReport").remove("lastPastReport").remove("locationQueue").remove("lastLocateReq").apply()
    }

    companion object {
        fun checkPin(pin: String, s: PolicyState?): Boolean {
            if (s == null || s.pinHash.isEmpty()) return pin == "0000"   // 부모가 PIN 을 아직 안 정했을 때
            val d = MessageDigest.getInstance("SHA-256").digest((s.pinSalt + pin).toByteArray())
            return d.joinToString("") { "%02x".format(it) } == s.pinHash
        }
    }
}
