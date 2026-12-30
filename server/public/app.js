// 키즈락 부모 웹 (의존성 없음)
const $ = (s, el = document) => el.querySelector(s);
const app = $('#app');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const DAYS = ['일', '월', '화', '수', '목', '금', '토'];
let me = null, config = {}, timer = null;
let editing = null;   // 규칙 편집 중인 기기 (자동 새로고침이 입력을 덮어쓰지 않게)

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/auth')) { me = null; render(); throw new Error(data.error || '로그인이 필요합니다'); }
  if (!res.ok) throw new Error(data.error || `오류 (${res.status})`);
  return data;
}

function toast(msg, err = false) {
  const t = $('#toast');
  t.textContent = msg; t.className = err ? 'err' : ''; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
}
const run = (fn) => async (...a) => { try { await fn(...a); } catch (e) { toast(e.message, true); } };

const fmtMin = (sec) => {
  const m = Math.round(sec / 60);
  return m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60 ? (m % 60) + '분' : ''}`.trim() : `${m}분`;
};
const fmtTime = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
const ago = (t) => {
  if (!t) return '연결 안 됨';
  const s = (Date.now() - t) / 1000;
  if (s < 90) return '지금 연결됨';
  if (s < 3600) return `${Math.round(s / 60)}분 전`;
  if (s < 86400) return `${Math.round(s / 3600)}시간 전`;
  return new Date(t).toLocaleDateString('ko-KR');
};
const online = (d) => d.lastSeen && Date.now() - d.lastSeen < 3 * 60 * 1000;
const platformName = (p) => (p === 'android' ? 'Android' : 'Windows PC');
const modeBadge = (d) => {
  if (d.grants.unlockUntil) return `<span class="badge ok">해제 중 ~${fmtTime(d.grants.unlockUntil)}</span>`;
  return { normal: '<span class="badge">규칙대로</span>', whitelist: '<span class="badge warn">허용 앱만</span>', locked: '<span class="badge bad">잠금</span>' }[d.policy.mode] || '';
};
const reqText = (r) => r.kind === 'app' ? `"${esc(r.appLabel || r.app)}" 앱 ${r.minutes}분` : r.kind === 'unlock' ? `잠금 해제 ${r.minutes}분` : `${r.minutes}분 더`;
const statusBadge = { pending: '<span class="badge warn">대기 중</span>', approved: '<span class="badge ok">승인</span>', denied: '<span class="badge gray">거절</span>', expired: '<span class="badge gray">만료</span>' };

// ---------- 라우팅 ----------
window.addEventListener('hashchange', () => { editing = null; render(); });
document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => { location.hash = b.dataset.view === 'home' ? '#/' : `#/${b.dataset.view}`; }));
$('#logout').addEventListener('click', run(async () => {
  const r = await api('/api/auth/logout', { method: 'POST' });
  me = null;
  if (r.redirect) location.href = r.redirect;   // Begent 계정(SSO)에서도 로그아웃
  else render();
}));

async function render() {
  clearTimeout(timer);
  $('#nav').hidden = !me;
  const h = location.hash;
  // 공유 초대 링크: 로그인 전이면 기억해 두었다가 로그인 후 이어서 연다
  const share = /^#\/share\/([A-Za-z0-9_-]{10,})/.exec(h);
  if (share && !me) localStorage.setItem('pendingShare', share[1]);
  if (!me) return renderAuth();
  const pending = localStorage.getItem('pendingShare');
  if (pending && !share && !h.includes('welcome=1')) { location.hash = `#/share/${pending}`; return; }
  document.querySelectorAll('[data-view]').forEach((b) => b.classList.toggle('on', (b.dataset.view === 'settings') === h.startsWith('#/settings')));
  try {
    if (share) await renderShare(share[1]);
    else if (h.startsWith('#/device/')) await renderDevice(Number(h.split('/')[2]));
    else if (h.startsWith('#/settings')) await renderSettings();
    else await renderHome();
  } catch (e) { if (me) app.innerHTML = `<div class="card">${esc(e.message)}</div>`; }
}

// ---------- 로그인 / 가입 ----------
function renderAuth(mode = 'login') {
  const ssoBox = config.sso ? `
  <div class="auth card center">
    <img src="/icon.svg" alt="" width="64" height="64">
    <h1>키즈락 부모 관리</h1>
    <p class="muted">아이의 폰·PC 사용 시간을 관리하고, 조르기를 승인해요.</p>
    <a class="btn pri" href="/auth/sso/start" style="display:block;padding:12px;text-decoration:none">Begent 계정으로 로그인</a>
    <p class="small muted" style="margin-top:12px">계정이 없으면 로그인 화면에서 가입할 수 있어요.</p>
  </div>` : '';
  const invited = localStorage.getItem('pendingShare') ? '<div class="card center">🤝 기기 공유 초대를 받았어요. 로그인하면 이어서 수락할 수 있어요.</div>' : '';
  if (config.sso && !config.localLogin) { app.innerHTML = invited + ssoBox; return; }
  app.innerHTML = ssoBox + `
  <div class="auth card">
    <div class="tabs seg"><button data-m="login" class="${mode === 'login' ? 'on' : ''}">로그인</button>
    ${config.allowSignup ? `<button data-m="register" class="${mode === 'register' ? 'on' : ''}">회원가입</button>` : ''}</div>
    <form id="authf">
      <label class="field"><span>이메일</span><input name="email" type="email" required autocomplete="email"></label>
      <label class="field"><span>비밀번호 ${mode === 'register' ? '(8자 이상)' : ''}</span><input name="password" type="password" required minlength="${mode === 'register' ? 8 : 1}" autocomplete="${mode === 'register' ? 'new-password' : 'current-password'}"></label>
      ${mode === 'register' ? `
      <label class="field"><span>부모 이름</span><input name="name" placeholder="예: 엄마"></label>
      <label class="field"><span>휴대폰 번호 (조르기 문자를 받을 번호)</span><input name="phone" type="tel" placeholder="010-1234-5678" required></label>
      <label class="field"><span>부모 PIN (숫자 4~8자리, 아이 기기에서 설정을 열 때 사용)</span><input name="pin" inputmode="numeric" pattern="\\d{4,8}" required></label>` : ''}
      <button class="pri" style="width:100%">${mode === 'register' ? '가입하기' : '로그인'}</button>
    </form>
  </div>`;
  app.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => renderAuth(b.dataset.m)));
  $('#authf').addEventListener('submit', run(async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.target));
    me = await api(mode === 'register' ? '/api/auth/register' : '/api/auth/login', { body: f });
    location.hash = '#/';
    render();
  }));
}

