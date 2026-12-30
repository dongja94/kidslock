# 키즈락 (KidsLock)

아이의 Android 폰과 Windows PC 사용 시간을 부모가 관리하는 앱입니다.

- **사용량 모니터링**: 앱(프로그램)별 오늘 사용 시간, 지금 쓰는 앱, 최근 2주 그래프. 날짜를 고르면 지난 날의 앱별 기록도 볼 수 있습니다 (기록은 날마다 서버에 계속 보관). 기기를 껐다 켜도 기록은 지워지지 않고, 기기가 하루 한 번 지난 7일 기록을 다시 보내 자정 직전·인터넷이 끊겼던 동안의 몫을 채웁니다
- **규칙에 따른 제한**: 하루 총 사용 시간, 사용 가능한 시간대(요일별, 자정을 넘는 시간대 가능), 앱별 하루 시간, 항상 차단할 앱
- **특정 앱만 허용**: '허용 앱만' 모드, '항상 허용 앱'(잠금·시간 초과 때도 사용 가능, 사용 시간에 안 셈)
- **조르기 → 부모 허락**: 아이가 잠금 화면에서 조르기를 보내면 부모에게 SMS(승인 링크)가 갑니다. 부모는 링크를 눌러 로그인 없이 승인·거절하거나, 웹사이트에서 직접 처리합니다
- **부모 즉시 조치**: 지금 잠금, 허용 앱만, 규칙대로, 시간 추가, N분 잠금 해제, 특정 앱 N분 허용
- **위치 확인 (Android)**: 10분마다 위치를 기록하고 부모 웹의 구글 지도에 표시. '지금 위치 확인'을 누르면 보통 1분 안에 새 위치가 들어옵니다. 기록은 30일 보관
- **음성·영상 요청 (Android)**: 부모가 요청하면 아이 폰에 팝업이 뜨고, **아이가 승인해야** 앱 안에서 녹음·녹화해 보냅니다. 아이는 거절하거나 보내기 전에 확인·취소할 수 있고, 녹화 중임이 화면에 표시됩니다. 파일은 7일 보관

```
 아이 기기 (Android / PC)                    서버 (부모 웹사이트)                 부모
 ─────────────────────────                 ──────────────────────              ──────
 30초마다 규칙 받기       ◀── GET /api/device/policy ──
 1분마다 사용량 보고      ── POST /api/device/report ──▶   대시보드에 표시
 10분마다 위치 보고       ── POST /api/device/location ─▶  구글 지도에 표시
 음성·영상 요청 팝업·승인  ◀─ 요청 ── / ── 녹음·녹화 업로드 ─▶  웹에서 재생
 잠금 화면에서 조르기     ── POST /api/device/requests ─▶  SMS 발송 ──────────▶  문자의 링크 열기
                                                          /r/<토큰> 승인 ◀────  승인 / 거절
 5초마다 확인 → 해제      ◀── 허락(시간 추가·해제) ──
```

