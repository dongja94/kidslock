// 전체 흐름 테스트: 가입 → 기기 추가 → 기기 연결 → 규칙 → 사용량 보고 → 조르기 → SMS 링크로 승인
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kidslock-'));
process.env.DATA_DIR = dir;
process.env.SMS_PROVIDER = 'console';
process.env.PUBLIC_URL = 'http://127.0.0.1:39123';
const { server } = await import('../src/index.js');
const base = 'http://127.0.0.1:39123';
let cookie = '';

async function call(p, { method, body, token } = {}) {
  const res = await fetch(base + p, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const sc = res.headers.get('set-cookie');
  if (sc) cookie = sc.split(';')[0];
  return { status: res.status, data: await res.json().catch(() => null) };
}

before(() => new Promise((r) => server.listen(39123, r)));
after(() => { server.close(); server.closeAllConnections?.(); });

test('전체 흐름', async () => {
  let r = await call('/api/auth/register', { body: { email: 'mom@example.com', password: 'password1', name: '엄마', phone: '010-1111-2222', pin: '1234' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.hasPin, true);

  r = await call('/api/devices', { body: { platform: 'android', name: '민준 폰' } });
  assert.equal(r.status, 200);
  const devId = r.data.id;
  const code = r.data.pairCode;
  assert.match(code, /^\d{6}$/);

  r = await call('/api/device/pair', { body: { code, platform: 'windows' } });
  assert.equal(r.status, 400, '플랫폼이 다르면 거절');
  r = await call('/api/device/pair', { body: { code, platform: 'android' } });
  assert.equal(r.status, 200);
  const token = r.data.token;

  r = await call('/api/device/policy', { token });
  assert.equal(r.status, 200);
  assert.equal(r.data.policy.mode, 'normal');
  assert.equal(r.data.parent.phone, '01011112222');
  assert.ok(r.data.parent.pinHash);

  r = await call(`/api/devices/${devId}`, { method: 'PUT', body: { policy: { mode: 'whitelist', dailyLimitMinutes: 60, allowedApps: ['com.kakao.talk'], appLimits: { 'com.google.android.youtube': 30 }, schedule: [] } } });
  assert.equal(r.data.policy.mode, 'whitelist');
  assert.deepEqual(r.data.policy.appLimits, { 'com.google.android.youtube': 30 });

  r = await call('/api/device/report', { token, body: { date: '2026-12-30', usage: [{ app: 'com.google.android.youtube', label: 'YouTube', seconds: 1200 }], apps: [{ app: 'com.kakao.talk', label: '카카오톡' }], status: { currentApp: 'com.google.android.youtube' } } });
  assert.equal(r.status, 200);

  // 지난 날 기록: 자정 직전 몫 채우기, MAX 로 합침, 너무 오래된 날·미래는 무시
  r = await call('/api/device/report', { token, body: { date: '2026-12-30', usage: [], past: [
    { date: '2026-12-29', usage: [{ app: 'com.kakao.talk', label: '카카오톡', seconds: 600 }] },
    { date: '2026-12-01', usage: [{ app: 'com.kakao.talk', seconds: 600 }] },
    { date: '2026-12-31', usage: [{ app: 'com.kakao.talk', seconds: 600 }] },
  ] } });
  assert.equal(r.status, 200);
  r = await call('/api/device/report', { token, body: { date: '2026-12-30', usage: [], past: [{ date: '2026-12-29', usage: [{ app: 'com.kakao.talk', seconds: 300 }] }] } });
  r = await call(`/api/devices/${devId}/usage?date=2026-12-29`);
  assert.deepEqual(r.data.apps.map((a) => [a.app, a.seconds]), [['com.kakao.talk', 600]]);
  r = await call(`/api/devices/${devId}/usage?date=2026-12-01`);
  assert.equal(r.data.apps.length, 0);
  r = await call(`/api/devices/${devId}/usage?date=2026-12-31`);
  assert.equal(r.data.apps.length, 0);
  r = await call(`/api/devices/${devId}/usage?date=2026-12-30`);
  assert.equal(r.data.apps[0].seconds, 1200);

  r = await call('/api/device/requests', { token, body: { kind: 'extra', minutes: 30, message: '숙제 다 했어요' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.sms, 'sent');
  const link = r.data.link;
  const reqToken = link.split('/').pop();

  r = await call('/api/device/requests', { token, body: { kind: 'extra', minutes: 30 } });
  assert.equal(r.status, 429, '1분 안에 다시 조르기 불가');

  const saved = cookie; cookie = '';
  r = await call(`/api/r/${reqToken}`);
  assert.equal(r.data.status, 'pending');
  r = await call(`/api/r/${reqToken}`, { body: { approve: true, minutes: 45 } });
  assert.equal(r.data.status, 'approved');
  r = await call(`/api/r/${reqToken}`, { body: { approve: true } });
  assert.equal(r.status, 409, '두 번 승인 불가');
  cookie = saved;

  r = await call('/api/device/policy', { token });
  assert.equal(r.data.grants.extraMinutes, 45);
  assert.equal(r.data.requests[0].status, 'approved');

  r = await call(`/api/devices/${devId}/actions`, { body: { action: 'unlock', minutes: 10 } });
  assert.ok(r.data.grants.unlockUntil > Date.now());
  r = await call(`/api/devices/${devId}/actions`, { body: { action: 'lock' } });
  assert.equal(r.data.policy.mode, 'locked');
  assert.equal(r.data.grants.unlockUntil, 0);

  r = await call('/api/requests');
  assert.equal(r.data.length, 1);

  // 다른 부모는 남의 기기를 못 봄
  cookie = '';
  await call('/api/auth/register', { body: { email: 'dad@example.com', password: 'password2', phone: '01033334444' } });
  r = await call(`/api/devices/${devId}`);
  assert.equal(r.status, 404);
});