// ---------- 대시보드 ----------
async function renderHome() {
  const [devices, requests] = await Promise.all([api('/api/devices'), api('/api/requests')]);
  const pending = requests.filter((r) => r.status === 'pending');
  const recent = requests.filter((r) => r.status !== 'pending').slice(0, 6);
  app.innerHTML = `
    ${!me.phone || !me.hasPin ? `<div class="card" style="border-color:var(--warn)">⚠️ <a href="#/settings">설정</a>에서 ${!me.phone ? '휴대폰 번호' : ''}${!me.phone && !me.hasPin ? '와 ' : ''}${!me.hasPin ? '부모 PIN' : ''}을 등록해 주세요.</div>` : ''}
    ${pending.length ? `<h1>🙏 조르기 ${pending.length}건</h1>${pending.map(reqCard).join('')}` : ''}
    <div class="row between"><h1>아이 기기</h1><button class="pri" id="add">+ 기기 추가</button></div>
    ${devices.length ? `<div class="grid">${devices.map(deviceCard).join('')}</div>`
      : '<div class="card center muted">아직 기기가 없어요. <b>+ 기기 추가</b>를 눌러 아이의 Android 폰이나 PC 를 연결하세요.</div>'}
    ${recent.length ? `<h2 style="margin-top:22px">최근 조르기</h2>${recent.map(reqCard).join('')}` : ''}`;
  $('#add').addEventListener('click', addDevice);
  bindReqCards();
  app.querySelectorAll('[data-quick]').forEach((b) => b.addEventListener('click', run(async (e) => {
    e.stopPropagation();
    const [id, action, minutes] = b.dataset.quick.split(':');
    await api(`/api/devices/${id}/actions`, { body: { action, minutes: Number(minutes) || undefined } });
    toast('적용했어요. 기기에 곧 반영됩니다');
    render();
  })));
  app.querySelectorAll('[data-stop]').forEach((a) => a.addEventListener('click', (e) => e.stopPropagation()));
  app.querySelectorAll('[data-open]').forEach((c) => c.addEventListener('click', () => (location.hash = `#/device/${c.dataset.open}`)));
  timer = setTimeout(render, 10000);
}

function usageLine(d) {
  const used = d.today.totalSeconds;
  const limit = d.policy.dailyLimitMinutes;
  if (limit === null || limit === undefined) return `<div>오늘 <b>${fmtMin(used)}</b> 사용 <span class="muted small">(제한 없음)</span></div>`;
  const total = (limit + d.grants.extraMinutes) * 60;
  const pct = total ? Math.min(100, (used / total) * 100) : 100;
  return `<div>오늘 <b>${fmtMin(used)}</b> / ${fmtMin(total)} ${d.grants.extraMinutes ? `<span class="muted small">(+${d.grants.extraMinutes}분 추가)</span>` : ''}</div>
    <div class="bar ${used >= total ? 'over' : ''}"><i style="width:${pct}%"></i></div>`;
}

function adminOn(d) {
  const st = d.status || {};
  if (!st.adminMode || !online(d)) return false;
  return !st.adminUntil || st.adminUntil > Date.now();
}
function adminBadge(d) {
  if (!adminOn(d)) return '';
  const until = d.status.adminUntil ? ` ~${fmtTime(d.status.adminUntil)}` : '';
  return ` · <span class="badge warn">관리 모드 (제한 멈춤${until})</span>`;
}

function shareLine(d) {
  if (!d.mine) return `<div class="small"><span class="badge">🤝 ${esc(d.ownerName)} 님이 공유</span></div>`;
  if (d.sharedCount) return `<div class="small"><span class="badge">🤝 ${d.sharedCount}명과 공유 중</span></div>`;
  return '';
}

function deviceCard(d) {
  const st = d.status || {};
  return `<div class="card" data-open="${d.id}" style="cursor:pointer">
    <div class="row between"><b>${d.platform === 'android' ? '📱' : '💻'} ${esc(d.name)}</b>${modeBadge(d)}</div>
    ${shareLine(d)}
    <div class="small muted">${platformName(d.platform)} · ${d.paired ? ago(d.lastSeen) : '<span class="badge warn">연결 대기</span>'}
      ${st.protectionOff ? ' · <span class="badge bad">보호 기능 꺼짐</span>' : ''}${adminBadge(d)}</div>
    ${d.paired ? `${usageLine(d)}
      ${online(d) && st.currentApp ? `<div class="small">지금: ${esc(st.currentLabel || st.currentApp)} ${st.blocked ? '<span class="badge bad">차단됨</span>' : ''}</div>` : ''}
      <div class="small muted">${d.today.apps.slice(0, 3).map((a) => `${esc(a.label || a.app)} ${fmtMin(a.seconds)}`).join(' · ')}</div>
      ${d.location ? `<div class="small">📍 <a href="${gmapsUrl(d.location)}" target="_blank" rel="noopener" data-stop>마지막 위치 (${locAgo(d.location.at)})</a></div>` : ''}
      <div class="row" style="margin-top:10px">
        <button data-quick="${d.id}:lock">🔒 잠금</button>
        <button data-quick="${d.id}:whitelist">허용 앱만</button>
        <button data-quick="${d.id}:normal">규칙대로</button>
        <button data-quick="${d.id}:addTime:30">+30분</button>
        <button data-quick="${d.id}:unlock:60">1시간 해제</button>
      </div>` : `<p class="small">아이 기기의 키즈락 앱에 이 코드를 입력하세요</p><div class="code">${d.pairCode || '만료'}</div>`}
  </div>`;
}

function reqCard(r) {
  return `<div class="card req ${r.status}">
    <div class="row between"><div><b>${esc(r.deviceName)}</b> · ${reqText(r)}</div>${statusBadge[r.status] || ''}</div>
    ${r.message ? `<div>💬 “${esc(r.message)}”</div>` : ''}
    <div class="small muted">${new Date(r.createdAt).toLocaleString('ko-KR')}${r.sms?.startsWith('failed') ? ` · 문자 실패: ${esc(r.sms.slice(8))}` : ''}
      ${r.status === 'approved' ? ` · ${r.decidedMinutes}분 승인` : ''}</div>
    ${r.status === 'pending' ? `<div class="row" style="margin-top:8px">
      <input type="number" min="1" max="600" value="${r.minutes}" style="width:80px" data-min="${r.id}"> 분
      <button class="ok" data-approve="${r.id}">승인</button>
      <button class="bad" data-deny="${r.id}">거절</button></div>` : ''}
  </div>`;
}

