// Begent SSO 로그인 테스트 (가짜 SSO 서버로): 시작 → 콜백 → 부모 계정 생성·세션 → 재로그인 → 웹훅
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ISSUER = 'http://127.0.0.1:39301';
const BASE = 'http://127.0.0.1:39302';
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'kidslock-sso-'));
process.env.PUBLIC_URL = BASE;
process.env.SSO_ISSUER = ISSUER;
process.env.SSO_CLIENT_ID = 'kidslock';
process.env.SSO_CLIENT_SECRET = 'sso_test_secret';
process.env.SSO_WEBHOOK_SECRET = 'whsec_test';

// ---------- 가짜 SSO (JWKS + /token) ----------
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
let profile = { sub: 'sub-123', name: '엄마', email: 'mom@example.com' };
function idToken(nonce) {
  const h = b64u({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const p = b64u({ iss: ISSUER, aud: 'kidslock', exp: now + 3600, iat: now, nonce, ...profile });
  return `${h}.${p}.${crypto.sign('RSA-SHA256', Buffer.from(`${h}.${p}`), privateKey).toString('base64url')}`;
}
const issuer = http.createServer(async (req, res) => {
  if (req.url === '/jwks.json') return res.end(JSON.stringify({ keys: [jwk] }));
  if (req.url === '/token') {
    let body = ''; for await (const c of req) body += c;
    const f = new URLSearchParams(body);
    assert.equal(req.headers.authorization, 'Basic ' + Buffer.from('kidslock:sso_test_secret').toString('base64'));
    assert.ok(f.get('code_verifier'));
    // 테스트 편의: code 에 nonce 를 실어 보낸다
    return res.end(JSON.stringify({ id_token: idToken(f.get('code')), access_token: 'x', token_type: 'Bearer' }));
  }
  res.statusCode = 404; res.end('{}');
});

const { server } = await import('../src/index.js');
before(async () => {
  await new Promise((r) => issuer.listen(39301, r));
  await new Promise((r) => server.listen(39302, r));
});
after(() => { server.close(); issuer.close(); server.closeAllConnections?.(); issuer.closeAllConnections?.(); });

async function login() {
  const start = await fetch(`${BASE}/auth/sso/start?return=/`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const to = new URL(start.headers.get('location'));
  assert.equal(to.origin + to.pathname, `${ISSUER}/authorize`);
  assert.equal(to.searchParams.get('redirect_uri'), `${BASE}/auth/sso/callback`);
  assert.equal(to.searchParams.get('code_challenge_method'), 'S256');
  const tx = start.headers.get('set-cookie').split(';')[0];
  const cb = await fetch(`${BASE}/auth/sso/callback?code=${to.searchParams.get('nonce')}&state=${to.searchParams.get('state')}`,
    { redirect: 'manual', headers: { Cookie: tx } });
  return { cb, tx, state: to.searchParams.get('state') };
}
const sessionOf = (res) => res.headers.getSetCookie().find((c) => c.startsWith('ks=')).split(';')[0];

test('SSO 로그인 · 웹훅', async () => {
  const cfg = await (await fetch(`${BASE}/api/config`)).json();
  assert.equal(cfg.sso, true);
  assert.equal(cfg.localLogin, false);

  // 로컬 가입·로그인은 막힘
  let r = await fetch(`${BASE}/api/auth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"email":"a@b.cc","password":"password1"}' });
  assert.equal(r.status, 403);

  // 처음 로그인 → 부모 계정 생성, 설정 화면으로
  const { cb } = await login();
  assert.equal(cb.status, 302);
  assert.equal(cb.headers.get('location'), '/#/settings?welcome=1');
  let cookie = sessionOf(cb);
  let me = await (await fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } })).json();
  assert.equal(me.sso, true);
  assert.equal(me.email, 'mom@example.com');
  assert.equal(me.name, '엄마');

  // 전화번호·PIN 저장 후 다시 로그인하면 바로 대시보드, 같은 계정
  r = await fetch(`${BASE}/api/me`, { method: 'PUT', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: '{"phone":"01011112222","pin":"1234"}' });
  assert.equal(r.status, 200);
  const again = await login();
  assert.equal(again.cb.headers.get('location'), '/');
  me = await (await fetch(`${BASE}/api/me`, { headers: { Cookie: sessionOf(again.cb) } })).json();
  assert.equal(me.id, 1);

  // 잘못된 state 는 거부
  const bad = await fetch(`${BASE}/auth/sso/callback?code=x&state=wrong`, { redirect: 'manual', headers: { Cookie: again.tx } });
  assert.equal(bad.status, 400);

  // 로그아웃하면 SSO 로그아웃 주소를 돌려줌
  r = await (await fetch(`${BASE}/api/auth/logout`, { method: 'POST', headers: { Cookie: cookie } })).json();
  assert.match(r.redirect, /^http:\/\/127\.0\.0\.1:39301\/logout\?client_id=kidslock/);

  // 웹훅: 서명이 틀리면 401
  const hook = (body, secret = 'whsec_test') => {
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');
    return fetch(`${BASE}/auth/sso/webhook`, { method: 'POST', headers: { 'X-SSO-Signature': `t=${t},v1=${sig}` }, body });
  };
  assert.equal((await hook('{"type":"user.logout","data":{"sub":"sub-123"}}', 'wrong')).status, 401);

  // user.updated → 이름 반영
  assert.equal((await hook(JSON.stringify({ type: 'user.updated', data: { sub: 'sub-123', name: '엄마2', email: 'mom2@example.com' } }))).status, 200);
  cookie = sessionOf(again.cb);   // 이미 있는 세션으로 확인 (다시 로그인하면 SSO 프로필로 다시 맞춰짐)
  me = await (await fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } })).json();
  assert.equal(me.email, 'mom2@example.com');
  assert.equal(me.name, '엄마2');

  // user.logout → 세션 끊김
  await hook('{"type":"user.logout","data":{"sub":"sub-123"}}');
  assert.equal((await fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } })).status, 401);

  // user.deleted → 부모 계정 삭제
  cookie = sessionOf((await login()).cb);
  await hook('{"type":"user.deleted","data":{"sub":"sub-123"}}');
  assert.equal((await fetch(`${BASE}/api/me`, { headers: { Cookie: cookie } })).status, 401);
});
