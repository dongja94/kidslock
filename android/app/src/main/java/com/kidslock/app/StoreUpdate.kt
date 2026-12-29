package com.kidslock.app

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/** Begent Store 업데이트 확인 (https://store.begentgroup.com/docs/update-api) */
object StoreUpdate {
    private const val STORE = "https://store.begentgroup.com"
    const val SLUG = "app-d1ec9f"

    data class Latest(val version: String, val notes: String, val pageUrl: String)

    /** 새 버전이 있으면 돌려준다. 12시간에 한 번만 묻고, '나중에' 누른 버전은 다시 알리지 않는다. 실패는 무시. */
    suspend fun check(ctx: Context, force: Boolean = false): Latest? = withContext(Dispatchers.IO) {
        val prefs = ctx.getSharedPreferences("store_update", Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        if (!force && now - prefs.getLong("checked_at", 0) < 12 * 3600_000L) return@withContext null
        try {
            val url = URL("$STORE/api/v1/apps/$SLUG/version?platform=android&current=" + URLEncoder.encode(BuildConfig.VERSION_NAME, "UTF-8"))
            val c = (url.openConnection() as HttpURLConnection).apply { connectTimeout = 5000; readTimeout = 5000 }
            try {
                if (c.responseCode != 200) return@withContext null
                val json = JSONObject(c.inputStream.bufferedReader().use { it.readText() })
                prefs.edit().putLong("checked_at", now).apply()
                if (!json.optBoolean("update_available")) return@withContext null
                val latest = json.getJSONObject("latest")
                val version = latest.getString("version")
                if (!force && prefs.getString("skipped", null) == version) return@withContext null
                Latest(version, latest.optString("notes"), latest.optString("page_url", "$STORE/app/$SLUG"))
            } finally {
                c.disconnect()
            }
        } catch (_: Exception) {
            null
        }
    }

    fun skip(ctx: Context, version: String) {
        ctx.getSharedPreferences("store_update", Context.MODE_PRIVATE).edit().putString("skipped", version).apply()
    }

    /** 시스템 브라우저로 스토어 페이지를 연다. 브라우저가 규칙에 막혀 있어도 10분 동안은 열 수 있게 한다. */
    fun open(ctx: Context, pageUrl: String) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(pageUrl)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        ctx.packageManager.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)
            .forEach { Guard.allowTemporarily(it.activityInfo.packageName, 10 * 60_000) }
        runCatching { ctx.startActivity(intent) }
    }
}