function bindReqCards() {
  app.querySelectorAll('[data-approve]').forEach((b) => b.addEventListener('click', run(async () => {
    const minutes = Number($(`[data-min="${b.dataset.approve}"]`).value);
    await api(`/api/requests/${b.dataset.approve}/decide`, { body: { approve: true, minutes } });
    toast('승인했어요'); render();
  })));
  app.querySelectorAll('[data-deny]').forEach((b) => b.addEventListener('click', run(async () => {
    await api(`/api/requests/${b.dataset.deny}/decide`, { body: { approve: false } });
    toast('거절했어요'); render();
  })));
}

async function addDevice() {
  clearTimeout(timer);   // 입력하는 동안 대시보드 자동 새로 고침이 화면을 덮지 않게
  app.innerHTML = `<div class="card auth">
    <h2>기기 추가</h2>
    <label class="field"><span>기기 종류</span><select id="pf"><option value="android">Android 폰·태블릿</option><option value="windows">Windows PC</option></select></label>
    <label class="field"><span>이름</span><input id="nm" placeholder="예: 민준이 폰"></label>
    <div class="row"><button class="pri" id="mk">연결 코드 만들기</button><button id="cancel">취소</button></div>
  </div>`;
  $('#cancel').addEventListener('click', render);
  $('#mk').addEventListener('click', run(async () => {
    const d = await api('/api/devices', { body: { platform: $('#pf').value, name: $('#nm').value } });
    location.hash = `#/device/${d.id}`;
  }));
}

