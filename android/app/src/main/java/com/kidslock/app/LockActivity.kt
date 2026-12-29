package com.kidslock.app

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.Telephony
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

/**
 * 잠금 화면. 막힌 앱 대신 보이며, 허용된 앱 실행·부모님께 조르기·긴급 전화·부모 PIN 을 제공한다.
 * reason=NONE 으로 열면 '미리 조르기' 화면이 된다.
 */
class LockActivity : ComponentActivity() {
    private var app by mutableStateOf<String?>(null)
    private var openedReason by mutableStateOf(Reason.NONE)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        readIntent(intent)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // 기기 전체가 잠긴 상태에서는 뒤로 가기로 빠져나갈 수 없다
                if (!openedReason.deviceWide) goHomeAndFinish()
            }
        })
        setContent { KidsTheme { LockScreen() } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        readIntent(intent)
    }

    private fun readIntent(i: Intent) {
        app = i.getStringExtra(EXTRA_APP)
        openedReason = runCatching { Reason.valueOf(i.getStringExtra(EXTRA_REASON) ?: "NONE") }.getOrDefault(Reason.NONE)
    }

    private fun goHomeAndFinish() {
        startActivity(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        finish()
    }

    private fun launch(pkg: String) {
        packageManager.getLaunchIntentForPackage(pkg)?.let {
            startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            finish()
        }
    }

    @OptIn(ExperimentalLayoutApi::class)
    @Composable
    private fun LockScreen() {
        val ui by Guard.ui.collectAsState()
        val prefs = remember { Prefs(this) }
        val api = remember { Api(prefs) }
        val scope = rememberCoroutineScope()
        val s = ui.policy
        val target = app
        val begOnly = openedReason == Reason.NONE

        // 지금도 막혀 있는지 다시 판정 (부모가 승인하면 자동으로 닫힘)
        val decision = remember(ui, target) { if (begOnly) Decision(false, Reason.NONE) else Guard.evaluate(this, target) }
        LaunchedEffect(decision.allowed, begOnly) {
            if (!begOnly && decision.allowed) {
                if (target != null && target !in Device.homePackages(this@LockActivity)) launch(target) else finish()
            }
        }
        val reason = if (begOnly) Reason.NONE else decision.reason
        val targetLabel = target?.let { Device.label(this, it) } ?: ""
        val usedMin = ui.countedSeconds / 60
        val extra = if (s != null && s.grants.date == Device.today()) s.grants.extraMinutes else 0

        val (emoji, title, detail) = when (reason) {
            Reason.LOCKED -> Triple("🔒", "부모님이 잠가 두었어요", "필요하면 부모님께 조르기를 보내 보세요")
            Reason.WHITELIST -> Triple("✅", "지금은 허용된 앱만 쓸 수 있어요", "아래 앱은 바로 쓸 수 있어요")
            Reason.SCHEDULE -> Triple("🌙", "지금은 쉬는 시간이에요", "사용 가능 시간: ${s?.let { Rules.scheduleText(it.policy.schedule) } ?: ""}")
            Reason.DAILY_LIMIT -> Triple("⏰", "오늘 쓸 수 있는 시간을 다 썼어요", "오늘 ${fmtMinutes(ui.countedSeconds)} 사용 / ${(s?.policy?.dailyLimitMinutes ?: 0) + extra}분")
            Reason.APP_LIMIT -> Triple("⏳", "$targetLabel 오늘 시간이 끝났어요", "하루 ${s?.policy?.appLimits?.get(target) ?: 0}분까지 쓸 수 있어요")
            Reason.BLOCKED_APP -> Triple("🚫", "$targetLabel 은(는) 쓸 수 없는 앱이에요", "꼭 필요하면 부모님께 조르기를 보내 보세요")
            Reason.SETTINGS -> Triple("⚙️", "설정은 부모님만 열 수 있어요", "부모님 PIN 을 입력하면 잠시 열 수 있어요")
            Reason.PROTECTION_OFF -> Triple("🛡️", "키즈락 보호 기능이 꺼졌어요", "부모님께 PIN 을 입력해 다시 켜 달라고 하세요")
            Reason.NONE -> Triple("🙏", "부모님께 조르기", if (s?.policy?.dailyLimitMinutes != null) "오늘 ${usedMin}분 사용 / ${s.policy.dailyLimitMinutes + extra}분" else "")
        }
        val begKind = when (reason) {
            Reason.APP_LIMIT, Reason.BLOCKED_APP, Reason.SETTINGS -> "app"
            Reason.LOCKED, Reason.WHITELIST, Reason.SCHEDULE -> "unlock"
            else -> "extra"
        }
        var minutes by remember { mutableStateOf(30) }
        var message by remember { mutableStateOf("") }
        var sending by remember { mutableStateOf(false) }
        var info by remember { mutableStateOf<String?>(null) }
        var showPin by remember { mutableStateOf(false) }
        val latest = s?.requests?.firstOrNull()

        val allowedApps = remember(s) {
            val launchable = Device.launchableApps(this).map { it.pkg }.toSet()
            val now = System.currentTimeMillis() + (s?.serverTimeOffset ?: 0)
            ((s?.policy?.allowedApps ?: emptySet()) + (s?.grants?.appUnlocks?.filterValues { it > now }?.keys ?: emptySet()))
                .filter { it in launchable }.sortedBy { Device.label(this, it) }
        }

        Box(Modifier.fillMaxSize().background(LockBg).systemBarsPadding()) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(22.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Spacer(Modifier.height(24.dp))
                Text(emoji, fontSize = 64.sp)
                Text(title, color = Color.White, fontSize = 24.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center)
                if (detail.isNotBlank()) Text(detail, color = Color.White.copy(alpha = .85f), textAlign = TextAlign.Center, modifier = Modifier.padding(top = 6.dp))

                if (allowedApps.isNotEmpty() && reason != Reason.PROTECTION_OFF) {
                    Spacer(Modifier.height(22.dp))
                    Text("쓸 수 있는 앱", color = Color.White.copy(alpha = .8f), fontSize = 13.sp)
                    FlowRow(horizontalArrangement = Arrangement.Center, modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
                        allowedApps.forEach { pkg -> AppTile(this@LockActivity, pkg, Color.White) { launch(pkg) } }
                    }
                }

                if (reason != Reason.PROTECTION_OFF && s != null) {
                    Spacer(Modifier.height(20.dp))
                    Card(
                        shape = RoundedCornerShape(20.dp),
                        colors = CardDefaults.cardColors(containerColor = Color.White.copy(alpha = .12f)),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(16.dp)) {
                            Text(
                                when (begKind) {
                                    "app" -> "🙏 $targetLabel 조금만 더 쓰게 해 주세요"
                                    "unlock" -> "🙏 잠금을 풀어 주세요"
                                    else -> "🙏 시간을 더 주세요"
                                },
                                color = Color.White, fontWeight = FontWeight.Bold, fontSize = 17.sp,
                            )
                            if (latest != null && System.currentTimeMillis() - latest.createdAt < 3 * 3600_000) {
                                val st = when (latest.status) {
                                    "pending" -> "⏳ 부모님 답을 기다리는 중 (${latest.minutes}분)"
                                    "approved" -> "🎉 ${latest.decidedMinutes}분 허락 받았어요"
                                    "denied" -> "🙅 이번에는 안 된대요"
                                    else -> "⌛ 시간이 지나 만료됐어요"
                                }
                                Text(st + (latest.note.takeIf { it.isNotBlank() }?.let { "\n💬 $it" } ?: ""), color = Color.White, modifier = Modifier.padding(top = 6.dp))
                            }
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(top = 10.dp)) {
                                listOf(15, 30, 60).forEach { m ->
                                    FilterChip(
                                        selected = minutes == m, onClick = { minutes = m },
                                        label = { Text(if (m == 60) "1시간" else "${m}분") },
                                        colors = FilterChipDefaults.filterChipColors(
                                            labelColor = Color.White, selectedContainerColor = Color.White, selectedLabelColor = LockBg,
                                        ),
                                    )
                                }
                            }
                            OutlinedTextField(
                                value = message, onValueChange = { message = it.take(100) },
                                placeholder = { Text("왜 필요한지 적어 보세요 (예: 숙제 다 했어요!)", color = Color.White.copy(alpha = .6f)) },
                                modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                                colors = OutlinedTextFieldDefaults.colors(
                                    focusedTextColor = Color.White, unfocusedTextColor = Color.White,
                                    focusedBorderColor = Color.White, unfocusedBorderColor = Color.White.copy(alpha = .5f), cursorColor = Color.White,
                                ),
                            )
                            Button(
                                onClick = {
                                    sending = true; info = null
                                    scope.launch {
                                        try {
                                            val reqApp = if (begKind == "app") target else null
                                            val r = api.request(begKind, minutes, reqApp, reqApp?.let { Device.label(this@LockActivity, it) }, message)
                                            if (r.optString("sms") != "sent") {
                                                // 서버가 문자를 보내지 않음 → 이 폰에서 부모님께 직접 문자
                                                runCatching { Telephony.Sms.getDefaultSmsPackage(this@LockActivity) }.getOrNull()
                                                    ?.let { Guard.allowTemporarily(it, 3 * 60_000) }
                                                val err = Sms.send(this@LockActivity, r.optString("parentPhone"), r.optString("smsText"))
                                                api.smsResult(r.optLong("id"), err == null, err)
                                                info = err ?: "부모님께 문자를 보냈어요! 답을 기다려 주세요"
                                            } else info = "부모님께 보냈어요! 답을 기다려 주세요"
                                            message = ""
                                            Guard.requestSync()
                                        } catch (e: Exception) {
                                            info = e.message ?: "보내지 못했어요"
                                        } finally {
                                            sending = false
                                        }
                                    }
                                },
                                enabled = !sending && latest?.status != "pending",
                                colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = LockBg),
                                modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                            ) { Text(if (sending) "보내는 중…" else "부모님께 조르기", fontWeight = FontWeight.Bold) }
                            info?.let { Text(it, color = Color.White, modifier = Modifier.padding(top = 6.dp)) }
                        }
                    }
                }

                Spacer(Modifier.height(20.dp))
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedButton(onClick = {
                        runCatching { startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
                    }) { Text("📞 전화", color = Color.White) }
                    OutlinedButton(onClick = { showPin = true }) { Text("🔑 부모님", color = Color.White) }
                    if (!reason.deviceWide) OutlinedButton(onClick = { goHomeAndFinish() }) { Text("닫기", color = Color.White) }
                }
                ui.syncError?.let { Text(it, color = Color.White.copy(alpha = .6f), fontSize = 12.sp, modifier = Modifier.padding(top = 12.dp)) }
            }
        }

        if (showPin) PinDialog(
            title = "부모님 PIN (15분 동안 제한 멈춤)",
            onDismiss = { showPin = false },
            onOk = { pin ->
                if (Prefs.checkPin(pin, s)) {
                    prefs.adminUntil = System.currentTimeMillis() + 15 * 60_000
                    showPin = false
                    Guard.requestSync()
                    if (reason == Reason.SETTINGS && target != null) launch(target) else finish()
                    true
                } else false
            },
        )
    }

    companion object {
        const val EXTRA_APP = "app"
        const val EXTRA_REASON = "reason"
    }
}
