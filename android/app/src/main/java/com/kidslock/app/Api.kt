package com.kidslock.app

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL

class ApiException(val status: Int, message: String) : Exception(message)

/** 화면이 닫혀도 끝까지 보내야 하는 요청(거절 알림, 업로드)용. 화면의 코루틴은 화면과 함께 취소된다 */
val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

/** 서버 API (HttpURLConnection, 의존성 없음) */
class Api(private val prefs: Prefs) {

    suspend fun pair(server: String, code: String): JSONObject =
        call("POST", "$server/api/device/pair", JSONObject().put("code", code).put("platform", "android"), auth = false)

    suspend fun policy(): JSONObject = call("GET", "${prefs.server}/api/device/policy")

    suspend fun report(body: JSONObject): JSONObject = call("POST", "${prefs.server}/api/device/report", body)

    suspend fun location(points: org.json.JSONArray): JSONObject =
        call("POST", "${prefs.server}/api/device/location", JSONObject().put("points", points))

    suspend fun request(kind: String, minutes: Int, app: String?, appLabel: String?, message: String): JSONObject =
        call(
            "POST", "${prefs.server}/api/device/requests",
            JSONObject().put("kind", kind).put("minutes", minutes).put("app", app).put("appLabel", appLabel).put("message", message),
        )

    suspend fun mediaDecide(id: Long, approve: Boolean, note: String? = null): JSONObject =
        call("POST", "${prefs.server}/api/device/media/$id/decide", JSONObject().put("approve", approve).put("note", note ?: JSONObject.NULL))

    /** 녹음·녹화 파일 업로드 (본문은 파일 그대로) */
    suspend fun mediaUpload(id: Long, file: File, contentType: String, seconds: Int): JSONObject =
        withContext(Dispatchers.IO) {
            val c = URL("${prefs.server}/api/device/media/$id/upload?seconds=$seconds").openConnection() as HttpURLConnection
            try {
                c.requestMethod = "POST"
                c.connectTimeout = 10_000
                c.readTimeout = 60_000
                c.doOutput = true
                c.setFixedLengthStreamingMode(file.length())
                prefs.token?.let { c.setRequestProperty("Authorization", "Bearer $it") }
                c.setRequestProperty("Content-Type", contentType)
                c.outputStream.use { out -> file.inputStream().use { it.copyTo(out) } }
                val code = c.responseCode
                val text = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
                val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                if (code !in 200..299) throw ApiException(code, json.optString("error", "업로드 실패 ($code)"))
                json
            } finally {
                c.disconnect()
            }
        }

    suspend fun smsResult(id: Long, ok: Boolean, error: String?) {
        runCatching {
            call("POST", "${prefs.server}/api/device/requests/$id/sms", JSONObject().put("ok", ok).put("error", error))
        }
    }

    private suspend fun call(method: String, url: String, body: JSONObject? = null, auth: Boolean = true): JSONObject =
        withContext(Dispatchers.IO) {
            val c = URL(url).openConnection() as HttpURLConnection
            try {
                c.requestMethod = method
                c.connectTimeout = 10_000
                c.readTimeout = 15_000
                c.setRequestProperty("Accept", "application/json")
                if (auth) prefs.token?.let { c.setRequestProperty("Authorization", "Bearer $it") }
                if (body != null) {
                    c.doOutput = true
                    c.setRequestProperty("Content-Type", "application/json; charset=utf-8")
                    c.outputStream.use { it.write(body.toString().toByteArray()) }
                }
                val code = c.responseCode
                val text = (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: ""
                val json = runCatching { JSONObject(text) }.getOrElse { JSONObject() }
                if (code !in 200..299) throw ApiException(code, json.optString("error", "서버 오류 ($code)"))
                json
            } finally {
                c.disconnect()
            }
        }
}
