// SMS 링크(/r/<토큰>)로 들어온 부모가 로그인 없이 조르기를 승인·거절하는 페이지
const box = document.getElementById('box');
const token = location.pathname.split('/').pop();
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const what = (r) => r.kind === 'app' ? `“${esc(r.appLabel || r.app)}” 앱을 쓰고 싶어요` : r.kind === 'unlock' ? '잠금을 풀어 주세요' : '조금만 더 쓰게 해 주세요';
const PRESETS = [10, 15, 30, 60, 120];

async function load() {
  const res = await fetch(`/api/r/${token}`);
  const r = await res.json();
  if (!res.ok) { box.innerHTML = `<p class="center">${esc(r.error)}</p>`; return; }
  show(r);
}

function show(r, picked = r.minutes) {
  const done = r.status !== 'pending';
  box.innerHTML = `
    <div class="center" style="font-size:44px">${r.platform === 'android' ? '📱' : '💻'}</div>
    <h1 class="center" style="margin-top:0">${esc(r.deviceName)}</h1>
    <p class="center big">${what(r)}</p>
    ${r.message ? `<p class="center">💬 “${esc(r.message)}”</p>` : ''}
    <p class="center muted small">${new Date(r.createdAt).toLocaleString('ko-KR')} · 요청: ${r.minutes}분</p>
    ${done ? `<p class="center big">${r.status === 'approved' ? `✅ ${r.decidedMinutes}분 승인했어요` : r.status === 'denied' ? '🙅 거절했어요' : '⌛ 만료된 요청이에요'}</p>
      <p class="center small muted">기기에 30초 안에 반영됩니다.</p>` : `
    <h3>허락할 시간</h3>
    <div class="row" style="justify-content:center">${PRESETS.map((m) => `<button data-m="${m}" class="${m === picked ? 'pri' : ''}">${m >= 60 ? m / 60 + '시간' : m + '분'}</button>`).join('')}</div>
    <div class="row" style="justify-content:center;margin-top:8px"><input type="number" id="mins" min="1" max="600" value="${picked}" style="width:90px"> 분</div>
    <label class="field" style="margin-top:12px"><span>아이에게 한마디 (선택)</span><input id="note" maxlength="100" placeholder="숙제 먼저 끝내자!"></label>
    <div class="row" style="justify-content:center;margin-top:10px">
      <button class="ok" id="yes" style="flex:1;padding:12px">승인</button>
      <button class="bad fill" id="no" style="flex:1;padding:12px">거절</button>
    </div>`}`;
  if (done) return;
  box.querySelectorAll('[data-m]').forEach((b) => b.addEventListener('click', () => show(r, Number(b.dataset.m))));
  document.getElementById('yes').addEventListener('click', () => decide(true));
  document.getElementById('no').addEventListener('click', () => decide(false));
}

async function decide(approve) {
  const body = { approve, minutes: Number(document.getElementById('mins').value), note: document.getElementById('note').value };
  const res = await fetch(`/api/r/${token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const r = await res.json();
  if (!res.ok) { alert(r.error); return load(); }
  load();
}

load();
