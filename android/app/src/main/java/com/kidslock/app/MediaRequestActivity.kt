package com.kidslock.app

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.widget.Toast
import android.widget.VideoView
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.FileOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.camera.view.PreviewView
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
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
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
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
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * 부모가 음성·영상을 요청하면 뜨는 화면.
 * 아이가 '승인'을 눌러야 녹음·녹화가 시작되고, 녹화 중임이 화면에 분명히 보인다.
 * 아이는 거절하거나, 녹화한 것을 직접 들어보고/보고 다시 찍거나 보내지 않을 수 있다.
 * 보내지 않고 화면을 닫으면(뒤로 가기) '거절'로 처리한다. 홈 버튼으로 나가면 요청은 그대로 두고,
 * 알림을 남겨 두어 다시 들어올 수 있게 한다. 부모가 웹에서 취소하면 팝업이 닫힌다.
 */
class MediaRequestActivity : ComponentActivity() {
    private var reqId by mutableLongStateOf(0L)
    private var kind by mutableStateOf("audio")
    private var maxSeconds by mutableIntStateOf(15)
    private var phaseNow = "consent"   // 지금 화면 단계 (새 요청이 왔을 때·닫힐 때 판단용)
    private var resolved = false        // 보냈거나 거절했음
    private var openedAt = 0L           // 이 요청을 연 시각 (그 뒤에 받은 규칙에 요청이 없으면 취소된 것)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!readIntent(intent)) { finish(); return }
        cleanupFiles(keep = null)   // 예전에 남은 녹화 파일 정리
        setContent { KidsTheme { key(reqId) { Screen() } } }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val id = intent.getLongExtra(EXTRA_ID, 0)
        if (id == 0L || id == reqId) return
        // 아직 승인 전이면 새 요청으로 바꾼다 (서버는 새 요청이 오면 응답 없던 이전 요청을 접음).
        // 승인한 뒤라면 서버가 새 요청을 받지 않으므로 여기 올 일이 거의 없다.
        if (phaseNow == "consent") readIntent(intent)
    }

    private fun readIntent(i: Intent): Boolean {
        val id = i.getLongExtra(EXTRA_ID, 0)
        if (id == 0L) return false
        reqId = id
        kind = i.getStringExtra(EXTRA_KIND) ?: "audio"
        maxSeconds = i.getIntExtra(EXTRA_MAX, 15).coerceIn(5, 60)
        phaseNow = "consent"
        resolved = false
        openedAt = System.currentTimeMillis()
        return true
    }

    /** 요청이 끝났을 때만 알림을 지운다 (홈 버튼으로 나가도 알림으로 돌아올 수 있게) */
    private fun cancelNotice(id: Long = reqId) {
        getSystemService(NotificationManager::class.java).cancel(GuardService.mediaNotifyId(id))
    }

    override fun onDestroy() {
        super.onDestroy()
        if (!isFinishing) return
        val id = reqId
        // 보내지 않고 닫음 → 거절로 알린다 (보내는 중이면 업로드가 끝나게 둠)
        if (!resolved && id != 0L && phaseNow != "sending") {
            val api = Api(Prefs(applicationContext))
            appScope.launch { runCatching { api.mediaDecide(id, false, "아이가 창을 닫음") } }
            cancelNotice(id)
        }
        if (phaseNow != "sending") cleanupFiles(keep = null)
    }

    private fun cleanupFiles(keep: File?) {
        cacheDir.listFiles { f -> f.name.startsWith("rec_") }?.forEach { if (it != keep) it.delete() }
    }

    @Composable
    private fun Screen() {
        val api = remember { Api(Prefs(this)) }
        val isVideo = kind == "video"
        val id = reqId
        val parent = remember { Guard.ui.value.policy?.parentName?.ifBlank { "부모님" } ?: "부모님" }

        // consent → prep(권한) → ready → recording → review(보내기 전 확인) → sending
        var phase by remember { mutableStateOf("consent") }
        var error by remember { mutableStateOf<String?>(null) }
        var recordedFile by remember { mutableStateOf<File?>(null) }
        var recordedSeconds by remember { mutableIntStateOf(0) }
        var permBlocked by remember { mutableStateOf(false) }   // '다시 묻지 않음'으로 거절됨
        SideEffect { phaseNow = phase }

        // 부모가 웹에서 취소했거나 시간이 지나 만료됐으면 (화면을 연 뒤 받은 규칙에 이 요청이 없음) 닫는다
        val ui by Guard.ui.collectAsState()
        LaunchedEffect(ui.lastSync) {
            val s = ui.policy ?: return@LaunchedEffect
            if (resolved || phase == "sending" || phase == "expired" || ui.lastSync <= openedAt) return@LaunchedEffect
            if (s.mediaRequests.none { it.id == id }) {
                resolved = true
                cancelNotice(id)
                cleanupFiles(keep = null)
                error = "부모님이 요청을 취소했거나 시간이 지나서 끝났어요"
                phase = "expired"
            }
        }

        fun neededPerms(): Array<String> =
            if (isVideo) arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO) else arrayOf(Manifest.permission.RECORD_AUDIO)
        fun hasPerms() = neededPerms().all { ContextCompat.checkSelfPermission(this, it) == PackageManager.PERMISSION_GRANTED }

        // 권한까지 준비되면 서버에 '승인(녹화 중)'을 알리고 녹화 화면으로
        fun startFlow() {
            appScope.launch { runCatching { api.mediaDecide(id, true) } }
            phase = "ready"
        }
        val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { grants ->
            if (grants.values.all { it }) startFlow()
            else {
                // 다시 묻지 않음으로 거절된 권한은 설정에서만 켤 수 있다
                permBlocked = grants.filterValues { !it }.keys.any { !shouldShowRequestPermissionRationale(it) }
                error = "녹화하려면 ${if (isVideo) "카메라·마이크" else "마이크"} 권한이 필요해요" +
                    if (permBlocked) ". 설정에서 권한을 켜야 해요 (설정이 막혀 있으면 부모님 PIN 이 필요해요)" else ""
                phase = "consent"
            }
        }
        fun approve() {
            error = null
            if (hasPerms()) startFlow() else { phase = "prep"; permLauncher.launch(neededPerms()) }
        }
        fun deny() {
            resolved = true
            appScope.launch { runCatching { api.mediaDecide(id, false) } }   // 화면이 닫혀도 끝까지 보냄
            cancelNotice(id)
            cleanupFiles(keep = null)
            Toast.makeText(this, "보내지 않았어요", Toast.LENGTH_SHORT).show()
            finish()
        }
        fun send() {
            val file = recordedFile ?: return
            phase = "sending"; error = null
            val app = applicationContext
            appScope.launch {
                try {
                    api.mediaUpload(id, file, if (isVideo) "video/mp4" else "audio/mp4", recordedSeconds)
                    file.delete()
                    withContext(Dispatchers.Main) {
                        resolved = true
                        cancelNotice(id)
                        Toast.makeText(app, "${if (isVideo) "영상" else "음성"}을 보냈어요", Toast.LENGTH_LONG).show()
                        if (!isDestroyed) finish()
                    }
                } catch (e: Exception) {
                    withContext(Dispatchers.Main) {
                        val expired = e is ApiException && e.status == 409
                        if (expired) { resolved = true; file.delete(); cancelNotice(id) }
                        error = if (expired) "요청 시간이 지나서 보낼 수 없어요. 부모님께 다시 요청해 달라고 하세요" else (e.message ?: "보내지 못했어요")
                        phase = if (expired) "expired" else "review"
                    }
                }
            }
        }

        Box(Modifier.fillMaxSize().background(LockBg).systemBarsPadding()) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(22.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Spacer(Modifier.height(16.dp))
                Text(if (isVideo) "🎥" else "🎤", fontSize = 56.sp)
                Text(
                    "$parent 이(가) ${if (isVideo) "영상을" else "음성을"} 보내달라고 했어요",
                    color = Color.White, fontSize = 22.sp, fontWeight = FontWeight.Bold, textAlign = TextAlign.Center,
                    modifier = Modifier.padding(top = 8.dp),
                )

                when (phase) {
                    "consent" -> Card(
                        shape = RoundedCornerShape(20.dp),
                        colors = CardDefaults.cardColors(containerColor = Color.White.copy(alpha = .12f)),
                        modifier = Modifier.fillMaxWidth().padding(top = 20.dp),
                    ) {
                        Column(Modifier.padding(18.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(
                                "'승인'을 누르면 최대 ${maxSeconds}초 동안 ${if (isVideo) "녹화" else "녹음"}해서 $parent 에게 보내요.\n" +
                                    "보내기 전에 직접 ${if (isVideo) "보고" else "들어보고"} 정할 수 있고, 보내기 싫으면 거절하거나 닫아도 돼요.",
                                color = Color.White.copy(alpha = .9f), textAlign = TextAlign.Center,
                            )
                            error?.let { Text(it, color = Color(0xFFFFD2D2), modifier = Modifier.padding(top = 10.dp)) }
                            if (permBlocked) OutlinedButton(
                                onClick = {
                                    runCatching {
                                        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
                                    }
                                    permBlocked = false   // 돌아와서 다시 '승인'을 누르면 권한을 다시 확인
                                },
                                modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                            ) { Text("설정에서 권한 켜기", color = Color.White) }
                            Button(
                                onClick = { approve() },
                                colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = LockBg),
                                modifier = Modifier.fillMaxWidth().padding(top = 16.dp),
                            ) { Text("승인하고 ${if (isVideo) "녹화" else "녹음"}하기", fontWeight = FontWeight.Bold) }
                            OutlinedButton(onClick = { deny() }, modifier = Modifier.fillMaxWidth().padding(top = 8.dp)) {
                                Text("거절", color = Color.White)
                            }
                        }
                    }

                    "prep" -> LoadingBox("권한을 확인하는 중…")

                    "expired" -> Column(Modifier.padding(top = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                        Text(error ?: "", color = Color.White, textAlign = TextAlign.Center)
                        BigButton("닫기") { finish() }
                    }

                    else -> {
                        val onRecorded = { f: File, sec: Int -> recordedFile = f; recordedSeconds = sec; error = null; phase = "review" }
                        val onError = { msg: String -> error = msg; phase = "ready" }
                        if (isVideo) VideoRecorder(id, maxSeconds, phase, { phase = it }, onError, onRecorded, recordedFile, ::send, ::deny, error)
                        else AudioRecorder(id, maxSeconds, phase, { phase = it }, onError, onRecorded, recordedFile, ::send, ::deny, error)
                    }
                }
            }
        }
    }

    @Composable
    private fun LoadingBox(text: String) {
        Column(Modifier.padding(top = 30.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            CircularProgressIndicator(color = Color.White)
            Text(text, color = Color.White, modifier = Modifier.padding(top = 12.dp))
        }
    }

    // ---------- 음성 ----------
    @Composable
    private fun AudioRecorder(
        id: Long, maxSeconds: Int, phase: String, onPhase: (String) -> Unit, onError: (String) -> Unit,
        onRecorded: (File, Int) -> Unit, recorded: File?, onSend: () -> Unit, onCancel: () -> Unit, error: String?,
    ) {
        var recorder by remember { mutableStateOf<MediaRecorder?>(null) }
        var file by remember { mutableStateOf<File?>(null) }
        var elapsed by remember { mutableIntStateOf(0) }
        var player by remember { mutableStateOf<MediaPlayer?>(null) }

        fun stopPlay() { runCatching { player?.release() }; player = null }
        // 녹음 끝내기 (시간이 다 됐을 때와 버튼을 눌렀을 때 한 번만 처리됨)
        fun finishRecording() {
            val r = recorder ?: return
            recorder = null
            val ok = runCatching { r.stop() }.isSuccess   // 너무 짧으면 stop() 이 실패한다
            runCatching { r.release() }
            val f = file
            if (ok && f != null && f.length() > 0) onRecorded(f, elapsed.coerceAtLeast(1))
            else { f?.delete(); onError("너무 짧아서 녹음되지 않았어요. 다시 해 주세요") }
        }

        DisposableEffect(Unit) { onDispose { runCatching { recorder?.release() }; stopPlay() } }
        // 홈 버튼 등으로 화면을 떠나면 녹음을 멈춘다 (보이지 않는 곳에서 녹음되지 않게). 돌아오면 들어보고 정함
        LifecycleEventEffect(Lifecycle.Event.ON_STOP) { finishRecording(); stopPlay() }
        LaunchedEffect(phase) {
            if (phase != "recording") return@LaunchedEffect
            elapsed = 0
            while (elapsed < maxSeconds) { delay(1000); elapsed++ }
            finishRecording()
        }

        when (phase) {
            "recording" -> RecordingBox("🔴 녹음 중", elapsed, maxSeconds) { finishRecording() }
            "review" -> Column(horizontalAlignment = Alignment.CenterHorizontally) {
                OutlinedButton(onClick = {
                    if (player != null) stopPlay()
                    else recorded?.let { f ->
                        player = runCatching {
                            MediaPlayer().apply { setDataSource(f.absolutePath); setOnCompletionListener { stopPlay() }; prepare(); start() }
                        }.getOrNull()
                    }
                }, modifier = Modifier.padding(top = 18.dp)) { Text(if (player != null) "⏹ 그만 듣기" else "▶ 들어보기", color = Color.White) }
                ReviewBox(
                    onSend = { stopPlay(); onSend() }, retry = { stopPlay(); onPhase("ready") },
                    onCancel = { stopPlay(); onCancel() }, error = error,
                )
            }
            "sending" -> LoadingBox("보내는 중…")
            else -> {
                error?.let { Text(it, color = Color(0xFFFFD2D2), modifier = Modifier.padding(top = 14.dp)) }
                BigButton("🎤 녹음 시작") {
                    if (recorder != null) return@BigButton
                    val f = File(cacheDir, "rec_$id.m4a")
                    val r = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(this) else @Suppress("DEPRECATION") MediaRecorder()
                    try {
                        r.setAudioSource(MediaRecorder.AudioSource.MIC)
                        r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
                        r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
                        r.setAudioEncodingBitRate(96000)
                        r.setAudioSamplingRate(44100)
                        r.setOutputFile(f.absolutePath)
                        r.prepare(); r.start()
                        recorder = r; file = f; onPhase("recording")
                    } catch (e: Exception) {
                        runCatching { r.release() }; onError("마이크를 쓸 수 없어요")
                    }
                }
                OutlinedButton(onClick = onCancel, modifier = Modifier.padding(top = 8.dp)) { Text("거절", color = Color.White) }
            }
        }
    }

    // ---------- 영상 ----------
    @Composable
    private fun VideoRecorder(
        id: Long, maxSeconds: Int, phase: String, onPhase: (String) -> Unit, onError: (String) -> Unit,
        onRecorded: (File, Int) -> Unit, recorded: File?, onSend: () -> Unit, onCancel: () -> Unit, error: String?,
    ) {
        val context = this
        val lifecycleOwner = LocalLifecycleOwner.current
        // 미리보기는 화면에 붙을 때마다 새로 만든다 (확인 화면에서 돌아오면 다시 묶음)
        var previewView by remember { mutableStateOf<PreviewView?>(null) }
        var provider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
        var videoCapture by remember { mutableStateOf<VideoCapture<Recorder>?>(null) }
        var recording by remember { mutableStateOf<Recording?>(null) }
        var front by remember { mutableStateOf(true) }
        var elapsed by remember { mutableIntStateOf(0) }
        val reviewing = phase == "review" || phase == "sending"

        LaunchedEffect(front, previewView) {
            val pv = previewView ?: return@LaunchedEffect
            val p = runCatching { cameraProvider(context) }.getOrNull() ?: return@LaunchedEffect onError("카메라를 쓸 수 없어요")
            provider = p
            val want = if (front) CameraSelector.DEFAULT_FRONT_CAMERA else CameraSelector.DEFAULT_BACK_CAMERA
            val other = if (front) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
            // 앞 카메라가 없는 기기(일부 태블릿)는 뒤 카메라로
            val selector = listOf(want, other).firstOrNull { runCatching { p.hasCamera(it) }.getOrDefault(false) }
                ?: return@LaunchedEffect onError("이 기기에는 카메라가 없어요")
            val preview = Preview.Builder().build().also { it.setSurfaceProvider(pv.surfaceProvider) }
            val recorder = Recorder.Builder()
                .setQualitySelector(QualitySelector.from(Quality.SD, FallbackStrategy.lowerQualityOrHigherThan(Quality.SD))).build()
            val vc = VideoCapture.withOutput(recorder)
            runCatching {
                p.unbindAll()
                p.bindToLifecycle(lifecycleOwner, selector, preview, vc)
                videoCapture = vc
            }.onFailure { onError("카메라를 쓸 수 없어요") }
        }
        LaunchedEffect(phase) {
            // 확인하는 동안에는 카메라를 끈다 (녹화가 끝났다는 것이 분명하게)
            if (phase == "review") { runCatching { provider?.unbindAll() }; videoCapture = null }
            if (phase != "recording") return@LaunchedEffect
            elapsed = 0
            while (elapsed < maxSeconds) { delay(1000); elapsed++ }
            runCatching { recording?.stop() }
        }
        DisposableEffect(Unit) {
            onDispose {
                runCatching { recording?.stop() }
                runCatching { provider?.unbindAll() }
            }
        }

        Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
            Spacer(Modifier.height(14.dp))
            Box(Modifier.fillMaxWidth().aspectRatio(3f / 4f).background(Color.Black, RoundedCornerShape(16.dp))) {
                if (reviewing && recorded != null) {
                    // 보내기 전에 찍은 영상을 반복 재생해서 보여 준다
                    AndroidView(
                        factory = { ctx -> VideoView(ctx).apply { setVideoPath(recorded.absolutePath); setOnPreparedListener { mp -> mp.isLooping = true; start() } } },
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    AndroidView(factory = { ctx -> PreviewView(ctx).also { previewView = it } }, modifier = Modifier.fillMaxSize())
                }
                if (phase == "recording") Text(
                    "🔴 녹화 중 ${elapsed}초 / ${maxSeconds}초", color = Color.White, fontWeight = FontWeight.Bold,
                    modifier = Modifier.align(Alignment.TopStart).padding(10.dp)
                        .background(Color(0x88000000), RoundedCornerShape(8.dp)).padding(horizontal = 8.dp, vertical = 4.dp),
                )
            }
            Spacer(Modifier.height(14.dp))
            when (phase) {
                "recording" -> BigButton("⏹ 녹화 끝내기") { runCatching { recording?.stop() } }
                "review" -> ReviewBox(onSend, retry = { recorded?.delete(); onPhase("ready") }, onCancel, error)
                "sending" -> LoadingBox("보내는 중…")
                else -> {
                    error?.let { Text(it, color = Color(0xFFFFD2D2), modifier = Modifier.padding(bottom = 8.dp)) }
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Button(
                            onClick = {
                                val vc = videoCapture ?: return@Button
                                if (recording != null) return@Button   // 두 번 눌러도 한 번만
                                val f = File(cacheDir, "rec_$id.mp4")
                                val opts = FileOutputOptions.Builder(f).setDurationLimitMillis(maxSeconds * 1000L).build()
                                try {
                                    val pending = vc.output.prepareRecording(context, opts).apply {
                                        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) withAudioEnabled()
                                    }
                                    recording = pending.start(ContextCompat.getMainExecutor(context)) { ev ->
                                        if (ev is VideoRecordEvent.Finalize) {
                                            recording = null
                                            // 시간이 다 됐거나, 화면을 떠나 카메라가 꺼진 경우도 찍힌 만큼은 쓴다
                                            val ok = !ev.hasError() || ev.error == VideoRecordEvent.Finalize.ERROR_DURATION_LIMIT_REACHED ||
                                                ev.error == VideoRecordEvent.Finalize.ERROR_SOURCE_INACTIVE
                                            if (ok && f.length() > 0) onRecorded(f, elapsed.coerceIn(1, maxSeconds))
                                            else {
                                                f.delete()
                                                onError(if (ev.error == VideoRecordEvent.Finalize.ERROR_NO_VALID_DATA) "너무 짧아서 녹화되지 않았어요. 다시 해 주세요" else "녹화에 실패했어요")
                                            }
                                        }
                                    }
                                    onPhase("recording")
                                } catch (e: Exception) {
                                    recording = null
                                    onError("녹화를 시작하지 못했어요")
                                }
                            },
                            enabled = videoCapture != null,
                            colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = LockBg),
                        ) { Text("🎥 녹화 시작", fontWeight = FontWeight.Bold) }
                        OutlinedButton(onClick = { front = !front }) { Text("카메라 전환", color = Color.White) }
                    }
                    OutlinedButton(onClick = onCancel, modifier = Modifier.padding(top = 8.dp)) { Text("거절", color = Color.White) }
                }
            }
        }
    }

    @Composable
    private fun RecordingBox(label: String, elapsed: Int, maxSeconds: Int, onStop: () -> Unit) {
        Column(Modifier.padding(top = 24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Text(label, color = Color.White, fontSize = 20.sp, fontWeight = FontWeight.Bold)
            Text("${elapsed}초 / ${maxSeconds}초", color = Color.White.copy(alpha = .85f), modifier = Modifier.padding(top = 6.dp))
            BigButton("⏹ 끝내기", onClick = onStop)
        }
    }

    @Composable
    private fun ReviewBox(onSend: () -> Unit, retry: () -> Unit, onCancel: () -> Unit, error: String?) {
        Column(Modifier.padding(top = 14.dp), horizontalAlignment = Alignment.CenterHorizontally) {
            Text("다 됐어요. 부모님께 보낼까요?", color = Color.White, fontWeight = FontWeight.Bold)
            error?.let { Text(it, color = Color(0xFFFFD2D2), modifier = Modifier.padding(top = 8.dp)) }
            Button(
                onClick = onSend,
                colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = LockBg),
                modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
            ) { Text("보내기", fontWeight = FontWeight.Bold) }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(top = 8.dp)) {
                OutlinedButton(onClick = retry) { Text("다시 찍기", color = Color.White) }
                OutlinedButton(onClick = onCancel) { Text("보내지 않기", color = Color.White) }
            }
        }
    }

    @Composable
    private fun BigButton(text: String, onClick: () -> Unit) {
        Button(
            onClick = onClick,
            colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = LockBg),
            modifier = Modifier.fillMaxWidth().padding(top = 18.dp),
        ) { Text(text, fontWeight = FontWeight.Bold) }
    }

    private suspend fun cameraProvider(context: Context): ProcessCameraProvider = suspendCancellableCoroutine { cont ->
        val f = ProcessCameraProvider.getInstance(context)
        f.addListener({ try { cont.resume(f.get()) } catch (e: Exception) { cont.resumeWithException(e) } }, ContextCompat.getMainExecutor(context))
    }

    companion object {
        const val EXTRA_ID = "id"
        const val EXTRA_KIND = "kind"
        const val EXTRA_MAX = "max"
    }
}
