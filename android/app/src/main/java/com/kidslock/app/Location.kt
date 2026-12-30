package com.kidslock.app

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Location
import android.location.LocationManager
import android.os.Build
import android.os.CancellationSignal
import androidx.core.location.LocationManagerCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import kotlin.coroutines.resume

/**
 * 위치: 10분마다, 또는 부모가 웹에서 '지금 위치 확인'을 누르면 한 번 재서 서버로 보낸다.
 * Google Play 서비스 없이 기본 LocationManager 만 쓴다 (계속 켜 두지 않고 그때그때 한 번씩 잼).
 */
object Locator {
    const val INTERVAL_MS = 10 * 60_000L
    private const val FIX_TIMEOUT_MS = 30_000L
    private val executor = Executors.newSingleThreadExecutor()

    fun hasForeground(ctx: Context) =
        ctx.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED ||
            ctx.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED

    /** 앱을 안 보고 있을 때도 잴 수 있는지 (Android 10 이상은 '항상 허용'이 따로 필요) */
    fun hasBackground(ctx: Context) = hasForeground(ctx) && (Build.VERSION.SDK_INT < 29 ||
        ctx.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED)

    fun enabled(ctx: Context) = LocationManagerCompat.isLocationEnabled(ctx.getSystemService(LocationManager::class.java))

    /** 지금 위치 한 번. 못 재면 최근(30분 이내) 마지막 위치, 그것도 없으면 null */
    @SuppressLint("MissingPermission")
    suspend fun current(ctx: Context): Location? {
        if (!hasForeground(ctx)) return null
        val lm = ctx.getSystemService(LocationManager::class.java)
        val providers = if (Build.VERSION.SDK_INT >= 31 && lm.hasProvider(LocationManager.FUSED_PROVIDER) &&
            lm.isProviderEnabled(LocationManager.FUSED_PROVIDER)) listOf(LocationManager.FUSED_PROVIDER)
        else listOf(LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER).filter { runCatching { lm.isProviderEnabled(it) }.getOrDefault(false) }

        // 여러 공급자에 동시에 물어보고 가장 정확한 것을 쓴다 (실내에서는 GPS 가 안 잡혀도 네트워크 위치는 옴)
        val fixes = coroutineScope {
            providers.map { p -> async(Dispatchers.Main) { withTimeoutOrNull(FIX_TIMEOUT_MS) { fix(lm, p) } } }.awaitAll()
        }.filterNotNull()
        fixes.minByOrNull { if (it.hasAccuracy()) it.accuracy else Float.MAX_VALUE }?.let { return it }

        val now = System.currentTimeMillis()
        return lm.allProviders.mapNotNull { runCatching { lm.getLastKnownLocation(it) }.getOrNull() }
            .filter { now - it.time < 30 * 60_000 }
            .maxByOrNull { it.time }
    }

    @SuppressLint("MissingPermission")
    private suspend fun fix(lm: LocationManager, provider: String): Location? = suspendCancellableCoroutine { cont ->
        val cancel = CancellationSignal()
        cont.invokeOnCancellation { cancel.cancel() }
        runCatching {
            LocationManagerCompat.getCurrentLocation(lm, provider, cancel, executor) { loc -> if (cont.isActive) cont.resume(loc) }
        }.onFailure { if (cont.isActive) cont.resume(null) }
    }

    fun toJson(l: Location): JSONObject = JSONObject()
        .put("lat", l.latitude).put("lng", l.longitude)
        .put("accuracy", if (l.hasAccuracy()) l.accuracy.toDouble() else JSONObject.NULL)
        // 기기 시계 대신 '지금'을 기준으로 잰 시각 (오래된 마지막 위치면 그만큼 과거)
        .put("at", System.currentTimeMillis() - ((android.os.SystemClock.elapsedRealtimeNanos() - l.elapsedRealtimeNanos) / 1_000_000).coerceAtLeast(0))

    /** 못 보낸 위치를 모아 두는 대기열 (최대 100개, 다음에 한꺼번에 보냄) */
    fun enqueue(prefs: Prefs, point: JSONObject) {
        val q = runCatching { JSONArray(prefs.locationQueue) }.getOrElse { JSONArray() }
        q.put(point)
        val trimmed = JSONArray()
        for (i in maxOf(0, q.length() - 100) until q.length()) trimmed.put(q.get(i))
        prefs.locationQueue = trimmed.toString()
    }
}
