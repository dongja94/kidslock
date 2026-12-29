// 키즈락 서버
//  - 부모 웹: Begent 계정(SSO, sso.begentgroup.com)으로 로그인 → 아이 기기 추가(연결 코드) → 규칙 설정, 사용량 확인, 조르기 승인/거절, 즉시 잠금·해제
//  - 아이 기기(Android·Windows): 연결 코드로 등록 → 규칙을 주기적으로 받아 기기에서 직접 제한 → 사용량 보고 → 조르기
//  - 조르기: 서버가 부모에게 SMS(승인 링크 /r/<토큰>) 발송. 서버 SMS 가 꺼져 있으면 Android 기기가 직접 문자를 보냄
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import {
  db, now, hashPassword, verifyPassword, newToken, hashToken, pinHash, dateIn,
  defaultPolicy, cleanPolicy, clampInt,
} from './db.js';
import { sendSms, smsEnabled, smsProvider, normalizePhone } from './sms.js';
import * as sso from './sso.js';

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const COOKIE_SECURE = PUBLIC_URL.startsWith('https://');
const ALLOW_SIGNUP = process.env.ALLOW_SIGNUP !== 'false';
// Begent SSO: SSO_CLIENT_ID 가 있으면 켜짐. 켜지면 이메일·비밀번호 로그인/가입은 막는다 (LOCAL_LOGIN=true 로 비상 허용)
const SSO_ON = !!process.env.SSO_CLIENT_ID;
const LOCAL_LOGIN = process.env.LOCAL_LOGIN ? process.env.LOCAL_LOGIN === 'true' : !SSO_ON;
const SSO_REDIRECT = `${PUBLIC_URL}/auth/sso/callback`;   // SSO 에 등록한 값과 같아야 한다
const SESSION_MS = 90 * 24 * 3600 * 1000;
const PAIR_MS = 30 * 60 * 1000;
const REQUEST_TTL = 24 * 3600 * 1000;
const PUBLIC = path.join(import.meta.dirname, '..', 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const PIN_RE = /^\d{4,8}$/;

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

// ---------- 질의 ----------
const q = {
  parentByEmail: db.prepare('SELECT * FROM parents WHERE email = ?'),
  parentById: db.prepare('SELECT * FROM parents WHERE id = ?'),
  insertParent: db.prepare('INSERT INTO parents (email, pw, name, phone, created_at) VALUES (?, ?, ?, ?, ?)'),
  updateParent: db.prepare('UPDATE parents SET name = ?, phone = ?, tz = ? WHERE id = ?'),
  setParentPin: db.prepare('UPDATE parents SET pin_salt = ?, pin_hash = ? WHERE id = ?'),
  setParentPw: db.prepare('UPDATE parents SET pw = ? WHERE id = ?'),
  parentBySub: db.prepare('SELECT * FROM parents WHERE sso_sub = ?'),
  insertSsoParent: db.prepare("INSERT INTO parents (email, pw, name, sso_sub, created_at) VALUES (?, '!sso', ?, ?, ?)"),
  syncSsoParent: db.prepare('UPDATE parents SET email = ?, name = CASE WHEN ? <> \'\' THEN ? ELSE name END WHERE id = ?'),
  deleteParent: db.prepare('DELETE FROM parents WHERE id = ?'),
  deleteSessionsOf: db.prepare('DELETE FROM sessions WHERE parent_id = ?'),

  session: db.prepare('SELECT p.* FROM sessions s JOIN parents p ON p.id = s.parent_id WHERE s.hash = ? AND s.expires_at > ?'),
  insertSession: db.prepare('INSERT INTO sessions (hash, parent_id, expires_at) VALUES (?, ?, ?)'),
  deleteSession: db.prepare('DELETE FROM sessions WHERE hash = ?'),
  purgeSessions: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),

  devicesOf: db.prepare('SELECT * FROM devices WHERE parent_id = ? ORDER BY id'),
  deviceOf: db.prepare('SELECT * FROM devices WHERE id = ? AND parent_id = ?'),
  deviceById: db.prepare('SELECT * FROM devices WHERE id = ?'),
  deviceByToken: db.prepare('SELECT * FROM devices WHERE token_hash = ?'),
  deviceByPair: db.prepare('SELECT * FROM devices WHERE pair_code = ? AND pair_expires > ?'),
  insertDevice: db.prepare('INSERT INTO devices (parent_id, name, platform, pair_code, pair_expires, policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  setPair: db.prepare('UPDATE devices SET pair_code = ?, pair_expires = ? WHERE id = ?'),
  finishPair: db.prepare('UPDATE devices SET token_hash = ?, pair_code = NULL, pair_expires = NULL, last_seen = ?, version = version + 1 WHERE id = ?'),
  renameDevice: db.prepare('UPDATE devices SET name = ? WHERE id = ?'),
  setPolicy: db.prepare('UPDATE devices SET policy = ?, version = version + 1 WHERE id = ?'),
  setUnlock: db.prepare('UPDATE devices SET unlock_until = ?, version = version + 1 WHERE id = ?'),
  bump: db.prepare('UPDATE devices SET version = version + 1 WHERE id = ?'),
  touchDevice: db.prepare('UPDATE devices SET last_seen = ? WHERE id = ?'),
  setStatus: db.prepare('UPDATE devices SET status = ?, last_seen = ? WHERE id = ?'),
  deleteDevice: db.prepare('DELETE FROM devices WHERE id = ?'),

  insertGrant: db.prepare('INSERT INTO grants (device_id, kind, date, minutes, app, until, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
  extraToday: db.prepare("SELECT COALESCE(SUM(minutes), 0) AS m FROM grants WHERE device_id = ? AND kind = 'extra' AND date = ?"),
  appGrants: db.prepare("SELECT app, MAX(until) AS until FROM grants WHERE device_id = ? AND kind = 'app' AND until > ? GROUP BY app"),
  clearExtraToday: db.prepare("DELETE FROM grants WHERE device_id = ? AND kind = 'extra' AND date = ?"),
  clearAppGrants: db.prepare("DELETE FROM grants WHERE device_id = ? AND kind = 'app'"),
  purgeGrants: db.prepare("DELETE FROM grants WHERE (kind = 'app' AND until < ?) OR (kind = 'extra' AND created_at < ?)"),

  upsertUsage: db.prepare(`INSERT INTO usage (device_id, date, app, label, seconds) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(device_id, date, app) DO UPDATE SET label = excluded.label, seconds = MAX(usage.seconds, excluded.seconds)`),
  usageDay: db.prepare('SELECT app, label, seconds FROM usage WHERE device_id = ? AND date = ? ORDER BY seconds DESC'),
  usageDays: db.prepare('SELECT date, SUM(seconds) AS seconds FROM usage WHERE device_id = ? AND date >= ? GROUP BY date ORDER BY date'),
  upsertApp: db.prepare(`INSERT INTO apps (device_id, app, label, last_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(device_id, app) DO UPDATE SET label = CASE WHEN excluded.label <> '' THEN excluded.label ELSE apps.label END, last_seen = excluded.last_seen`),
  appsOf: db.prepare('SELECT app, label FROM apps WHERE device_id = ? ORDER BY label COLLATE NOCASE, app'),

  insertRequest: db.prepare(`INSERT INTO requests (device_id, kind, minutes, app, app_label, message, token, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  requestById: db.prepare('SELECT * FROM requests WHERE id = ?'),
  requestByToken: db.prepare('SELECT * FROM requests WHERE token = ?'),
  setRequestSms: db.prepare('UPDATE requests SET sms = ? WHERE id = ?'),
  decideRequest: db.prepare("UPDATE requests SET status = ?, decided_at = ?, decided_minutes = ?, note = ? WHERE id = ? AND status = 'pending'"),
  expireRequests: db.prepare("UPDATE requests SET status = 'expired' WHERE status = 'pending' AND created_at < ?"),
  lastRequestOf: db.prepare('SELECT MAX(created_at) AS t FROM requests WHERE device_id = ?'),
  recentRequestsOfDevice: db.prepare('SELECT * FROM requests WHERE device_id = ? ORDER BY id DESC LIMIT ?'),
  requestsOfParent: db.prepare(`SELECT r.*, d.name AS device_name, d.platform FROM requests r JOIN devices d ON d.id = r.device_id
    WHERE d.parent_id = ? ORDER BY CASE r.status WHEN 'pending' THEN 0 ELSE 1 END, r.id DESC LIMIT 50`),
};

// ---------- HTTP 도우미 ----------
function send(res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(data);
}

async function readJson(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) fail(413, '요청이 너무 큽니다');
    chunks.push(c);
  }
  if (!size) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail(400, 'JSON 형식이 아닙니다'); }
}

function cookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

const clientIp = (req) => String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// 간단한 시도 횟수 제한 (로그인·연결 코드 무차별 대입 방지)
const attempts = new Map();
function limit(key, max, windowMs) {
  const t = now();
  const a = attempts.get(key);
  if (!a || a.reset < t) { attempts.set(key, { n: 1, reset: t + windowMs }); return; }
  if (++a.n > max) fail(429, '시도가 너무 많습니다. 잠시 후 다시 해 주세요');
}
setInterval(() => {
  const t = now();
  for (const [k, v] of attempts) if (v.reset < t) attempts.delete(k);
  q.purgeSessions.run(t);
  q.expireRequests.run(t - REQUEST_TTL);
  q.purgeGrants.run(t - 24 * 3600 * 1000, t - 3 * 24 * 3600 * 1000);
}, 10 * 60 * 1000).unref();

// ---------- 인증 ----------
function parentOf(req) {
  const tok = cookies(req).ks;
  if (!tok) return null;
  return q.session.get(hashToken(tok), now()) || null;
}
function needParent(req) {
  const p = parentOf(req);
  if (!p) fail(401, '로그인이 필요합니다');
  return p;
}
function needDevice(req) {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  const d = m && q.deviceByToken.get(hashToken(m[1]));
  if (!d) fail(401, '기기 연결이 해제되었습니다. 다시 연결해 주세요');
  return d;
}
function startSession(res, parentId) {
  const tok = newToken();
  q.insertSession.run(hashToken(tok), parentId, now() + SESSION_MS);
  res.setHeader('Set-Cookie', `ks=${tok}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_MS / 1000}${COOKIE_SECURE ? '; Secure' : ''}`);
}

// ---------- 표현 ----------
const publicParent = (p) => ({
  id: p.id, email: p.email.startsWith('sso:') ? '' : p.email, name: p.name, phone: p.phone, tz: p.tz,
  hasPin: !!p.pin_hash, sso: !!p.sso_sub,
});

function grantsOf(d, parent) {
  const t = now();
  const date = dateIn(parent.tz, t);
  return {
    date,
    extraMinutes: q.extraToday.get(d.id, date).m,
    unlockUntil: d.unlock_until > t ? d.unlock_until : 0,
    appUnlocks: q.appGrants.all(d.id, t).map((g) => ({ app: g.app, until: g.until })),
  };
}

const publicRequest = (r) => ({
  id: r.id, kind: r.kind, minutes: r.minutes, app: r.app, appLabel: r.app_label, message: r.message,
  status: r.status, sms: r.sms, createdAt: r.created_at, decidedAt: r.decided_at,
  decidedMinutes: r.decided_minutes, note: r.note,
  ...(r.device_name ? { deviceId: r.device_id, deviceName: r.device_name, platform: r.platform } : {}),
});

function deviceSummary(d, parent, detail = false) {
  const date = dateIn(parent.tz);
  const usage = q.usageDay.all(d.id, date);
  const out = {
    id: d.id, name: d.name, platform: d.platform, paired: !!d.token_hash,
    pairCode: d.token_hash ? null : (d.pair_expires > now() ? d.pair_code : null),
    pairExpires: d.token_hash ? null : d.pair_expires,
    lastSeen: d.last_seen, status: safeJson(d.status, {}),
    policy: safeJson(d.policy, defaultPolicy(d.platform)),
    grants: grantsOf(d, parent),
    today: { date, totalSeconds: usage.reduce((s, u) => s + u.seconds, 0), apps: usage.slice(0, detail ? 100 : 5) },
  };
  if (detail) {
    out.apps = q.appsOf.all(d.id);
    const since = dateIn(parent.tz, now() - 13 * 24 * 3600 * 1000);
    out.history = q.usageDays.all(d.id, since);
  }
  return out;
}

function safeJson(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

function requestText(r, deviceName) {
  const m = r.minutes;
  const what = r.kind === 'app' ? `"${r.app_label || r.app}" 앱을 ${m}분 쓰게 해 주세요`
    : r.kind === 'unlock' ? `${m}분 동안 잠금을 풀어 주세요`
      : `${m}분만 더 쓰게 해 주세요`;
  const msg = r.message ? ` "${r.message.slice(0, 60)}"` : '';
  return `[키즈락] ${deviceName}: ${what}${msg}\n승인/거절: ${PUBLIC_URL}/r/${r.token}`;
}

// 조르기 승인/거절을 적용한다
function decide(r, approve, minutes, note) {
  const d = q.deviceById.get(r.device_id);
  const parent = q.parentById.get(d.parent_id);
  if (r.status !== 'pending') fail(409, r.status === 'expired' ? '시간이 지나 만료된 요청입니다' : '이미 처리된 요청입니다');
  if (r.created_at < now() - REQUEST_TTL) {
    q.expireRequests.run(now() - REQUEST_TTL);
    fail(409, '시간이 지나 만료된 요청입니다');
  }
  const mins = clampInt(minutes ?? r.minutes, 1, 1440);
  const t = now();
  db.exec('BEGIN');
  try {
    const changed = q.decideRequest.run(approve ? 'approved' : 'denied', t, approve ? mins : null, String(note || '').slice(0, 200), r.id).changes;
    if (!changed) fail(409, '이미 처리된 요청입니다');
    if (approve) {
      if (r.kind === 'extra') q.insertGrant.run(d.id, 'extra', dateIn(parent.tz, t), mins, null, null, t);
      else if (r.kind === 'app') q.insertGrant.run(d.id, 'app', null, mins, r.app, t + mins * 60000, t);
      else q.setUnlock.run(Math.max(d.unlock_until, t + mins * 60000), d.id);
    }
    q.bump.run(d.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return publicRequest(q.requestById.get(r.id));
}

// ---------- 라우트 ----------
const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });

// 설정 정보 (로그인 전에도)
route('GET', '/api/config', () => ({
  allowSignup: ALLOW_SIGNUP && LOCAL_LOGIN, localLogin: LOCAL_LOGIN, sso: SSO_ON,
  ssoAccountUrl: SSO_ON ? sso.ssoAccountUrl : null, sms: smsProvider(), publicUrl: PUBLIC_URL,
}));

// --- 부모 계정 ---
route('POST', '/api/auth/register', async (req, res) => {
  if (!ALLOW_SIGNUP || !LOCAL_LOGIN) fail(403, 'Begent 계정으로 로그인해 주세요');
  limit(`reg:${clientIp(req)}`, 10, 3600 * 1000);
  const b = await readJson(req);
  const email = String(b.email || '').trim().toLowerCase();
  const pw = String(b.password || '');
  if (!EMAIL_RE.test(email)) fail(400, '이메일 형식이 올바르지 않습니다');
  if (pw.length < 8) fail(400, '비밀번호는 8자 이상이어야 합니다');
  if (q.parentByEmail.get(email)) fail(409, '이미 가입된 이메일입니다');
  const r = q.insertParent.run(email, hashPassword(pw), String(b.name || '').slice(0, 50), normalizePhone(b.phone).slice(0, 20), now());
  const id = Number(r.lastInsertRowid);
  if (PIN_RE.test(String(b.pin || ''))) {
    const salt = newToken(12);
    q.setParentPin.run(salt, pinHash(b.pin, salt), id);
  }
  startSession(res, id);
  return publicParent(q.parentById.get(id));
});

route('POST', '/api/auth/login', async (req, res) => {
  if (!LOCAL_LOGIN) fail(403, 'Begent 계정으로 로그인해 주세요');
  limit(`login:${clientIp(req)}`, 20, 15 * 60 * 1000);
  const b = await readJson(req);
  const p = q.parentByEmail.get(String(b.email || '').trim().toLowerCase());
  if (!p || !verifyPassword(String(b.password || ''), p.pw)) fail(401, '이메일 또는 비밀번호가 맞지 않습니다');
  startSession(res, p.id);
  return publicParent(p);
});

route('POST', '/api/auth/logout', (req, res) => {
  const tok = cookies(req).ks;
  if (tok) q.deleteSession.run(hashToken(tok));
  res.setHeader('Set-Cookie', `ks=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${COOKIE_SECURE ? '; Secure' : ''}`);
  // SSO 세션도 끊는다 (프런트가 redirect 로 이동)
  return { ok: true, redirect: SSO_ON ? sso.logoutUrl(`${PUBLIC_URL}/`) : null };
});

route('GET', '/api/me', (req) => publicParent(needParent(req)));

route('PUT', '/api/me', async (req) => {
  const p = needParent(req);
  const b = await readJson(req);
  let tz = p.tz;
  if (b.tz) {
    try { new Intl.DateTimeFormat('en', { timeZone: b.tz }); tz = b.tz; } catch { fail(400, '시간대가 올바르지 않습니다'); }
  }
  q.updateParent.run(String(b.name ?? p.name).slice(0, 50), normalizePhone(b.phone ?? p.phone).slice(0, 20), tz, p.id);
  if (b.pin !== undefined && b.pin !== '') {
    if (!PIN_RE.test(String(b.pin))) fail(400, 'PIN 은 숫자 4~8자리입니다');
    const salt = newToken(12);
    q.setParentPin.run(salt, pinHash(b.pin, salt), p.id);
  }
  if (b.newPassword) {
    if (!LOCAL_LOGIN || p.pw === '!sso') fail(400, '비밀번호는 Begent 계정 관리에서 바꿔 주세요');
    if (!verifyPassword(String(b.password || ''), p.pw)) fail(400, '현재 비밀번호가 맞지 않습니다');
    if (String(b.newPassword).length < 8) fail(400, '비밀번호는 8자 이상이어야 합니다');
    q.setParentPw.run(hashPassword(String(b.newPassword)), p.id);
  }
  for (const d of q.devicesOf.all(p.id)) q.bump.run(d.id);   // 전화번호·PIN 을 기기에 다시 내려보냄
  return publicParent(q.parentById.get(p.id));
});

// --- 기기 관리 (부모) ---
function newPairCode() {
  for (let i = 0; i < 20; i++) {
    const code = String(Math.floor(100000 + Math.random() * 900000));
    if (!q.deviceByPair.get(code, now())) return code;
  }
  fail(500, '연결 코드를 만들지 못했습니다');
}

route('GET', '/api/devices', (req) => {
  const p = needParent(req);
  return q.devicesOf.all(p.id).map((d) => deviceSummary(d, p));
});

route('POST', '/api/devices', async (req) => {
  const p = needParent(req);
  const b = await readJson(req);
  const platform = b.platform === 'windows' ? 'windows' : 'android';
  const name = String(b.name || '').trim().slice(0, 40) || (platform === 'android' ? '아이 폰' : '아이 PC');
  if (q.devicesOf.all(p.id).length >= 20) fail(400, '기기는 20대까지 등록할 수 있습니다');
  const r = q.insertDevice.run(p.id, name, platform, newPairCode(), now() + PAIR_MS, JSON.stringify(defaultPolicy(platform)), now());
  return deviceSummary(q.deviceById.get(Number(r.lastInsertRowid)), p, true);
});

function ownDevice(req, id) {
  const p = needParent(req);
  const d = q.deviceOf.get(Number(id), p.id);
  if (!d) fail(404, '기기를 찾을 수 없습니다');
  return { p, d };
}

route('GET', '/api/devices/(\\d+)', (req, res, [id]) => {
  const { p, d } = ownDevice(req, id);
  return deviceSummary(d, p, true);
});

route('PUT', '/api/devices/(\\d+)', async (req, res, [id]) => {
  const { p, d } = ownDevice(req, id);
  const b = await readJson(req);
  if (b.name !== undefined) q.renameDevice.run(String(b.name).trim().slice(0, 40) || d.name, d.id);
  if (b.policy !== undefined) q.setPolicy.run(JSON.stringify(cleanPolicy(b.policy, d.platform)), d.id);
  return deviceSummary(q.deviceById.get(d.id), p, true);
});

route('DELETE', '/api/devices/(\\d+)', (req, res, [id]) => {
  const { d } = ownDevice(req, id);
  q.deleteDevice.run(d.id);
  return { ok: true };
});

route('POST', '/api/devices/(\\d+)/pair-code', (req, res, [id]) => {
  const { p, d } = ownDevice(req, id);
  q.setPair.run(newPairCode(), now() + PAIR_MS, d.id);
  return deviceSummary(q.deviceById.get(d.id), p, true);
});

// 즉시 조치: lock | whitelist | normal | unlock(분) | addTime(분) | cancelUnlock | allowApp(앱, 분)
route('POST', '/api/devices/(\\d+)/actions', async (req, res, [id]) => {
  const { p, d } = ownDevice(req, id);
  const b = await readJson(req);
  const t = now();
  const mins = clampInt(b.minutes ?? 30, 1, 1440);
  const policy = safeJson(d.policy, defaultPolicy(d.platform));
  switch (b.action) {
    case 'lock':
    case 'whitelist':
    case 'normal':
      policy.mode = b.action === 'lock' ? 'locked' : b.action;
      q.setPolicy.run(JSON.stringify(policy), d.id);
      if (b.action !== 'normal') q.setUnlock.run(0, d.id);   // 잠그면 진행 중인 '잠금 해제'도 끝냄
      break;
    case 'unlock':
      q.setUnlock.run(t + mins * 60000, d.id);
      break;
    case 'cancelUnlock':
      q.setUnlock.run(0, d.id);
      q.clearAppGrants.run(d.id);
      break;
    case 'addTime':
      q.insertGrant.run(d.id, 'extra', dateIn(p.tz, t), mins, null, null, t);
      q.bump.run(d.id);
      break;
    case 'resetExtra':
      q.clearExtraToday.run(d.id, dateIn(p.tz, t));
      q.bump.run(d.id);
      break;
    case 'allowApp': {
      const app = String(b.app || '').trim();
      if (!app) fail(400, '앱을 고르세요');
      q.insertGrant.run(d.id, 'app', null, mins, app, t + mins * 60000, t);
      q.bump.run(d.id);
      break;
    }
    default:
      fail(400, '알 수 없는 조치입니다');
  }
  return deviceSummary(q.deviceById.get(d.id), p, true);
});

route('GET', '/api/devices/(\\d+)/usage', (req, res, [id]) => {
  const { p, d } = ownDevice(req, id);
  const url = new URL(req.url, 'http://x');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('date') || '') ? url.searchParams.get('date') : dateIn(p.tz);
  return { date, apps: q.usageDay.all(d.id, date) };
});

// --- 조르기 (부모) ---
route('GET', '/api/requests', (req) => {
  const p = needParent(req);
  q.expireRequests.run(now() - REQUEST_TTL);
  return q.requestsOfParent.all(p.id).map(publicRequest);
});

route('POST', '/api/requests/(\\d+)/decide', async (req, res, [id]) => {
  const p = needParent(req);
  const r = q.requestById.get(Number(id));
  if (!r || !q.deviceOf.get(r.device_id, p.id)) fail(404, '요청을 찾을 수 없습니다');
  const b = await readJson(req);
  return decide(r, !!b.approve, b.minutes, b.note);
});

// --- SMS 링크 (로그인 없이 토큰으로) ---
function requestByLink(token) {
  const r = q.requestByToken.get(String(token));
  if (!r) fail(404, '요청을 찾을 수 없습니다');
  return r;
}
route('GET', '/api/r/([A-Za-z0-9_-]{10,})', (req, res, [token]) => {
  const r = requestByLink(token);
  const d = q.deviceById.get(r.device_id);
  if (r.status === 'pending' && r.created_at < now() - REQUEST_TTL) r.status = 'expired';
  return { ...publicRequest(r), deviceName: d.name, platform: d.platform };
});
route('POST', '/api/r/([A-Za-z0-9_-]{10,})', async (req, res, [token]) => {
  limit(`link:${clientIp(req)}`, 60, 15 * 60 * 1000);
  const r = requestByLink(token);
  const b = await readJson(req);
  return decide(r, !!b.approve, b.minutes, b.note);
});

// --- 아이 기기 API ---
route('POST', '/api/device/pair', async (req) => {
  limit(`pair:${clientIp(req)}`, 15, 15 * 60 * 1000);
  const b = await readJson(req);
  const d = q.deviceByPair.get(String(b.code || '').trim(), now());
  if (!d) fail(400, '연결 코드가 맞지 않거나 만료되었습니다. 부모 웹사이트에서 새 코드를 받으세요');
  const platform = b.platform === 'windows' ? 'windows' : 'android';
  if (platform !== d.platform) fail(400, `이 코드는 ${d.platform === 'android' ? 'Android' : 'PC'}용입니다`);
  const token = newToken();
  q.finishPair.run(hashToken(token), now(), d.id);
  return { token, deviceId: d.id, name: d.name };
});

route('GET', '/api/device/policy', (req) => {
  const d = needDevice(req);
  const parent = q.parentById.get(d.parent_id);
  q.touchDevice.run(now(), d.id);
  q.expireRequests.run(now() - REQUEST_TTL);
  return {
    serverTime: now(),
    version: d.version,
    device: { id: d.id, name: d.name, platform: d.platform },
    policy: safeJson(d.policy, defaultPolicy(d.platform)),
    grants: grantsOf(d, parent),
    parent: { name: parent.name, phone: parent.phone, pinSalt: parent.pin_salt, pinHash: parent.pin_hash, tz: parent.tz },
    serverSms: smsEnabled(),
    requests: q.recentRequestsOfDevice.all(d.id, 5).map(publicRequest),
    // 서버에 기록된 오늘 사용량 (PC 앱이 로컬 기록을 잃어도 이어서 셀 수 있게)
    usageToday: q.usageDay.all(d.id, dateIn(parent.tz)).map((u) => ({ app: u.app, seconds: u.seconds })),
  };
});

// 사용량·상태·설치 앱 보고
route('POST', '/api/device/report', async (req) => {
  const d = needDevice(req);
  const b = await readJson(req, 2 * 1024 * 1024);
  const t = now();
  db.exec('BEGIN');
  try {
    if (/^\d{4}-\d{2}-\d{2}$/.test(b.date || '') && Array.isArray(b.usage)) {
      for (const u of b.usage.slice(0, 500)) {
        const app = String(u.app || '').slice(0, 200);
        if (!app) continue;
        q.upsertUsage.run(d.id, b.date, app, String(u.label || '').slice(0, 100), clampInt(u.seconds, 0, 86400));
      }
    }
    if (Array.isArray(b.apps)) {
      for (const a of b.apps.slice(0, 1000)) {
        const app = String(a.app || '').slice(0, 200);
        if (app) q.upsertApp.run(d.id, app, String(a.label || '').slice(0, 100), t);
      }
    }
    if (b.status && typeof b.status === 'object') q.setStatus.run(JSON.stringify(b.status).slice(0, 4000), t, d.id);
    else q.touchDevice.run(t, d.id);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { ok: true, version: q.deviceById.get(d.id).version };
});

// 조르기
route('POST', '/api/device/requests', async (req) => {
  const d = needDevice(req);
  const b = await readJson(req);
  const last = q.lastRequestOf.get(d.id).t;
  if (last && last > now() - 60 * 1000) fail(429, '조르기는 1분에 한 번만 할 수 있어요');
  const kind = ['extra', 'unlock', 'app'].includes(b.kind) ? b.kind : 'extra';
  const app = kind === 'app' ? String(b.app || '').slice(0, 200) : null;
  if (kind === 'app' && !app) fail(400, '앱을 고르세요');
  const token = newToken(18);
  const r = q.insertRequest.run(d.id, kind, clampInt(b.minutes ?? 30, 5, 600), app,
    kind === 'app' ? String(b.appLabel || app).slice(0, 100) : null, String(b.message || '').slice(0, 200), token, now());
  const row = q.requestById.get(Number(r.lastInsertRowid));
  const parent = q.parentById.get(d.parent_id);
  const text = requestText(row, d.name);
  let sms = 'none';
  if (smsEnabled()) sms = await sendSms(parent.phone, text);
  // 서버가 못 보냈으면 Android 기기가 직접 보낸다 (기기가 결과를 다시 알려 줌)
  q.setRequestSms.run(sms, row.id);
  return { ...publicRequest(q.requestById.get(row.id)), smsText: text, parentPhone: parent.phone, link: `${PUBLIC_URL}/r/${token}` };
});

route('POST', '/api/device/requests/(\\d+)/sms', async (req, res, [id]) => {
  const d = needDevice(req);
  const r = q.requestById.get(Number(id));
  if (!r || r.device_id !== d.id) fail(404, '요청을 찾을 수 없습니다');
  const b = await readJson(req);
  q.setRequestSms.run(b.ok ? 'device' : `failed: ${String(b.error || '기기 문자 실패').slice(0, 150)}`, r.id);
  return { ok: true };
});

// ---------- Begent SSO (웹 로그인) ----------
const TX_COOKIE = (v, maxAge) => `sso_tx=${v}; Path=/auth/sso; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${COOKIE_SECURE ? '; Secure' : ''}`;

function redirect(res, location, cookies = []) {
  res.writeHead(302, { Location: location, 'Cache-Control': 'no-store', ...(cookies.length ? { 'Set-Cookie': cookies } : {}) });
  res.end();
}

function ssoStart(req, res, url) {
  if (!SSO_ON) fail(404, 'SSO 가 설정되지 않았습니다');
  const { url: to, txCookie } = sso.startLogin({ redirectUri: SSO_REDIRECT, returnTo: url.searchParams.get('return') || '/' });
  redirect(res, to, [TX_COOKIE(txCookie, 600)]);
}

// SSO 사용자 → 부모 계정 (처음이면 새로 만든다. 이메일이 같다고 기존 계정에 자동 연결하지 않음)
function parentFromClaims(c) {
  const name = String(c.name || c.preferred_username || '').slice(0, 50);
  let email = String(c.email || '').trim().toLowerCase();
  const p = q.parentBySub.get(c.sub);
  if (p) {
    if (!EMAIL_RE.test(email) || (q.parentByEmail.get(email) && q.parentByEmail.get(email).id !== p.id)) email = p.email;
    q.syncSsoParent.run(email, name, name, p.id);
    return { parent: q.parentById.get(p.id), isNew: false };
  }
  if (!EMAIL_RE.test(email) || q.parentByEmail.get(email)) email = `sso:${c.sub}`;
  const r = q.insertSsoParent.run(email, name, c.sub, now());
  return { parent: q.parentById.get(Number(r.lastInsertRowid)), isNew: true };
}

async function ssoCallback(req, res, url) {
  if (!SSO_ON) fail(404, 'SSO 가 설정되지 않았습니다');
  try {
    const { claims, returnTo } = await sso.finishLogin({
      query: Object.fromEntries(url.searchParams), txCookie: cookies(req).sso_tx, redirectUri: SSO_REDIRECT,
    });
    const { parent, isNew } = parentFromClaims(claims);
    startSession(res, parent.id);
    const sessionCookie = res.getHeader('Set-Cookie');
    // 처음이면 조르기 문자를 받을 전화번호와 부모 PIN 부터 정하게 한다
    const to = isNew || !parent.phone || !parent.pin_hash ? '/#/settings?welcome=1' : returnTo;
    redirect(res, to, [sessionCookie, TX_COOKIE('', 0)]);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', 'Set-Cookie': TX_COOKIE('', 0) });
    res.end(`<!DOCTYPE html><meta charset="utf-8"><title>키즈락</title><p style="font-family:sans-serif">로그인하지 못했습니다: ${String(e.message).replace(/[<>&"]/g, '')}</p><p><a href="/auth/sso/start">다시 시도</a></p>`);
  }
}

// SSO 웹훅: 탈퇴·정보수정·로그아웃 (서명으로 인증)
async function ssoWebhook(req, res) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  let ev;
  try { ev = sso.verifyWebhook(Buffer.concat(chunks).toString('utf8'), req.headers['x-sso-signature']); } catch {
    res.writeHead(401); return res.end();
  }
  const p = ev?.data?.sub && q.parentBySub.get(ev.data.sub);
  if (p) {
    if (ev.type === 'user.deleted') {
      q.deleteParent.run(p.id);   // 세션·기기·기록이 함께 지워지고, 아이 기기는 다음 동기화 때 연결이 풀린다
      console.log(`SSO 탈퇴: 부모 ${p.id} 삭제`);
    } else if (ev.type === 'user.updated') {
      parentFromClaims({ ...ev.data, sub: ev.data.sub });
    } else if (ev.type === 'user.logout') {
      q.deleteSessionsOf.run(p.id);
    }
  }
  res.writeHead(200); res.end();
}

// ---------- 정적 파일 ----------
function serveStatic(req, res, pathname) {
  let file;
  if (pathname === '/' || pathname === '/index.html') file = 'index.html';
  else if (/^\/r\/[A-Za-z0-9_-]+$/.test(pathname)) file = 'approve.html';
  else if (/^\/[a-z0-9_-]+\.(js|css|svg|png|ico|webmanifest)$/i.test(pathname)) file = pathname.slice(1);
  else if (pathname.startsWith('/downloads/') && !pathname.includes('..')) file = pathname.slice(1);
  if (!file) return false;
  const full = path.join(PUBLIC, file);
  if (!full.startsWith(PUBLIC) || !fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
  const ext = path.extname(full).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    'X-Content-Type-Options': 'nosniff',
    ...(ext === '.html' ? { 'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'", 'Referrer-Policy': 'no-referrer' } : {}),
  });
  fs.createReadStream(full).pipe(res);
  return true;
}

// ---------- 서버 ----------
export const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    if (url.pathname.startsWith('/api/')) {
      // CSRF: 쿠키 인증 요청은 같은 출처에서만 (기기 API 는 Bearer 토큰이라 무관)
      if (req.method !== 'GET' && req.headers.origin && !req.headers.authorization) {
        const origin = req.headers.origin;
        const host = req.headers['x-forwarded-host'] || req.headers.host;
        if (origin !== PUBLIC_URL && new URL(origin).host !== host) fail(403, '허용되지 않은 출처입니다');
      }
      for (const r of routes) {
        if (r.method !== req.method) continue;
        const m = r.re.exec(url.pathname);
        if (!m) continue;
        const out = await r.handler(req, res, m.slice(1));
        return send(res, 200, out);
      }
      fail(404, '없는 API 입니다');
    }
    if (req.method === 'GET' && url.pathname === '/healthz') return send(res, 200, 'ok');
    if (req.method === 'GET' && url.pathname === '/auth/sso/start') return ssoStart(req, res, url);
    if (req.method === 'GET' && url.pathname === '/auth/sso/callback') return await ssoCallback(req, res, url);
    if (req.method === 'POST' && url.pathname === '/auth/sso/webhook') return await ssoWebhook(req, res);
    if (req.method === 'GET' && serveStatic(req, res, url.pathname)) return;
    send(res, 404, 'Not found');
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e instanceof HttpError ? e.message : '서버 오류가 났습니다' });
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  server.listen(PORT, () => console.log(`키즈락 서버: ${PUBLIC_URL} (포트 ${PORT}, SMS: ${smsProvider()}, SSO: ${SSO_ON ? 'on' : 'off'}, 로컬 로그인: ${LOCAL_LOGIN ? 'on' : 'off'})`));
}
