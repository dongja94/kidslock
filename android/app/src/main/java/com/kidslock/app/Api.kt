package com.kidslock.app

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class ApiException(val status: Int, message: String) : Exception(message)

/** 서버 API (HttpURLConnection, 의존성 없음) */
class Api(private val prefs: Prefs) {

    suspend fun pair(server: String, code: String): JSONObject =
        call("POST", "$server/api/device/pair", JSONObject().put("code", code).put("platform", "android"), auth = false)

    suspend fun policy(): JSONObject = call("GET", "${prefs.server}/api/device/policy")

    suspend fun report(body: JSONObject): JSONObject = call("POST", "${prefs.server}/api/device/report", body)

    suspend fun request(kind: String, minutes: Int, app: String?, appLabel: String?, message: String): JSONObject =
        call(
            "POST", "${prefs.server}/api/device/requests",
            JSONObject().put("kind", kind).put("minutes", minutes).put("app", app).put("appLabel", appLabel).put("message", message),
        )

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