// ---------- 기기 상세 ----------
async function renderDevice(id) {
  const d = await api(`/api/devices/${id}`);
  if (editing?.id !== id) editing = { id, policy: structuredClone(d.policy), dirty: false };
  const p = editing.policy;
  const st = d.status || {};
  const knownApps = d.apps || [];
  const labelOf = (a) => knownApps.find((k) => k.app === a)?.label || a;
  const maxH = Math.max(1, ...d.history.map((h) => h.seconds));
  if (histDev !== id) { histDev = id; histDay = d.today.date; histCache = {}; }
  if (histDay > d.today.date) histDay = d.today.date;

  const partA = `
  <button class="back" id="back">← 대시보드</button>
  <div class="card">
    <div class="row between"><h1 style="margin:0">${d.platform === 'android' ? '📱' : '💻'} ${esc(d.name)}</h1>${modeBadge(d)}</div>
    ${shareLine(d)}
    <div class="small muted">${platformName(d.platform)} · ${d.paired ? ago(d.lastSeen) : '연결 대기'}
      ${st.appVersion ? ` · 앱 v${esc(st.appVersion)}` : ''}${st.protectionOff ? ' · <span class="badge bad">보호 기능 꺼짐: 기기에서 권한을 다시 켜 주세요</span>' : ''}${adminBadge(d)}</div>
    ${adminOn(d) ? '<p class="small">기기에서 부모 PIN 으로 연 <b>관리 모드</b>라 제한이 잠시 멈춰 있어요. 여기서 규칙을 저장하거나 잠금·해제 버튼을 누르면 관리 모드가 끝나고 바로 적용돼요.</p>' : ''}
    ${!d.paired ? `<hr><p>아이 기기에서 키즈락 앱을 열고 <b>서버 주소</b>와 아래 <b>연결 코드</b>를 입력하세요 (30분간 유효).</p>
      <div class="code">${d.pairCode || '만료됨'}</div><p class="small muted">서버 주소: ${esc(config.publicUrl)}</p>
      <button id="newcode">새 코드 받기</button>` : `
    <hr>${usageLine(d)}
    <div class="row" style="margin-top:8px">
      <button data-act="lock">🔒 지금 잠금</button><button data-act="whitelist">허용 앱만</button><button data-act="normal">규칙대로</button>
    </div>
    <div class="row" style="margin-top:8px">
      <input type="number" id="qm" value="30" min="1" max="1440" style="width:80px"> 분
      <button data-act="addTime">시간 추가</button><button data-act="unlock">잠금 해제</button>
      ${d.grants.unlockUntil || d.grants.appUnlocks.length ? '<button data-act="cancelUnlock" class="bad">해제 취소</button>' : ''}
      ${d.grants.extraMinutes ? '<button data-act="resetExtra">추가 시간 취소</button>' : ''}
    </div>
    ${d.grants.appUnlocks.length ? `<div class="small" style="margin-top:6px">잠시 허용된 앱: ${d.grants.appUnlocks.map((a) => `${esc(labelOf(a.app))} ~${fmtTime(a.until)}`).join(', ')}</div>` : ''}`}
  </div>`;

  const partB = `
  ${d.paired ? `
  <div class="card">
    <div class="row between"><h2 style="margin:0">사용 기록</h2>
      <div class="row"><button class="small" id="dprev" title="전날">◀</button>
      <input type="date" id="dpick" value="${histDay}" max="${d.today.date}">
      <button class="small" id="dnext" title="다음날" ${histDay >= d.today.date ? 'disabled' : ''}>▶</button></div></div>
    <div id="daylist">${dayList(histDay === d.today.date ? d.today.apps : histCache[histDay], histDay === d.today.date)}</div>
    <h3>최근 2주 <span class="small muted">(막대를 누르면 그날 기록)</span></h3>
    <div class="hist">${d.history.map((h) => `<div data-day="${h.date}" class="${h.date === histDay ? 'sel' : ''}" title="${h.date} ${fmtMin(h.seconds)}"><span>${Math.round(h.seconds / 60)}</span><i style="height:${(h.seconds / maxH) * 80}%"></i>${h.date.slice(8)}</div>`).join('') || '<span class="muted">기록 없음</span>'}</div>
  </div>` : ''}

  <div class="card" id="rules">
    <div class="row between"><h2>규칙</h2><span class="small muted" id="dirty">${editing.dirty ? '저장하지 않은 변경이 있어요' : ''}</span></div>
    <h3>기본 상태</h3>
    <div class="seg" id="mode">${[['normal', '규칙대로'], ['whitelist', '허용 앱만'], ['locked', '잠금']].map(([v, t]) => `<button data-v="${v}" class="${p.mode === v ? 'on' : ''}">${t}</button>`).join('')}</div>
    <p class="small muted">규칙대로: 아래 시간 제한·시간대를 따름 · 허용 앱만: '항상 허용' 앱만 실행 · 잠금: 모두 잠금 (항상 허용 앱·전화는 가능)</p>

    <h3>하루 사용 시간</h3>
    <div class="row"><label><input type="checkbox" id="nolimit" ${p.dailyLimitMinutes == null ? 'checked' : ''}> 제한 없음</label>
      <input type="number" id="limit" min="0" max="1440" value="${p.dailyLimitMinutes ?? 120}" style="width:90px" ${p.dailyLimitMinutes == null ? 'disabled' : ''}> 분</div>

    <h3>사용 가능한 시간대 <span class="muted small">(비우면 하루 종일)</span></h3>
    <div id="sched">${p.schedule.map((s, i) => `<div class="sched" data-i="${i}">
      <span class="days">${DAYS.map((n, di) => `<label><input type="checkbox" data-day="${di}" ${s.days.includes(di) ? 'checked' : ''}>${n}</label>`).join('')}</span>
      <input type="time" data-k="start" value="${s.start}"> ~ <input type="time" data-k="end" value="${s.end === '24:00' ? '23:59' : s.end}">
      <button class="bad" data-delsched="${i}">삭제</button></div>`).join('')}</div>
    <button id="addsched">+ 시간대 추가</button>

    <h3>항상 허용하는 앱 <span class="muted small">(잠금·시간 초과 때도 사용 가능, 사용 시간에 안 셈)</span></h3>
    ${chips(p.allowedApps, 'allowedApps', labelOf)}
    ${appAdder('allowedApps', knownApps, d.platform)}

    <h3>항상 차단하는 앱</h3>
    ${chips(p.blockedApps, 'blockedApps', labelOf)}
    ${appAdder('blockedApps', knownApps, d.platform)}

    <h3>앱별 하루 시간</h3>
    <ul class="apps">${Object.entries(p.appLimits).map(([a, m]) => `<li><span>${esc(labelOf(a))}</span><span><input type="number" min="0" max="1440" value="${m}" data-applimit="${esc(a)}" style="width:80px"> 분 <button class="bad" data-dellimit="${esc(a)}">삭제</button></span></li>`).join('')}</ul>
    ${appAdder('appLimits', knownApps, d.platform)}

    ${d.platform === 'android' ? `<h3>보호</h3><label><input type="checkbox" id="blockSettings" ${p.blockSettings ? 'checked' : ''}> 설정 앱 차단 (아이가 키즈락 권한을 끄지 못하게. 부모 PIN 으로 잠시 열 수 있음)</label>` : ''}
    <hr>
    <div class="row"><button class="pri" id="save">규칙 저장</button><button id="revert">되돌리기</button></div>
  </div>

  <div class="card">
    <h2>함께 관리하는 부모</h2>
    <ul class="apps">${d.members.map((m) => `<li><span>${esc(m.name)}${m.id === me.id ? ' <span class="muted small">(나)</span>' : ''}
      ${m.owner ? '<span class="badge">만든 사람</span>' : ''}</span>
      ${!m.owner && (d.mine || m.id === me.id) ? `<button class="bad" data-unshare="${m.id}">${m.id === me.id ? '공유 그만두기' : '빼기'}</button>` : ''}</li>`).join('')}</ul>
    ${d.mine ? `<p class="small muted">초대 링크를 다른 부모(배우자, 조부모 등)에게 보내 주세요. 링크를 열어 Begent 계정으로 로그인하고 수락하면, 이 기기의 규칙·잠금·조르기 승인을 함께 할 수 있어요. 링크는 3일 동안 한 번만 쓸 수 있어요.</p>
      <button id="mkshare">🤝 공유 초대 링크 만들기</button>
      <div id="sharebox"></div>`
    : '<p class="small muted">공유받은 기기예요. 규칙·잠금·조르기 승인을 함께 할 수 있어요. 기기 삭제와 공유 관리는 만든 부모만 할 수 있어요. 아이 기기의 부모 PIN 과 기기가 직접 보내는 조르기 문자는 만든 부모 것을 써요.</p>'}
  </div>

  <div class="card">
    <h2>기기 관리</h2>
    <div class="row"><input id="rename" value="${esc(d.name)}"><button id="dorename">이름 바꾸기</button>
    ${d.paired ? '<button id="repair">다시 연결 (새 코드)</button>' : ''}${d.mine ? '<button class="bad" id="del">기기 삭제</button>' : ''}</div>
  </div>`;

  // 위치 카드는 자동 새로 고침 때 다시 만들지 않는다 (지도가 깜박이거나 다시 불러오지 않게)
  if (app.dataset.dev !== String(id) || !$('#locwrap')) {
    app.innerHTML = '<div id="devA"></div><div id="locwrap"></div><div id="mediawrap"></div><div id="devB"></div>';
    app.dataset.dev = String(id);
    loc = null;
  }
  $('#devA').innerHTML = partA;
  $('#devB').innerHTML = partB;
  if (d.platform === 'android' && d.paired) renderLocation(d).catch((e) => console.warn(e));
  else $('#locwrap').innerHTML = '';
  if (d.platform === 'android' && d.paired) renderMediaCard(id);
  else $('#mediawrap').innerHTML = '';

  // 사용 기록: 날짜 고르기 (지난 날은 서버에서 그날 앱별 기록을 받아 온다)
  if (d.paired) {
    const pick = (day) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day || '')) return;
      histDay = day > d.today.date ? d.today.date : day;
      renderDevice(id).catch((e) => toast(e.message, true));
    };
    const shift = (n) => { const t = new Date(histDay + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); pick(t.toISOString().slice(0, 10)); };
    $('#dprev').addEventListener('click', () => shift(-1));
    $('#dnext').addEventListener('click', () => shift(1));
    $('#dpick').addEventListener('change', (e) => pick(e.target.value));
    app.querySelectorAll('.hist [data-day]').forEach((b) => b.addEventListener('click', () => pick(b.dataset.day)));
    if (histDay !== d.today.date) {
      const day = histDay;
      api(`/api/devices/${id}/usage?date=${day}`).then((r) => {
        histCache[day] = r.apps;
        if (histDev === id && histDay === day && $('#daylist')) $('#daylist').innerHTML = dayList(r.apps, false);
      }).catch((e) => toast(e.message, true));
    }
  }

  const markDirty = () => { editing.dirty = true; $('#dirty').textContent = '저장하지 않은 변경이 있어요'; };
  const rerender = () => { markDirty(); renderDevice(id); };
  $('#back').addEventListener('click', () => (location.hash = '#/'));
  $('#newcode')?.addEventListener('click', run(async () => { await api(`/api/devices/${id}/pair-code`, { method: 'POST' }); render(); }));
  app.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', run(async () => {
    await api(`/api/devices/${id}/actions`, { body: { action: b.dataset.act, minutes: Number($('#qm')?.value) || 30 } });
    // 잠금·허용 앱만·규칙대로는 규칙의 '기본 상태'를 바꾼다. 편집 중인 규칙에도 반영해야
    // 나중에 '규칙 저장'을 눌렀을 때 예전 상태로 되돌아가지 않는다.
    const modeOf = { lock: 'locked', whitelist: 'whitelist', normal: 'normal' }[b.dataset.act];
    if (modeOf) { if (editing.dirty) editing.policy.mode = modeOf; else editing = null; }
    toast('적용했어요. 기기에 곧 반영됩니다'); render();
  })));

  // 규칙 편집: 뭔가 고르거나 입력하기 시작하면 자동 새로 고침을 멈춘다
  $('#rules').addEventListener('input', () => clearTimeout(timer));
  $('#rules').addEventListener('focusin', () => clearTimeout(timer));
  $('#rename')?.addEventListener('focusin', () => clearTimeout(timer));
  $('#qm')?.addEventListener('focusin', () => clearTimeout(timer));
  $('#mode').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { p.mode = b.dataset.v; rerender(); }));
  $('#nolimit').addEventListener('change', (e) => { p.dailyLimitMinutes = e.target.checked ? null : Number($('#limit').value) || 120; rerender(); });
  $('#limit').addEventListener('input', (e) => { p.dailyLimitMinutes = Number(e.target.value); markDirty(); });
  app.querySelectorAll('.sched').forEach((row) => {
    const s = p.schedule[Number(row.dataset.i)];
    row.querySelectorAll('[data-day]').forEach((c) => c.addEventListener('change', () => {
      const day = Number(c.dataset.day);
      s.days = c.checked ? [...new Set([...s.days, day])].sort() : s.days.filter((x) => x !== day);
      markDirty();
    }));
    row.querySelectorAll('[data-k]').forEach((inp) => inp.addEventListener('change', () => {
      s[inp.dataset.k] = inp.dataset.k === 'end' && inp.value === '23:59' ? '24:00' : inp.value;
      markDirty();
    }));
  });
  app.querySelectorAll('[data-delsched]').forEach((b) => b.addEventListener('click', () => { p.schedule.splice(Number(b.dataset.delsched), 1); rerender(); }));
  $('#addsched').addEventListener('click', () => { p.schedule.push({ days: [1, 2, 3, 4, 5], start: '15:00', end: '21:00' }); rerender(); });
  app.querySelectorAll('[data-delchip]').forEach((b) => b.addEventListener('click', () => {
    const [key, a] = [b.dataset.key, b.dataset.delchip];
    p[key] = p[key].filter((x) => x !== a); rerender();
  }));
  app.querySelectorAll('[data-adder]').forEach((box) => {
    const key = box.dataset.adder;
    box.querySelector('button').addEventListener('click', () => {
      const a = (box.querySelector('input').value || box.querySelector('select').value).trim();
      if (!a) return toast('앱을 고르거나 입력하세요', true);
      if (key === 'appLimits') p.appLimits[a] = Number(box.querySelector('[data-mins]').value) || 60;
      else if (!p[key].includes(a)) p[key].push(a);
      rerender();
    });
  });
  app.querySelectorAll('[data-applimit]').forEach((inp) => inp.addEventListener('input', () => { p.appLimits[inp.dataset.applimit] = Number(inp.value); markDirty(); }));
  app.querySelectorAll('[data-dellimit]').forEach((b) => b.addEventListener('click', () => { delete p.appLimits[b.dataset.dellimit]; rerender(); }));
  $('#blockSettings')?.addEventListener('change', (e) => { p.blockSettings = e.target.checked; markDirty(); });
  $('#save').addEventListener('click', run(async () => {
    const saved = await api(`/api/devices/${id}`, { method: 'PUT', body: { policy: p } });
    editing = { id, policy: structuredClone(saved.policy), dirty: false };
    toast('규칙을 저장했어요'); render();
  }));
  $('#revert').addEventListener('click', () => { editing = null; render(); });

  // 관리
  $('#dorename').addEventListener('click', run(async () => { await api(`/api/devices/${id}`, { method: 'PUT', body: { name: $('#rename').value } }); toast('바꿨어요'); render(); }));
  $('#repair')?.addEventListener('click', run(async () => {
    if (!confirm('새 연결 코드를 만들까요? (기존 연결은 새 기기가 연결될 때까지 유지됩니다)')) return;
    await api(`/api/devices/${id}/pair-code`, { method: 'POST' }); render();
  }));
  $('#mkshare')?.addEventListener('click', run(async () => {
    clearTimeout(timer);
    const r = await api(`/api/devices/${id}/share`, { method: 'POST' });
    $('#sharebox').innerHTML = `<div class="row" style="margin-top:8px"><input id="sharelink" readonly value="${esc(r.link)}" style="flex:1;min-width:200px">
      <button id="copyshare" class="pri">복사</button></div>
      <p class="small muted">${new Date(r.expiresAt).toLocaleString('ko-KR')} 까지 · 한 번만 쓸 수 있어요</p>`;
    $('#copyshare').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(r.link); toast('링크를 복사했어요'); }
      catch { $('#sharelink').select(); toast('링크를 선택했어요. 복사해서 보내 주세요'); }
    });
  }));
  app.querySelectorAll('[data-unshare]').forEach((b) => b.addEventListener('click', run(async () => {
    const self = Number(b.dataset.unshare) === me.id;
    if (!confirm(self ? `'${d.name}' 공유를 그만둘까요? 더 이상 이 기기를 볼 수 없게 됩니다.` : '이 부모를 공유에서 뺄까요?')) return;
    await api(`/api/devices/${id}/share/${b.dataset.unshare}`, { method: 'DELETE' });
    if (self) location.hash = '#/'; else { toast('뺐어요'); render(); }
  })));
  $('#del')?.addEventListener('click', run(async () => {
    if (!confirm(`'${d.name}' 기기를 삭제할까요? 기록도 모두 지워집니다.`)) return;
    await api(`/api/devices/${id}`, { method: 'DELETE' }); location.hash = '#/';
  }));
  if (!editing.dirty) timer = setTimeout(render, 15000);
}

