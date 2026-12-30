// 기기 공유: 초대 링크 → 수락 → 함께 제어 → 권한 구분 → 공유 해제
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kidslock-share-'));
process.env.DATA_DIR = dir;
process.env.SMS_PROVIDER = 'console';
process.env.PUBLIC_URL = 'http://127.0.0.1:39133';
const { server } = await import('../src/index.js');
const base = 'http://127.0.0.1:39133';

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

before(() => new Promise((r) => server.listen(39133, r)));
after(() => { server.close(); server.closeAllConnections?.(); });

test('기기 공유', async () => {
  const mom = client(), dad = client(), other = client(), dev = client();
  await mom('/api/auth/register', { body: { email: 'mom@example.com', password: 'password1', name: '엄마', phone: '010-1111-2222', pin: '1234' } });
  await dad('/api/auth/register', { body: { email: 'dad@example.com', password: 'password1', name: '아빠', phone: '010-3333-4444' } });
  await other('/api/auth/register', { body: { email: 'x@example.com', password: 'password1', name: '남' } });

  let r = await mom('/api/devices', { body: { platform: 'android', name: '민준 폰' } });
  const id = r.data.id;
  r = await dev('/api/device/pair', { body: { code: r.data.pairCode, platform: 'android' } });
  const token = r.data.token;

  // 공유 전: 아빠는 못 봄
  r = await dad(`/api/devices/${id}`);
  assert.equal(r.status, 404);
  assert.equal((await dad('/api/devices')).data.length, 0);

  // 초대 링크
  r = await mom(`/api/devices/${id}/share`, { method: 'POST' });
  assert.equal(r.status, 200);
  const inv = r.data.link.split('/#/share/')[1];
  assert.ok(inv.length >= 10);

  r = await dad(`/api/share/${inv}`);
  assert.equal(r.data.deviceName, '민준 폰');
  assert.equal(r.data.ownerName, '엄마');
  assert.equal(r.data.already, false);
  r = await dad(`/api/share/${inv}`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.equal(r.data.deviceId, id);

  // 한 번 쓴 링크는 다시 못 씀
  r = await other(`/api/share/${inv}`, { method: 'POST' });
  assert.equal(r.status, 404);

  // 아빠: 목록·상세에 보이고 함께 제어
  r = await dad('/api/devices');
  assert.equal(r.data.length, 1);
  assert.equal(r.data[0].mine, false);
  assert.equal(r.data[0].ownerName, '엄마');
  r = await dad(`/api/devices/${id}/actions`, { body: { action: 'lock' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.policy.mode, 'locked');
  r = await dev('/api/device/policy', { token });
  assert.equal(r.data.policy.mode, 'locked');
  assert.equal(r.data.parent.phone, '01011112222', '기기의 부모 정보는 만든 부모');

  r = await mom(`/api/devices/${id}`);
  assert.equal(r.data.mine, true);
  assert.equal(r.data.sharedCount, 1);
  assert.deepEqual(r.data.members.map((m) => [m.name, m.owner]), [['엄마', true], ['아빠', false]]);

  // 조르기: 아빠도 보고 승인
  r = await dev('/api/device/requests', { token, body: { kind: 'extra', minutes: 20 } });
  const reqId = r.data.id;
  r = await dad('/api/requests');
  assert.equal(r.data[0].id, reqId);
  r = await dad(`/api/requests/${reqId}/decide`, { body: { approve: true, minutes: 15 } });
  assert.equal(r.data.status, 'approved');
  r = await dev('/api/device/policy', { token });
  assert.equal(r.data.grants.extraMinutes, 15);

  // 만든 부모만: 삭제·공유 초대·다른 사람 빼기
  assert.equal((await dad(`/api/devices/${id}`, { method: 'DELETE' })).status, 403);
  assert.equal((await dad(`/api/devices/${id}/share`, { method: 'POST' })).status, 403);
  const momId = (await mom('/api/me')).data.id;
  assert.equal((await dad(`/api/devices/${id}/share/${momId}`, { method: 'DELETE' })).status, 403);
  assert.equal((await other(`/api/devices/${id}`)).status, 404);

  // 아빠가 스스로 공유 그만두기
  const dadId = (await dad('/api/me')).data.id;
  r = await dad(`/api/devices/${id}/share/${dadId}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal((await dad(`/api/devices/${id}`)).status, 404);

  // 다시 초대 → 엄마가 빼기
  r = await mom(`/api/devices/${id}/share`, { method: 'POST' });
  await dad(`/api/share/${r.data.link.split('/#/share/')[1]}`, { method: 'POST' });
  assert.equal((await dad(`/api/devices/${id}`)).status, 200);
  r = await mom(`/api/devices/${id}/share/${dadId}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal((await dad('/api/devices')).data.length, 0);

  // 만든 부모가 기기를 지우면 공유도 사라짐
  r = await mom(`/api/devices/${id}/share`, { method: 'POST' });
  await dad(`/api/share/${r.data.link.split('/#/share/')[1]}`, { method: 'POST' });
  assert.equal((await mom(`/api/devices/${id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await dad('/api/devices')).data.length, 0);
});
