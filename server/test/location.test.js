// 위치: 기기 보고 → 부모 조회 → '지금 위치 확인' 요청 → 권한 구분
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kidslock-loc-'));
process.env.DATA_DIR = dir;
process.env.SMS_PROVIDER = 'console';
process.env.PUBLIC_URL = 'http://127.0.0.1:39134';
const { server } = await import('../src/index.js');
const base = 'http://127.0.0.1:39134';

function client() {
  let cookie = '';
  return async (p, { method, body, token } = {}) => {
    const res = await fetch(base + p, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    return { status: res.status, data: await res.json().catch(() => null) };
  };
}

before(() => new Promise((r) => server.listen(39134, r)));
after(() => { server.close(); server.closeAllConnections?.(); });

test('위치 추적', async () => {
  const mom = client(), other = client(), dev = client();
  await mom('/api/auth/register', { body: { email: 'mom@example.com', password: 'password1', name: '엄마', phone: '010-1111-2222', pin: '1234' } });
  await other('/api/auth/register', { body: { email: 'x@example.com', password: 'password1' } });
  let r = await mom('/api/devices', { body: { platform: 'android', name: '민준 폰' } });
  const id = r.data.id;
  r = await dev('/api/device/pair', { body: { code: r.data.pairCode, platform: 'android' } });
  const token = r.data.token;

  // 처음엔 위치 없음
  r = await mom(`/api/devices/${id}`);
  assert.equal(r.data.location, null);
  r = await dev('/api/device/policy', { token });
  assert.equal(r.data.locateRequest, 0);
  const version = r.data.version;

  // 지금 위치 확인 → 기기가 정책에서 받음. 규칙 버전은 그대로
  r = await mom(`/api/devices/${id}/actions`, { body: { action: 'locate' } });
  assert.equal(r.status, 200);
  assert.ok(r.data.locateRequestedAt > 0);
  r = await dev('/api/device/policy', { token });
  assert.ok(r.data.locateRequest > 0);
  assert.equal(r.data.version, version);

  // 기기 보고: 잘못된 값은 버리고, 같은 시각은 한 번만
  const t = Date.now();
  r = await dev('/api/device/location', { token, body: { points: [
    { lat: 37.5665, lng: 126.978, accuracy: 15.4, at: t - 600000 },
    { lat: 37.5651, lng: 126.9895, accuracy: 30, at: t },
    { lat: 37.5651, lng: 126.9895, accuracy: 30, at: t },
    { lat: 95, lng: 0, at: t },
    { lat: 37, lng: 127, at: t - 40 * 86400000 },
    { lat: 'x', lng: 127, at: t },
  ] } });
  assert.equal(r.status, 200);
  assert.equal(r.data.saved, 2);

  r = await mom(`/api/devices/${id}`);
  assert.equal(r.data.location.lat, 37.5651);
  assert.equal(r.data.location.accuracy, 30);
  r = await mom(`/api/devices/${id}/locations`);
  assert.ok(r.data.points.length >= 1);   // 자정 무렵이면 10분 전 점이 어제일 수 있음
  assert.equal(r.data.last.at, t);
  r = await mom(`/api/devices/${id}/locations?date=2000-01-01`);
  assert.equal(r.data.points.length, 0);

  // 남의 기기·인증 없는 기기
  assert.equal((await other(`/api/devices/${id}/locations`)).status, 404);
  assert.equal((await dev('/api/device/location', { token: 'nope', body: { points: [] } })).status, 401);

  // PC 는 위치 요청 불가
  r = await mom('/api/devices', { body: { platform: 'windows', name: 'PC' } });
  assert.equal((await mom(`/api/devices/${r.data.id}/actions`, { body: { action: 'locate' } })).status, 400);

  // 설정: 키가 없으면 mapsKey 없음
  r = await mom('/api/config');
  assert.equal(r.data.mapsKey, null);
});
