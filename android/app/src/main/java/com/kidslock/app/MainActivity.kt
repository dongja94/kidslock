package com.kidslock.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import kotlinx.coroutines.launch

/** 처음 연결(서버 주소 + 연결 코드), 권한 켜기, 오늘 상태 보기 */
class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent { KidsTheme(isSystemInDarkTheme()) { Root() } }
    }

    @Composable
    private fun Root() {
        val prefs = remember { Prefs(this) }
        var paired by remember { mutableStateOf(prefs.paired) }
        val ui by Guard.ui.collectAsState()
        LaunchedEffect(ui.policy, ui.syncError) { paired = prefs.paired }
        val scope = rememberCoroutineScope()
        var update by remember { mutableStateOf<StoreUpdate.Latest?>(null) }
        var noUpdate by remember { mutableStateOf(false) }
        Column(
            Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).systemBarsPadding()
                .verticalScroll(rememberScrollState()).padding(20.dp),
        ) {
            Text("🔒 키즈락", fontSize = 26.sp, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onBackground)
            Spacer(Modifier.height(16.dp))
            if (!paired) PairScreen(prefs) { paired = true } else StatusScreen(prefs) { paired = false }
            Text(
                "키즈락 v${BuildConfig.VERSION_NAME} · 업데이트 확인",
                fontSize = 12.sp, color = MaterialTheme.colorScheme.onBackground.copy(alpha = .6f),
                modifier = Modifier.padding(top = 16.dp).clickable {
                    scope.launch { update = StoreUpdate.check(this@MainActivity, force = true); if (update == null) noUpdate = true }
                },
            )
            if (noUpdate) Text("최신 버전이에요", fontSize = 12.sp, color = MaterialTheme.colorScheme.primary)
        }

        // 스토어 새 버전 알림 (12시간에 한 번 확인)
        LaunchedEffect(Unit) { update = StoreUpdate.check(this@MainActivity) }
        update?.let { u ->
            AlertDialog(
                onDismissRequest = { update = null },
                title = { Text("새 버전 ${u.version}") },
                text = { Text(u.notes.ifBlank { "키즈락 새 버전이 나왔어요. 스토어에서 받아 설치해 주세요." }) },
                confirmButton = { TextButton(onClick = { StoreUpdate.open(this@MainActivity, u.pageUrl); update = null }) { Text("업데이트") } },
                dismissButton = { TextButton(onClick = { StoreUpdate.skip(this@MainActivity, u.version); update = null }) { Text("나중에") } },
            )
        }
    }

    @Composable
    private fun PairScreen(prefs: Prefs, onPaired: () -> Unit) {
        var server by remember { mutableStateOf(prefs.server) }
        var code by remember { mutableStateOf("") }
        var busy by remember { mutableStateOf(false) }
        var error by remember { mutableStateOf<String?>(null) }
        val scope = rememberCoroutineScope()
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("부모님 기기와 연결하기", fontWeight = FontWeight.Bold, fontSize = 18.sp)
                Text("부모님이 키즈락 웹사이트에서 '기기 추가'를 누르면 6자리 연결 코드가 나와요.")
                OutlinedTextField(server, { server = it.trim() }, label = { Text("서버 주소") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(
                    code, { code = it.filter(Char::isDigit).take(6) }, label = { Text("연결 코드 (6자리)") }, singleLine = true,
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), modifier = Modifier.fillMaxWidth(),
                )
                error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
                Button(
                    enabled = !busy && code.length == 6 && server.startsWith("http"),
                    onClick = {
                        busy = true; error = null
                        scope.launch {
                            try {
                                val r = Api(prefs).pair(server.trimEnd('/'), code)
                                prefs.server = server
                                prefs.token = r.getString("token")
                                prefs.deviceName = r.optString("name")
                                prefs.adminUntil = System.currentTimeMillis() + 30 * 60_000   // 권한 설정할 시간
                                GuardService.start(this@MainActivity)
                                Guard.requestSync()
                                onPaired()
                            } catch (e: Exception) {
                                error = e.message ?: "연결하지 못했어요"
                            } finally {
                                busy = false
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text(if (busy) "연결 중…" else "연결하기") }
            }
        }
    }

    @SuppressLint("BatteryLife")
    @Composable
    private fun StatusScreen(prefs: Prefs, onUnpaired: () -> Unit) {
        val ui by Guard.ui.collectAsState()
        val s = ui.policy
        var tick by remember { mutableIntStateOf(0) }
        LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { tick++; GuardService.start(this@MainActivity); Guard.requestSync() }
        var pinFor by remember { mutableStateOf<(() -> Unit)?>(null) }
        val smsPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { tick++ }
        val notifPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { tick++ }
        val bgLocPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { tick++; GuardService.start(this@MainActivity) }
        val locPerm = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
            tick++
            GuardService.start(this@MainActivity)   // 서비스에 위치 종류를 더함
            // Android 11 이상은 '항상 허용'을 따로 물어야 한다 (설정 화면으로 이동)
            if (Build.VERSION.SDK_INT >= 30 && Locator.hasForeground(this@MainActivity) && !Locator.hasBackground(this@MainActivity)) {
                bgLocPerm.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
            }
        }
        val now = System.currentTimeMillis()
        val adminOn = prefs.adminUntil > now

        // 설정 화면을 여는 동작은 부모 PIN 확인 후 (설정 앱이 차단된 경우)
        fun guarded(action: () -> Unit) {
            if (prefs.adminUntil > System.currentTimeMillis()) action() else pinFor = action
        }

        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp)) {
                Text(prefs.deviceName.ifBlank { "내 기기" }, fontWeight = FontWeight.Bold, fontSize = 18.sp)
                val state = when {
                    adminOn -> "관리 모드: ${(prefs.adminUntil - now) / 60000 + 1}분 동안 제한 멈춤"
                    s == null -> "규칙을 받는 중…"
                    s.grants.unlockUntil > now + s.serverTimeOffset -> "잠금 해제 중"
                    s.policy.mode == "locked" -> "🔒 잠금"
                    s.policy.mode == "whitelist" -> "허용된 앱만 사용 가능"
                    else -> "규칙대로 사용 중"
                }
                Text(state, color = MaterialTheme.colorScheme.primary)
                val limit = s?.policy?.dailyLimitMinutes
                if (s != null && limit != null) {
                    val extra = if (s.grants.date == Device.today()) s.grants.extraMinutes else 0
                    val total = (limit + extra) * 60L
                    Spacer(Modifier.height(8.dp))
                    Text("오늘 ${fmtMinutes(ui.countedSeconds)} / ${fmtMinutes(total)}" + if (extra > 0) " (+${extra}분)" else "")
                    LinearProgressIndicator(
                        progress = { if (total > 0) (ui.countedSeconds.toFloat() / total).coerceIn(0f, 1f) else 1f },
                        modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                    )
                }
                ui.syncError?.let { Text(it, color = MaterialTheme.colorScheme.error, fontSize = 13.sp, modifier = Modifier.padding(top = 6.dp)) }
                Spacer(Modifier.height(10.dp))
                Button(onClick = {
                    startActivity(Intent(this@MainActivity, LockActivity::class.java).putExtra(LockActivity.EXTRA_REASON, Reason.NONE.name))
                }, modifier = Modifier.fillMaxWidth()) { Text("🙏 부모님께 조르기") }
            }
        }

        // 오늘 많이 쓴 앱
        val top = ui.usage.filter { it.key != packageName && it.value > 60_000 }.entries.sortedByDescending { it.value }.take(6)
        if (top.isNotEmpty()) {
            Spacer(Modifier.height(12.dp))
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(16.dp)) {
                    Text("오늘 사용한 앱", fontWeight = FontWeight.Bold)
                    top.forEach { (pkg, ms) ->
                        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 8.dp)) {
                            AppIcon(pkg, 28.dp); Spacer(Modifier.width(10.dp))
                            Text(Device.label(this@MainActivity, pkg), Modifier.weight(1f)); Text(fmtMinutes(ms / 1000))
                        }
                    }
                }
            }
        }

        // 권한 점검
        Spacer(Modifier.height(12.dp))
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp)) {
                Text("보호 기능 설정", fontWeight = FontWeight.Bold)
                Text("모두 ✅ 가 되어야 제대로 동작해요. (부모님이 설정해 주세요)", fontSize = 13.sp)
                check(tick >= 0) // tick 이 바뀌면 권한 상태를 다시 읽음
                PermRow("사용 기록 접근", Device.hasUsageAccess(this@MainActivity)) {
                    guarded { startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)) }
                }
                PermRow("접근성 (앱 실행 감지)", Device.hasAccessibility(this@MainActivity)) {
                    guarded { startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS)) }
                }
                PermRow("다른 앱 위에 표시 (잠금 화면)", Device.hasOverlay(this@MainActivity)) {
                    guarded { startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))) }
                }
                PermRow("배터리 최적화 제외 (꺼지지 않게)", Device.ignoresBattery(this@MainActivity)) {
                    guarded { startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName"))) }
                }
                PermRow("기기 관리자 (앱 삭제 방지)", Device.isAdmin(this@MainActivity)) {
                    guarded {
                        startActivity(
                            Intent(DevicePolicyManager.ACTION_ADD_DEVICE_ADMIN)
                                .putExtra(DevicePolicyManager.EXTRA_DEVICE_ADMIN, ComponentName(this@MainActivity, AdminReceiver::class.java))
                                .putExtra(DevicePolicyManager.EXTRA_ADD_EXPLANATION, "아이가 키즈락을 마음대로 지우지 못하게 합니다."),
                        )
                    }
                }
                PermRow("문자 보내기 (조르기 문자)", Device.hasSms(this@MainActivity)) { smsPerm.launch(Manifest.permission.SEND_SMS) }
                PermRow("위치 (항상 허용, 부모님이 위치 확인)", Locator.hasBackground(this@MainActivity)) {
                    if (!Locator.hasForeground(this@MainActivity)) {
                        val perms = mutableListOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
                        if (Build.VERSION.SDK_INT == 29) perms += Manifest.permission.ACCESS_BACKGROUND_LOCATION   // Android 10 은 한 번에
                        locPerm.launch(perms.toTypedArray())
                    } else bgLocPerm.launch(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
                }
                if (Locator.hasForeground(this@MainActivity)) {
                    PermRow("위치 서비스 켜짐", Locator.enabled(this@MainActivity)) {
                        guarded { startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS)) }
                    }
                }
                if (Build.VERSION.SDK_INT >= 33) {
                    PermRow("알림 (허락 결과 알림)", checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == android.content.pm.PackageManager.PERMISSION_GRANTED) {
                        notifPerm.launch(Manifest.permission.POST_NOTIFICATIONS)
                    }
                }
            }
        }

        // 부모 메뉴
        Spacer(Modifier.height(12.dp))
        Card(Modifier.fillMaxWidth()) {
            Column(Modifier.padding(16.dp)) {
                Text("부모님 메뉴", fontWeight = FontWeight.Bold)
                Text("서버: ${prefs.server}", fontSize = 13.sp)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 8.dp)) {
                    if (adminOn) OutlinedButton(onClick = { prefs.adminUntil = 0; tick++; Guard.requestSync() }) { Text("관리 모드 끄기") }
                    else OutlinedButton(onClick = { guarded {} }) { Text("관리 모드 (15분)") }
                    TextButton(onClick = {
                        guarded {
                            prefs.unpair(); Guard.setPolicy(this@MainActivity, null)
                            stopService(Intent(this@MainActivity, GuardService::class.java))
                            onUnpaired()
                        }
                    }) { Text("연결 해제", color = MaterialTheme.colorScheme.error) }
                }
            }
        }

        pinFor?.let { action ->
            PinDialog(onDismiss = { pinFor = null }) { pin ->
                if (Prefs.checkPin(pin, s)) {
                    prefs.adminUntil = System.currentTimeMillis() + 15 * 60_000
                    pinFor = null; tick++
                    action()
                    true
                } else false
            }
        }
    }

    @Composable
    private fun PermRow(name: String, ok: Boolean, onFix: () -> Unit) {
        HorizontalDivider(Modifier.padding(vertical = 6.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text((if (ok) "✅ " else "❌ ") + name, Modifier.weight(1f))
            if (!ok) TextButton(onClick = onFix) { Text("켜기") }
        }
    }
}