**다운로드**: [Begent Store](https://store.begentgroup.com/#/app/app-d1ec9f) (Android APK, Windows exe) · **부모 웹사이트**: https://kidslock.begentgroup.com

제한은 **기기에서 직접** 판단하므로 인터넷이 끊겨도 마지막으로 받은 규칙대로 동작합니다.

## 폴더

| 폴더 | 내용 | 기술 |
|---|---|---|
| [server/](server/) | 부모 웹사이트 + 기기 API + SMS | Node 24, `node:sqlite`, 의존성 없음 |
| [android/](android/) | 아이 Android 앱 | Kotlin, Jetpack Compose, minSdk 26 (Android 8+) |
| [pc/](pc/) | 아이 Windows 앱 (트레이 상주) | C# .NET 10 WinForms, 단일 exe |

## 1. 서버 실행

```bash
cd server
npm start                      # http://localhost:3000  (개발)
npm test                       # 전체 흐름 + SSO 로그인 테스트
```

운영 (Docker, studynote 와 같은 방식):

```bash
cp .env.example .env           # PUBLIC_URL, SMS 설정 입력
docker compose up -d --build   # 127.0.0.1:8110
# nginx: deploy/kidslock.begentgroup.com.conf 를 복사하고 certbot 으로 인증서 발급
```

**현재 운영**: https://kidslock.begentgroup.com (서버 `ssh guest`)
- `/opt/kidslock` 에 `server/` 내용 (`.env` 는 root 600, 덮어쓰지 않게), `sudo docker compose up -d --build` → 127.0.0.1:8110
- nginx: `/etc/nginx/sites-available/kidslock.begentgroup.com` (= `deploy/kidslock.begentgroup.com.conf`), 인증서 certbot webroot(`/var/www/kidslock.begentgroup.com`)
- 데이터: docker 볼륨 `kidslock_kidslock-data`
- 업데이트: `tar czf - --exclude=data --exclude=.env . | ssh guest 'sudo tar xzf - -C /opt/kidslock --no-same-owner'` 후 `cd /opt/kidslock && sudo docker compose up -d --build`

### 부모 로그인: Begent 계정(SSO)

부모 웹사이트는 [Begent SSO](https://sso.begentgroup.com) 로 로그인합니다 (OIDC, Authorization Code + PKCE). 연동 방식은 SSO 연동 가이드(<https://sso.begentgroup.com/docs/integration>)를 따릅니다.
- `.env` 에 `SSO_CLIENT_ID`·`SSO_CLIENT_SECRET`·`SSO_WEBHOOK_SECRET` 이 있으면 켜지고, 이메일·비밀번호 가입/로그인은 막힙니다 (비상용 `LOCAL_LOGIN=true`). 없으면(개발·테스트) 이메일·비밀번호로 로그인합니다.
- 라우트: `GET /auth/sso/start` → SSO → `GET /auth/sso/callback` (처음이면 부모 계정 생성) · `POST /auth/sso/webhook` (탈퇴 시 부모 계정과 기기·기록 삭제, 정보 수정 반영, 통합 로그아웃)
- 이름·이메일·비밀번호 변경과 탈퇴는 Begent 계정 관리(<https://sso.begentgroup.com/account>)에서 합니다.
- 아이 기기는 SSO 와 무관하게 연결 코드 + 기기 토큰으로 인증합니다.
- SSO client `kidslock` 등록: redirect `https://kidslock.begentgroup.com/auth/sso/callback`, webhook `https://kidslock.begentgroup.com/auth/sso/webhook`. 비밀 값은 서버의 `/opt/kidslock/.env`(root, 600)에만 있습니다.

### SMS 설정 (`.env`)

| `SMS_PROVIDER` | 동작 |
|---|---|
| `solapi` | 국내 문자 ([solapi.com](https://solapi.com)). `SOLAPI_API_KEY`, `SOLAPI_API_SECRET`, `SMS_FROM`(사전 등록한 발신번호) |
| `twilio` | 해외 문자. `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `SMS_FROM` |
| `console` | 서버 로그에만 출력 (개발용) |
| `none` (기본) | 서버는 보내지 않음. **Android 는 아이 폰의 문자로 부모에게 직접 보냄**. PC 조르기는 부모 웹사이트에만 표시 |

### 구글 지도 설정 (`.env`, 선택)

- `GOOGLE_MAPS_API_KEY` 가 **없으면**: 키가 필요 없는 구글 지도 임베드로 마지막 위치(또는 목록에서 고른 지점) 한 곳을 보여 줍니다.
- **있으면**: Maps JavaScript API 로 하루 이동 경로(선과 점)까지 그립니다. Google Cloud 콘솔에서 결제 계정을 연결하고 Maps JavaScript API 를 사용 설정한 뒤 키를 만드세요. 키는 브라우저에 노출되므로 **애플리케이션 제한: 웹사이트** `https://kidslock.begentgroup.com/*`, **API 제한: Maps JavaScript API** 를 꼭 걸어 두세요. 지도는 기기 화면을 열 때 한 번만 불러오며(자동 새로 고침 때 다시 불러오지 않음), 월 무료 사용량 안에서 충분합니다.

## 2. 부모: 웹사이트에서 준비

1. 웹사이트에서 **Begent 계정으로 로그인** (계정이 없으면 로그인 화면에서 가입). 처음 들어오면 휴대폰 번호(조르기 문자를 받을 번호)와 부모 PIN(아이 기기에서 설정을 열 때 쓰는 번호)을 정합니다
2. **+ 기기 추가** → Android 또는 Windows PC 선택 → 6자리 연결 코드가 나옴 (30분간 유효)
3. 기기를 연결한 뒤 기기 화면에서 규칙을 정하고 **규칙 저장**

### 기기 공유 (부모 여러 명이 함께 관리)
- 기기를 만든 부모가 기기 상세 → **함께 관리하는 부모** → **공유 초대 링크 만들기**를 누르고, 그 링크를 다른 부모에게 보냅니다. 링크는 3일 동안 유효하고 한 번만 쓸 수 있습니다.
- 받은 부모가 링크를 열어 로그인하고 수락하면 대시보드에 그 기기가 보입니다. 사용량 보기, 규칙 바꾸기, 잠금·해제, 조르기 승인을 함께 할 수 있습니다.
- 기기 삭제, 공유 초대, 다른 부모 빼기는 만든 부모만 할 수 있습니다. 공유받은 부모는 '공유 그만두기'로 스스로 빠질 수 있습니다.
- 아이 기기의 부모 PIN과 기기가 직접 보내는 조르기 문자는 만든 부모의 것을 씁니다. 서버 문자(Solapi·Twilio)가 켜져 있으면, 조르기 문자는 번호를 등록한 모든 부모에게 갑니다.

## 3. Android 설치

- APK: `android/app/build/outputs/apk/release/app-release.apk`
- 빌드: `cd android && gradlew assembleRelease` (JDK 17+, 예: Android Studio 의 jbr)
- 릴리스 서명: 키는 저장소 밖 `~/.android-keys/kidslock-release.properties` (`storeFile`, `storePassword`, `keyAlias`, `keyPassword`) 에 둡니다. 파일이 없으면 debug 키로 서명됩니다. **키를 잃어버리면 같은 앱으로 업데이트할 수 없으니 따로 백업하세요.**

1. 아이 폰에 APK 설치 → 키즈락 열기 → 서버 주소와 연결 코드 입력
2. 연결 직후 30분은 **관리 모드**(제한 없음)입니다. 이 동안 앱의 '보호 기능 설정' 항목을 모두 ✅ 로 만듭니다.
   - 사용 기록 접근, 접근성(앱 실행 감지), 다른 앱 위에 표시, 배터리 최적화 제외, 기기 관리자(삭제 방지), 문자 보내기, 알림, 위치(**항상 허용**)
   - 마이크·카메라 권한은 평소엔 요청하지 않고, 아이가 음성·영상 요청을 처음 승인할 때 묻습니다
   - 위치는 먼저 '앱 사용 중에만 허용'을 고르고, 이어서 열리는 설정 화면에서 **항상 허용**을 고릅니다. 위치 서비스(GPS)도 켜 두세요.
3. 이후 설정 앱은 차단됩니다(웹에서 끌 수 있음). 잠금 화면의 **🔑 부모님** 에 PIN 을 넣으면 15분 동안 제한이 멈춥니다.

접근성 권한이 꺼지면 모든 앱이 잠기고 '보호 기능이 꺼졌어요' 화면이 뜹니다(부모 PIN 으로 해제 후 다시 켜기). 부모 웹에도 '보호 기능 꺼짐'으로 표시됩니다.

## 4. Windows PC 설치

- 실행 파일: `pc/publish/KidsLock.exe` (단일 파일, .NET 설치 불필요)
- 빌드: `cd pc && dotnet publish KidsLock/KidsLock.csproj -c Release -o publish`

1. **아이는 표준 사용자 계정, 부모는 관리자 계정**으로 쓰는 것을 권장합니다 (아이가 관리자면 어떤 프로그램이든 우회할 수 있음)
2. `KidsLock.exe` 를 `C:\Program Files\KidsLock\` 에 복사 (아이가 지우거나 바꿀 수 없는 위치)
3. 아이 계정에서 실행 → **관리자 권한으로 다시 열기**(부모 관리자 암호 입력) → 서버 주소·연결 코드 입력
   - 연결 정보는 `C:\ProgramData\KidsLock\device.json` 에 저장되고 아이 계정은 읽기만 가능
   - 모든 사용자의 시작 프로그램(HKLM Run)에 등록됨
4. 트레이 아이콘 더블클릭 → 상태·조르기·부모 메뉴(관리 모드, 연결 해제, 끄기: PIN 필요)

PC 동작 방식:
- 1초마다 앞에 있는 프로그램을 확인해 사용 시간을 셉니다 (입력이 5분 넘게 없으면 안 셈, 전체 화면 동영상은 셈)
- 기기 전체가 막히면 모든 모니터를 덮는 잠금 화면이 뜨고, Win 키·Alt+Tab·Alt+F4 를 막으며, 허용 프로그램만 실행할 수 있습니다
- 앱 하나만 막히면(앱별 시간 초과·차단 앱) 그 프로그램을 닫고 안내 화면을 보여 줍니다
- 연결된 동안 작업 관리자를 끕니다 (관리 모드·연결 해제 시 다시 켜짐)
- 앱 이름은 실행 파일 이름(`chrome.exe`, `minecraft.exe` 등)으로 지정합니다. 부모 웹의 '기기에서 본 앱' 목록에서 고를 수 있습니다

## 조르기 흐름

1. 아이: 잠금 화면(또는 앱의 '🙏 부모님께 조르기')에서 시간(15분·30분·1시간)과 이유를 적고 보냄
   - 앱이 막힘 → "이 앱 더 쓰게 해 주세요" / 시간 초과 → "시간을 더 주세요" / 잠금·쉬는 시간 → "잠금을 풀어 주세요"
2. 부모: 문자 `[키즈락] 민준 폰: 30분만 더 쓰게 해 주세요 "숙제 다 했어요" 승인/거절: https://.../r/xxxx`
3. 부모가 링크에서 시간을 고쳐 승인하거나 거절 (한마디 남기기 가능). 링크는 24시간 유효하고 한 번만 쓸 수 있음
4. 아이 기기는 대기 중일 때 5초마다 확인 → 승인되면 잠금 화면이 닫히고 알림이 뜸 (앱 하나만 막혔던 경우 그 앱을 다시 열어 줌)

## 업데이트 알림

두 앱 모두 [Begent Store 업데이트 API](https://store.begentgroup.com/docs/update-api) (slug `app-d1ec9f`) 로 새 버전을 확인합니다.
- 12시간에 한 번 확인하고, 새 버전이 있으면 "업데이트 / 나중에" 를 묻습니다 ('나중에' 누른 버전은 다시 묻지 않음). 실패는 조용히 무시합니다.
- 앱 화면 아래의 `키즈락 vX.Y.Z · 업데이트 확인` (PC 는 트레이 메뉴에도 있음) 으로 바로 확인할 수 있습니다.
- '업데이트' 를 누르면 기본 브라우저로 스토어 페이지를 엽니다. 브라우저가 규칙에 막혀 있어도 10분 동안은 열 수 있습니다.
- 새 버전을 올릴 때는 Android `versionName`(+ `versionCode`) 과 PC `.csproj` 의 `Version` 을 스토어에 올리는 버전과 같게 맞춥니다.

## 규칙 판정 순서 (Android·PC 동일)

1. 필수 앱(키즈락, 전화·긴급 통화, 키보드, 시스템 화면)은 항상 허용
2. **항상 차단 앱** → 막음 (단, 그 앱을 부모가 잠시 허용했으면 허용)
3. **잠금 해제 중** 또는 **앱 잠시 허용** → 허용
4. **항상 허용 앱** → 허용
5. (Android) 설정 앱 차단이 켜져 있으면 설정 앱 막음
6. 모드가 **잠금** / **허용 앱만** → 막음
7. **사용 가능한 시간대**가 아니면 막음
8. **하루 사용 시간**(+ 오늘 추가 시간)을 넘으면 막음
9. **앱별 하루 시간**을 넘으면 그 앱만 막음

## 알아 둘 점 / 한계

- Android 는 Google Play 정책상 접근성·SMS 권한을 쓰는 앱 심사가 까다롭습니다. 지금은 Begent Store 를 통한 **직접 설치(사이드로드)** 기준입니다.
- 1.0.0 APK 는 debug 키로 서명되었고 1.1.0 부터 정식 키로 서명합니다. 1.0.0 을 설치한 기기는 지우고 새로 설치해야 합니다.
- 부모 PIN 은 기기에서 오프라인으로 확인하기 위해 해시로 내려보냅니다. 4~8자리라 기기를 루팅·분석할 수 있는 아이에게는 강한 보호가 아닙니다.
- 부모가 PIN 을 아직 정하지 않았으면 기기의 부모 PIN 은 `0000` 입니다. 웹 대시보드에서 등록을 안내합니다.
- PC 에서 아이가 관리자 계정이면 프로그램을 끄거나 지울 수 있습니다. 표준 사용자 계정을 쓰세요.
- 웹에서 기기를 삭제하면 기기의 연결이 풀리고 제한이 멈춥니다.
- 위치는 Google Play 서비스 없이 기본 위치 기능으로 10분마다 한 번씩만 잽니다. 실내에서는 GPS 대신 Wi-Fi·기지국 위치라 오차가 수백 m 일 수 있습니다(웹에 오차 반경 표시). 폰이 꺼져 있거나 인터넷이 끊기면 그동안 잰 위치를 모아 두었다가 연결되면 보냅니다.
- 위치 추적은 아이에게 알리고 쓰는 것을 권합니다. 아이 폰 상단에 위치 사용 표시가 뜹니다.
- 음성·영상은 **아이가 폰에서 직접 승인하고 녹화**하는 방식입니다. 부모가 몰래 켜서 녹음·녹화하지 않습니다(동의 기반). 녹화에는 마이크·카메라 권한이 필요하며, 처음 승인할 때 권한을 묻습니다. 아이가 응답하지 않으면 10분 뒤 요청이 만료됩니다.

## 라이선스

[MIT](LICENSE)