const mediaStatus = {
  pending: '<span class="badge warn">아이 응답 대기</span>', recording: '<span class="badge warn">녹화 중</span>',
  uploaded: '<span class="badge ok">도착</span>', denied: '<span class="badge gray">아이가 거절</span>', expired: '<span class="badge gray">만료</span>',
  cancelled: '<span class="badge gray">취소함</span>',
};
// 사용 기록에서 보고 있는 날짜 (자동 새로 고침에도 유지)
let histDev = null, histDay = null, histCache = {};
function dayList(apps, isToday) {
  if (!apps) return '<p class="muted">불러오는 중…</p>';
  if (!apps.length) return `<p class="muted">${isToday ? '아직 기록이 없어요' : '이날은 기록이 없어요'}</p>`;
  const total = apps.reduce((s, a) => s + a.seconds, 0);
  return `<p class="small muted" style="margin:8px 0 0">${isToday ? '오늘' : '이날'} 합계 <b>${fmtMin(total)}</b></p>
    <ul class="apps">${apps.map((a) => `<li><span>${esc(a.label || a.app)} <span class="muted small">${esc(a.label ? a.app : '')}</span></span><b>${fmtMin(a.seconds)}</b></li>`).join('')}</ul>`;
}

let mediaTimer = null;
function renderMediaCard(id) {
  const wrap = $('#mediawrap');
  if (wrap.dataset.dev !== String(id)) {
    wrap.dataset.dev = String(id);
    wrap.innerHTML = `<div class="card">
      <div class="row between"><h2 style="margin:0">🎤 음성 · 영상</h2>
        <div class="row">
          <select id="msec" title="최대 녹화 시간"><option value="15">15초</option><option value="30" selected>30초</option><option value="60">60초 (음성만)</option></select>
          <button data-media="audio">음성 요청</button><button data-media="video">영상 요청</button></div></div>
      <p class="small muted">요청하면 아이 폰에 팝업이 떠요. 아이가 <b>승인</b>해야 녹음·녹화되고, 아이가 보내기 전에 확인·취소할 수 있어요.</p>
      <div id="medialist"><p class="muted small">불러오는 중…</p></div>
    </div>`;
    wrap.querySelectorAll('[data-media]').forEach((b) => b.addEventListener('click', run(async () => {
      const kind = b.dataset.media;
      const maxSeconds = Number($('#msec').value) || 30;   // 영상은 서버에서 최대 30초로 맞춤
      await api(`/api/devices/${id}/media`, { body: { kind, maxSeconds } });
      toast(`아이 폰에 ${kind === 'video' ? '영상' : '음성'}을 요청했어요. 아이가 승인하면 올라와요`);
      loadMedia(id, true);
    })));
  }
  loadMedia(id);
}

