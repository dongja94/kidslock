// 음성·영상 요청: 부모 요청 → 아이 승인/거절 → 업로드 → 부모 재생 → 권한·만료
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kidslock-media-'));
process.env.DATA_DIR = dir;
process.env.SMS_PROVIDER = 'console';
process.env.PUBLIC_URL = 'http://127.0.0.1:39135';
const { server } = await import('../src/index.js');
const base = 'http://127.0.0.1:39135';

function client() {
  let cookie = '';
  return async (p, { method, body, token, raw, type, headers } = {}) => {
    const h = { ...(cookie ? { Cookie: cookie } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers };
    if (raw) h['Content-Type'] = type;
    else if (body) h['Content-Type'] = 'application/json';
    const res = await fetch(base + p, { method: method || (body || raw ? 'POST' : 'GET'), headers: h, body: raw || (body ? JSON.stringify(body) : undefined) });
    const sc = res.headers.get('set-cookie');
    if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, data: ct.includes('json') ? await res.json().catch(() => null) : null, res };
  };
}

before(() => new Promise((r) => server.listen(39135, r)));
after(() => { server.close(); server.closeAllConnections?.(); });

test('음성·영상 요청', async () => {
  const mom = client(), other = client(), dev = client();
  await mom('/api/auth/register', { body: { email: 'mom@example.com', password: 'password1', name: '엄마', phone: '010-1111-2222', pin: '1234' } });
  await other('/api/auth/register', { body: { email: 'x@example.com', password: 'password1' } });
  let r = await mom('/api/devices', { body: { platform: 'android', name: '민준 폰' } });
  const id = r.data.id;
  r = await dev('/api/device/pair', { body: { code: r.data.pairCode, platform: 'android' } });
  const token = r.data.token;

  // 부모가 영상 요청 → 아이 폰 정책에 뜸
  r = await mom(`/api/devices/${id}/media`, { body: { kind: 'video', maxSeconds: 10 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.kind, 'video');
  assert.equal(r.data.status, 'pending');
  const mid = r.data.id;
  r = await dev('/api/device/policy', { token });
  assert.equal(r.data.mediaRequests.length, 1);
  assert.equal(r.data.mediaRequests[0].id, mid);
  assert.equal(r.data.mediaRequests[0].max_seconds, 10);

  // 남은 못 봄
  assert.equal((await other(`/api/devices/${id}/media`)).status, 404);

  // 아이 승인 → recording
  r = await dev(`/api/device/media/${mid}/decide`, { token, body: { approve: true } });
  assert.equal(r.status, 200);
  r = await mom(`/api/devices/${id}/media`);
  assert.equal(r.data[0].status, 'recording');

  // 잘못된 타입 거부
  r = await dev(`/api/device/media/${mid}/upload`, { token, raw: Buffer.from('x'), type: 'audio/mp4' });
  assert.equal(r.status, 400);

  // 업로드
  const bytes = Buffer.from('FAKE-MP4-DATA'.repeat(100));
  r = await dev(`/api/device/media/${mid}/upload?seconds=9`, { token, raw: bytes, type: 'video/mp4' });
  assert.equal(r.status, 200);
  r = await mom(`/api/devices/${id}/media`);
  assert.equal(r.data[0].status, 'uploaded');
  assert.equal(r.data[0].seconds, 9);
  assert.ok(r.data[0].url.endsWith(`/api/media/${mid}/file`));

  // 재생: 전체 + range
  r = await mom(`/api/media/${mid}/file`);
  assert.equal(r.status, 200);
  assert.equal(r.res.headers.get('content-type'), 'video/mp4');
  assert.equal(Number(r.res.headers.get('content-length')), bytes.length);
  r = await mom(`/api/media/${mid}/file`, { headers: { Range: 'bytes=0-9' } });
  assert.equal(r.status, 206);
  assert.equal(r.res.headers.get('content-range'), `bytes 0-9/${bytes.length}`);

  // 남은 재생 못 함
  assert.equal((await other(`/api/media/${mid}/file`)).status, 404);

  // 두 번째 요청하면 이전 pending 은 접힘
  await mom(`/api/devices/${id}/media`, { body: { kind: 'audio' } });
  r = await mom(`/api/devices/${id}/media`, { body: { kind: 'audio' } });
  const mid2 = r.data.id;
  r = await dev('/api/device/policy', { token });
  assert.equal(r.data.mediaRequests.length, 1);
  assert.equal(r.data.mediaRequests[0].id, mid2);

  // 거절
  r = await dev(`/api/device/media/${mid2}/decide`, { token, body: { approve: false, note: '지금 곤란해요' } });
  assert.equal(r.status, 200);
  r = await mom(`/api/devices/${id}/media`);
  assert.equal(r.data.find((x) => x.id === mid2).status, 'denied');

  // 삭제
  r = await mom(`/api/media/${mid}`, { method: 'DELETE' });
  assert.equal(r.status, 200);
  assert.equal((await mom(`/api/media/${mid}/file`)).status, 404);

  // 승인한 뒤 '보내지 않기' → 거절로 기록
  let mid3 = (await mom(`/api/devices/${id}/media`, { body: { kind: 'audio' } })).data.id;
  await dev(`/api/device/media/${mid3}/decide`, { token, body: { approve: true } });
  r = await dev(`/api/device/media/${mid3}/decide`, { token, body: { approve: false, note: '창을 닫음' } });
  assert.equal(r.status, 200);
  r = await mom(`/api/devices/${id}/media`);
  assert.equal(r.data.find((x) => x.id === mid3).status, 'denied');

  // 아이가 녹화 중이면 새 요청을 막고, 아이의 업로드는 그대로 받는다
  const mid4 = (await mom(`/api/devices/${id}/media`, { body: { kind: 'video' } })).data.id;
  await dev(`/api/device/media/${mid4}/decide`, { token, body: { approve: true } });
  r = await mom(`/api/devices/${id}/media`, { body: { kind: 'audio' } });
  assert.equal(r.status, 409);
  r = await dev(`/api/device/media/${mid4}/decide`, { token, body: { approve: true } });   // 화면이 다시 열려 또 승인해도 괜찮음
  assert.equal(r.status, 200);
  r = await dev(`/api/device/media/${mid4}/upload?seconds=3`, { token, raw: Buffer.from('0123456789'), type: 'video/mp4' });
  assert.equal(r.status, 200);
  r = await mom(`/api/devices/${id}/media`);
  const up = r.data.find((x) => x.id === mid4);
  assert.equal(up.status, 'uploaded');
  assert.equal(up.url, `/api/media/${mid4}/file`);   // 같은 출처 상대 주소
  // Range: 마지막 3바이트, 범위를 넘는 끝은 파일 끝으로
  r = await mom(up.url, { headers: { Range: 'bytes=-3' } });
  assert.equal(r.status, 206);
  assert.equal(r.res.headers.get('content-range'), 'bytes 7-9/10');
  assert.equal(await r.res.text(), '789');
  r = await mom(up.url, { headers: { Range: 'bytes=5-999' } });
  assert.equal(r.res.headers.get('content-range'), 'bytes 5-9/10');
  assert.match(r.res.headers.get('content-disposition'), /filename="kidslock-video-\d+\.mp4"/);
  // 녹화가 끝났으니 다시 요청 가능
  assert.equal((await mom(`/api/devices/${id}/media`, { body: { kind: 'audio' } })).status, 200);

  // 부모가 진행 중인 요청을 취소 → 아이 폰 목록에서 빠지고, 업로드는 거부, 새 요청 가능
  const mid5 = (await mom(`/api/devices/${id}/media`, { body: { kind: 'video' } })).data.id;
  await dev(`/api/device/media/${mid5}/decide`, { token, body: { approve: true } });
  assert.equal((await mom(`/api/devices/${id}/media`, { body: { kind: 'audio' } })).status, 409);
  r = await mom(`/api/media/${mid5}/cancel`, { method: 'POST' });
  assert.equal(r.status, 200);
  assert.equal(r.data.status, 'cancelled');
  assert.equal((await mom(`/api/media/${mid5}/cancel`, { method: 'POST' })).status, 409);
  r = await dev('/api/device/policy', { token });
  assert.ok(!r.data.mediaRequests.some((x) => x.id === mid5));
  r = await dev(`/api/device/media/${mid5}/upload?seconds=3`, { token, raw: Buffer.from('0123'), type: 'video/mp4' });
  assert.equal(r.status, 409);
  assert.equal((await other(`/api/media/${mid5}/cancel`, { method: 'POST' })).status, 404);

  // PC 는 요청 불가
  r = await mom('/api/devices', { body: { platform: 'windows', name: 'PC' } });
  assert.equal((await mom(`/api/devices/${r.data.id}/media`, { body: { kind: 'audio' } })).status, 400);

});