async function loadMedia(id, force = false) {
  clearTimeout(mediaTimer);
  let list;
  try { list = await api(`/api/devices/${id}/media`); } catch { return; }
  const box = $('#medialist');
  if (!box || $('#mediawrap')?.dataset.dev !== String(id)) return;   // 그사이 다른 화면으로 감
  // 아이 응답을 기다리는 중이면 (규칙 편집 중이라 화면 새로 고침이 멈춰도) 5초마다 확인
  if (list.some((m) => m.status === 'pending' || m.status === 'recording')) mediaTimer = setTimeout(() => loadMedia(id), 5000);
  const sig = list.map((m) => `${m.id}:${m.status}`).join(',');
  if (!force && sig === box.dataset.sig) return;
  // 부모가 재생 중이면 끊지 않도록 다음 새로 고침으로 미룬다
  if (!force && [...box.querySelectorAll('audio, video')].some((el) => !el.paused && !el.ended)) return;
  box.dataset.sig = sig;
  if (!list.length) { box.innerHTML = '<p class="muted small">아직 요청한 음성·영상이 없어요.</p>'; return; }
  box.innerHTML = list.map((m) => {
    const when = new Date(m.createdAt).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const player = m.status === 'uploaded'
      ? (m.kind === 'video'
        ? `<video controls preload="metadata" src="${esc(m.url)}" style="width:100%;max-width:320px;border-radius:10px;margin-top:6px"></video>`
        : `<audio controls preload="metadata" src="${esc(m.url)}" style="width:100%;margin-top:6px"></audio>`)
      : '';
    return `<div class="card" style="margin:8px 0">
      <div class="row between"><div><b>${m.kind === 'video' ? '🎥 영상' : '🎤 음성'}</b> <span class="muted small">${when}${m.seconds ? ` · ${m.seconds}초` : ''}</span></div>
        ${mediaStatus[m.status] || ''}</div>
      ${m.note ? `<div class="small">💬 ${esc(m.note)}</div>` : ''}
      ${player}
      ${m.status === 'uploaded' ? `<div class="row" style="margin-top:6px"><a class="btn small" href="${esc(m.url)}" download>내려받기</a><button class="bad small" data-delmedia="${m.id}">삭제</button></div>` : ''}
      ${m.status === 'pending' || m.status === 'recording' ? `<div class="row" style="margin-top:6px"><button class="small" data-cancelmedia="${m.id}">요청 취소</button>
        <span class="small muted">${m.status === 'recording' ? '아이가 승인했어요. 녹화를 끝내면 올라와요' : '아이 폰에 팝업이 떴어요 (최대 30초 걸릴 수 있어요)'}</span></div>` : ''}
    </div>`;
  }).join('');
  box.querySelectorAll('[data-cancelmedia]').forEach((b) => b.addEventListener('click', run(async () => {
    if (!confirm('이 요청을 취소할까요? 아이 폰의 팝업도 닫혀요.')) return;
    await api(`/api/media/${b.dataset.cancelmedia}/cancel`, { method: 'POST' });
    toast('취소했어요');
    loadMedia(id, true);
  })));
  box.querySelectorAll('[data-delmedia]').forEach((b) => b.addEventListener('click', run(async () => {
    if (!confirm('이 기록을 삭제할까요?')) return;
    await api(`/api/media/${b.dataset.delmedia}`, { method: 'DELETE' });
    loadMedia(id, true);
  })));
}

// ---------- 위치 (Android) ----------
// 구글 지도: 서버에 GOOGLE_MAPS_API_KEY 가 있으면 Maps JavaScript API(이동 경로), 없으면 키 없는 임베드(한 지점)
let loc = null;   // { id, date, sel, sig, map, overlays }
const gmapsUrl = (p) => `https://www.google.com/maps/search/?api=1&query=${p.lat},${p.lng}`;
const accText = (p) => (p.accuracy != null ? `오차 ±${p.accuracy >= 1000 ? (p.accuracy / 1000).toFixed(1) + 'km' : Math.round(p.accuracy) + 'm'}` : '');
const locAgo = (t) => (Date.now() - t < 90000 ? '방금' : ago(t));

let mapsLoading = null;
function loadGoogleMaps() {
  if (window.google?.maps?.Map) return Promise.resolve();
  if (mapsLoading) return mapsLoading;
  mapsLoading = new Promise((resolve, reject) => {
    window.__kidslockMaps = resolve;
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(config.mapsKey)}&loading=async&callback=__kidslockMaps&language=ko&region=KR`;
    s.async = true;
    s.onerror = () => { mapsLoading = null; reject(new Error('구글 지도를 불러오지 못했어요')); };
    document.head.appendChild(s);
  });
  return mapsLoading;
}

async function renderLocation(d) {
  const wrap = $('#locwrap');
  if (!loc || loc.id !== d.id) {
    loc = { id: d.id, date: '', sel: null, sig: '', map: null, overlays: [] };
    wrap.innerHTML = `<div class="card">
      <div class="row between"><h2 style="margin:0">📍 위치</h2>
        <div class="row"><input type="date" id="locdate"><button id="locate">지금 위치 확인</button></div></div>
      <div id="locinfo" class="small" style="margin:8px 0"></div>
      <div id="map" class="map" hidden></div>
      <div id="loclist"></div>
    </div>`;
    $('#locate').addEventListener('click', run(async () => {
      await api(`/api/devices/${d.id}/actions`, { body: { action: 'locate' } });
      toast('아이 폰에 위치를 요청했어요. 보통 1분 안에 들어와요');
      loc.sig = ''; render();
    }));
    $('#locdate').addEventListener('change', (e) => { loc.date = e.target.value; loc.sel = null; loc.sig = ''; renderLocation(d).catch(() => {}); });
    $('#locdate').addEventListener('focusin', () => clearTimeout(timer));
  }
  const r = await api(`/api/devices/${d.id}/locations${loc.date ? `?date=${loc.date}` : ''}`);
  if (!loc || loc.id !== d.id || !$('#locwrap')) return;   // 그사이 다른 화면으로 감
  if (!loc.date) $('#locdate').value = r.date;
  const today = r.date === d.today.date;
  const perm = d.status?.permissions?.location;
  const waiting = r.locateRequestedAt && (!r.last || r.last.at < r.locateRequestedAt) && Date.now() - r.locateRequestedAt < 10 * 60000;

  $('#locinfo').innerHTML = [
    r.last ? `마지막 위치: <b>${locAgo(r.last.at)}</b> (${new Date(r.last.at).toLocaleString('ko-KR', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}) ${accText(r.last)}
      · <a href="${gmapsUrl(r.last)}" target="_blank" rel="noopener">구글 지도에서 열기</a>` : '아직 받은 위치가 없어요.',
    waiting ? '<span class="badge warn">위치 요청 중…</span>' : '',
    perm === false ? '<span class="badge bad">아이 폰에서 위치 권한이 꺼져 있어요: 키즈락 앱 → 보호 기능 설정 → 위치 (항상 허용)</span>'
      : perm === undefined && !r.last ? '<span class="muted">아이 폰의 키즈락 앱을 최신 버전으로 업데이트하고 위치 권한을 켜 주세요.</span>' : '',
  ].filter(Boolean).join(' ');

  const pts = r.points;
  const shown = pts.length ? pts : (today && r.last ? [r.last] : []);
  const sig = `${r.date}|${pts.length}|${pts.at(-1)?.at}|${r.last?.at}|${loc.sel}`;
  if (sig === loc.sig) return;
  loc.sig = sig;

  $('#loclist').innerHTML = pts.length > 1 ? `<details style="margin-top:8px"><summary class="small">${today ? '오늘' : esc(r.date)} 기록 ${pts.length}개 (누르면 지도에 표시)</summary>
    <ul class="apps">${pts.slice().reverse().map((p) => `<li data-pt="${p.at}" style="cursor:pointer" class="${loc.sel === p.at ? 'sel' : ''}">
      <span>${fmtTime(p.at)} <span class="muted small">${accText(p)}</span></span>
      <a href="${gmapsUrl(p)}" target="_blank" rel="noopener" class="small">구글 지도</a></li>`).join('')}</ul></details>` : '';
  $('#loclist').querySelectorAll('[data-pt]').forEach((li) => li.addEventListener('click', (e) => {
    if (e.target.tagName === 'A') return;
    loc.sel = Number(li.dataset.pt); loc.sig = ''; renderLocation(d).catch(() => {});
  }));
  if (loc.sel && $('#loclist details')) $('#loclist details').open = true;

  const mapEl = $('#map');
  if (!shown.length) { mapEl.hidden = true; return; }
  mapEl.hidden = false;
  const focus = shown.find((p) => p.at === loc.sel) || shown.at(-1);

  if (!config.mapsKey) {
    // 키 없는 구글 지도 임베드: 목록에서 고른 지점, 아니면 마지막 위치 한 곳
    const src = `https://maps.google.com/maps?q=${focus.lat},${focus.lng}&z=16&hl=ko&output=embed`;
    const f = mapEl.querySelector('iframe');
    if (f) { if (f.getAttribute('src') !== src) f.setAttribute('src', src); }
    else mapEl.innerHTML = `<iframe src="${src}" loading="lazy" title="위치 지도"></iframe>`;
    return;
  }

  try { await loadGoogleMaps(); } catch (e) { mapEl.innerHTML = `<p class="muted center">${esc(e.message)}</p>`; return; }
  const g = window.google.maps;
  if (!loc.map) loc.map = new g.Map(mapEl, { center: focus, zoom: 16, mapTypeControl: false, streetViewControl: false });
  loc.overlays.forEach((o) => o.setMap(null));
  loc.overlays = [];
  const path = shown.map((p) => ({ lat: p.lat, lng: p.lng }));
  if (path.length > 1) {
    loc.overlays.push(new g.Polyline({ map: loc.map, path, strokeColor: '#4f6df5', strokeOpacity: 0.8, strokeWeight: 4 }));
    shown.slice(0, -1).forEach((p) => loc.overlays.push(new g.Marker({
      map: loc.map, position: { lat: p.lat, lng: p.lng }, title: fmtTime(p.at),
      icon: { path: g.SymbolPath.CIRCLE, scale: 5, fillColor: '#fff', fillOpacity: 1, strokeColor: '#4f6df5', strokeWeight: 2 },
    })));
  }
  const last = shown.at(-1);
  const lastPos = { lat: last.lat, lng: last.lng };
  loc.overlays.push(new g.Marker({ map: loc.map, position: lastPos, title: `${fmtTime(last.at)} (마지막)`, zIndex: 10 }));
  if (last.accuracy) loc.overlays.push(new g.Circle({ map: loc.map, center: lastPos, radius: last.accuracy, strokeOpacity: 0, fillColor: '#4f6df5', fillOpacity: 0.12, clickable: false }));
  if (loc.sel) {
    const fp = { lat: focus.lat, lng: focus.lng };
    loc.overlays.push(new g.Marker({ map: loc.map, position: fp, title: fmtTime(focus.at), zIndex: 20, label: { text: fmtTime(focus.at), fontSize: '11px' } }));
    loc.map.panTo(fp);
  } else if (path.length > 1) {
    const b = new g.LatLngBounds();
    path.forEach((p) => b.extend(p));
    loc.map.fitBounds(b, 40);
  } else loc.map.setCenter(lastPos);
}

function chips(list, key, labelOf) {
  if (!list.length) return '<div class="small muted">없음</div>';
  return `<div class="chips">${list.map((a) => `<span class="chip" title="${esc(a)}">${esc(labelOf(a))}<button data-key="${key}" data-delchip="${esc(a)}">×</button></span>`).join('')}</div>`;
}

function appAdder(key, knownApps, platform) {
  return `<div class="row" data-adder="${key}" style="margin-top:4px">
    <select style="max-width:240px"><option value="">기기에서 본 앱 고르기…</option>${knownApps.map((a) => `<option value="${esc(a.app)}">${esc(a.label || a.app)}</option>`).join('')}</select>
    <input placeholder="${platform === 'android' ? '또는 패키지명 (com.example.app)' : '또는 실행 파일 (game.exe)'}" style="max-width:220px">
    ${key === 'appLimits' ? '<input type="number" data-mins value="60" min="0" max="1440" style="width:70px"> 분' : ''}
    <button>추가</button></div>`;
}

// ---------- 공유 초대 수락 ----------
async function renderShare(token) {
  localStorage.removeItem('pendingShare');
  let info;
  try { info = await api(`/api/share/${token}`); }
  catch (e) {
    app.innerHTML = `<div class="card auth center"><h2>기기 공유</h2><p>${esc(e.message)}</p><button id="home">대시보드로</button></div>`;
    $('#home').addEventListener('click', () => (location.hash = '#/'));
    return;
  }
  if (info.already) { toast('이미 함께 관리하는 기기예요'); location.hash = `#/device/${info.deviceId}`; return; }
  app.innerHTML = `<div class="card auth center">
    <h2>🤝 기기 공유 초대</h2>
    <p><b>${esc(info.ownerName)}</b> 님이 <b>${info.platform === 'android' ? '📱' : '💻'} ${esc(info.deviceName)}</b> 기기를 함께 관리하자고 초대했어요.</p>
    <p class="small muted">수락하면 이 기기의 사용량을 보고, 규칙·잠금을 바꾸고, 조르기를 승인할 수 있어요.</p>
    <div class="row" style="justify-content:center"><button class="pri" id="accept">수락하기</button><button id="decline">닫기</button></div>
  </div>`;
  $('#decline').addEventListener('click', () => (location.hash = '#/'));
  $('#accept').addEventListener('click', run(async () => {
    const r = await api(`/api/share/${token}`, { method: 'POST' });
    toast('이제 함께 관리해요');
    location.hash = `#/device/${r.deviceId}`;
  }));
}

// ---------- 설정 ----------
async function renderSettings() {
  me = await api('/api/me');
  const welcome = location.hash.includes('welcome=1');
  const ssoAccount = me.sso || !config.localLogin;
  app.innerHTML = `
  <div class="card auth" style="margin-top:0">
    ${welcome ? `<div class="card" style="border-color:var(--pri);background:var(--pri-weak)">👋 환영해요! 먼저 <b>조르기 문자를 받을 휴대폰 번호</b>와 아이 기기에서 쓸 <b>부모 PIN</b> 을 정해 주세요.</div>` : ''}
    <h2>부모 정보</h2>
    <form id="mef">
      <label class="field"><span>이름</span><input name="name" value="${esc(me.name)}"></label>
      <label class="field"><span>휴대폰 번호 (조르기 문자를 받을 번호)</span><input name="phone" type="tel" value="${esc(me.phone)}"></label>
      <label class="field"><span>부모 PIN ${me.hasPin ? '(설정됨 · 바꿀 때만 입력)' : '(아직 없음)'}</span><input name="pin" inputmode="numeric" pattern="\\d{4,8}" placeholder="숫자 4~8자리"></label>
      <label class="field"><span>시간대</span><input name="tz" value="${esc(me.tz)}"></label>
      <button class="pri">저장</button>
    </form>
    <hr>
    ${ssoAccount ? `<h2>계정</h2>
    <p>Begent 계정${me.email ? ` (${esc(me.email)})` : ''} 으로 로그인했어요.</p>
    <a class="btn" href="${esc(config.ssoAccountUrl || 'https://sso.begentgroup.com/account')}" target="_blank" rel="noopener">Begent 계정 관리</a>
    <p class="small muted">이름·이메일·비밀번호 변경과 탈퇴는 Begent 계정에서 해요. Begent 계정을 탈퇴하면 키즈락의 기기·기록도 지워집니다.</p>` : `
    <h2>비밀번호 변경</h2>
    <form id="pwf">
      <label class="field"><span>현재 비밀번호</span><input name="password" type="password" required autocomplete="current-password"></label>
      <label class="field"><span>새 비밀번호</span><input name="newPassword" type="password" minlength="8" required autocomplete="new-password"></label>
      <button>변경</button>
    </form>`}
    <hr>
    <p class="small muted">${me.email ? `계정: ${esc(me.email)}<br>` : ''}서버 문자 발송: ${config.sms === 'none' ? '꺼짐 (Android 는 아이 폰의 문자로 보냄, PC 조르기는 이 웹에서만 보임)' : esc(config.sms)}</p>
  </div>`;
  $('#mef').addEventListener('submit', run(async (e) => {
    e.preventDefault();
    me = await api('/api/me', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) });
    toast('저장했어요');
    if (welcome && me.phone && me.hasPin) location.hash = '#/'; else render();
  }));
  $('#pwf')?.addEventListener('submit', run(async (e) => {
    e.preventDefault();
    await api('/api/me', { method: 'PUT', body: Object.fromEntries(new FormData(e.target)) });
    toast('비밀번호를 바꿨어요'); e.target.reset();
  }));
}

// ---------- 시작 ----------
(async () => {
  config = await fetch('/api/config').then((r) => r.json()).catch(() => ({}));
  try { me = await api('/api/me'); } catch { me = null; }
  render();
})();
