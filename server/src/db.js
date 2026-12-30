// SQLite 저장소 (node:sqlite, 파일: $DATA_DIR/kidslock.db)
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DATA = process.env.DATA_DIR || path.join(import.meta.dirname, '..', 'data');
fs.mkdirSync(DATA, { recursive: true });

export const db = new DatabaseSync(process.env.DB_FILE || path.join(DATA, 'kidslock.db'));
db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');

db.exec(`
CREATE TABLE IF NOT EXISTS parents (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  pw TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  pin_salt TEXT NOT NULL DEFAULT '',
  pin_hash TEXT NOT NULL DEFAULT '',
  tz TEXT NOT NULL DEFAULT 'Asia/Seoul',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY,
  parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT NOT NULL,                 -- android | windows
  token_hash TEXT UNIQUE,
  pair_code TEXT UNIQUE,
  pair_expires INTEGER,
  policy TEXT NOT NULL,                   -- JSON (규칙)
  unlock_until INTEGER NOT NULL DEFAULT 0, -- 이 시각까지 제한 없이 사용
  version INTEGER NOT NULL DEFAULT 1,     -- 규칙·허락이 바뀔 때마다 증가
  last_seen INTEGER,
  status TEXT NOT NULL DEFAULT '{}',      -- 기기가 보낸 상태(JSON): 현재 앱, 잠김 여부, 권한 상태 등
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  id INTEGER PRIMARY KEY,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                     -- extra(오늘 추가 시간) | app(특정 앱 잠시 허용)
  date TEXT,                              -- extra: 적용 날짜(YYYY-MM-DD)
  minutes INTEGER NOT NULL DEFAULT 0,
  app TEXT,
  until INTEGER,                          -- app: 만료 시각
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  app TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  seconds INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, date, app)
);
CREATE TABLE IF NOT EXISTS apps (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  app TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (device_id, app)
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                     -- extra | unlock | app
  minutes INTEGER NOT NULL DEFAULT 30,
  app TEXT,
  app_label TEXT,
  message TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending', -- pending | approved | denied | expired
  token TEXT NOT NULL UNIQUE,             -- SMS 링크용 (로그인 없이 승인)
  sms TEXT NOT NULL DEFAULT '',           -- sent | device | failed: 사유 | none
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  decided_minutes INTEGER,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS requests_device ON requests(device_id, created_at);
CREATE INDEX IF NOT EXISTS grants_device ON grants(device_id);
`);

// Begent SSO: parents.sso_sub (SSO 의 영구 사용자 ID) — 없으면 추가
if (!db.prepare('PRAGMA table_info(parents)').all().some((c) => c.name === 'sso_sub')) {
  db.exec('ALTER TABLE parents ADD COLUMN sso_sub TEXT');
}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS parents_sso_sub ON parents(sso_sub) WHERE sso_sub IS NOT NULL');

// 기기 공유: 기기를 만든 부모(devices.parent_id)가 초대 링크로 다른 부모를 초대한다
db.exec(`
CREATE TABLE IF NOT EXISTS device_shares (
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  parent_id INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (device_id, parent_id)
);
CREATE INDEX IF NOT EXISTS device_shares_parent ON device_shares(parent_id);
CREATE TABLE IF NOT EXISTS share_invites (
  token_hash TEXT PRIMARY KEY,            -- 초대 링크 토큰의 sha256
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  created_by INTEGER NOT NULL REFERENCES parents(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
`);

// 위치: 아이 Android 기기가 10분마다(또는 부모가 '지금 위치 확인'을 누르면) 보낸다. 30일 지나면 지움
db.exec(`
CREATE TABLE IF NOT EXISTS locations (
  id INTEGER PRIMARY KEY,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,                    -- 기기가 위치를 잰 시각
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy REAL,                          -- 오차 반경(m)
  created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS locations_device_at ON locations(device_id, at);
`);
// 음성·영상 요청: 부모가 요청 → 아이 폰에 팝업 → 아이가 승인하면 녹음·녹화해서 올린다. 파일은 DATA/media/, 7일 보관
db.exec(`
CREATE TABLE IF NOT EXISTS media_requests (
  id INTEGER PRIMARY KEY,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                       -- audio | video
  max_seconds INTEGER NOT NULL DEFAULT 15,  -- 최대 녹음 길이
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | recording(승인·녹음중) | uploaded | denied | expired | cancelled(부모 취소)
  requested_by INTEGER REFERENCES parents(id) ON DELETE SET NULL,
  file TEXT,                                -- 올라온 파일 이름 (DATA/media/<file>)
  mime TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  seconds INTEGER NOT NULL DEFAULT 0,        -- 실제 녹음 길이(초)
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  uploaded_at INTEGER,
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS media_device ON media_requests(device_id, created_at);
`);

// devices.locate_req: 부모가 '지금 위치 확인'을 누른 시각 (기기가 규칙을 받을 때 함께 받아 바로 위치를 보냄)
if (!db.prepare('PRAGMA table_info(devices)').all().some((c) => c.name === 'locate_req')) {
  db.exec('ALTER TABLE devices ADD COLUMN locate_req INTEGER NOT NULL DEFAULT 0');
}

export const now = () => Date.now();

// ---------- 비밀값 ----------
export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
export function verifyPassword(pw, stored) {
  const [alg, salt, hash] = String(stored).split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const got = crypto.scryptSync(pw, salt, 32);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
export const newToken = (bytes = 32) => crypto.randomBytes(bytes).toString('base64url');
export const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

// 부모 PIN: 기기가 오프라인에서도 확인할 수 있게 sha256(salt + pin) 을 기기에 내려준다.
// (4~8자리 PIN 이라 강한 보호는 아니다: 아이가 기기 저장소를 뜯어볼 수 있는 경우는 막지 못함)
export function pinHash(pin, salt) {
  return crypto.createHash('sha256').update(salt + String(pin)).digest('hex');
}

// ---------- 날짜 (부모의 시간대 기준) ----------
export function dateIn(tz, t = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
  } catch {
    return new Date(t).toISOString().slice(0, 10);
  }
}

// ---------- 기본 규칙 ----------
export function defaultPolicy(platform) {
  return {
    mode: 'normal',               // normal(규칙대로) | whitelist(허용 앱만) | locked(잠금)
    dailyLimitMinutes: 120,       // 하루 총 사용 시간 (null = 제한 없음)
    schedule: [                   // 사용 가능한 시간대 (비어 있으면 항상 가능). days: 0=일 ~ 6=토
      { days: [0, 1, 2, 3, 4, 5, 6], start: '07:00', end: '21:30' },
    ],
    allowedApps: platform === 'android'
      ? ['com.android.calculator2', 'com.sec.android.app.popupcalculator', 'com.google.android.calculator']
      : ['calc.exe', 'calculatorapp.exe', 'notepad.exe'],   // 항상 허용(시간 제한·잠금 중에도 사용 가능, 사용 시간에 안 셈)
    blockedApps: [],              // 항상 차단
    appLimits: {},                // 앱별 하루 시간 { "com.google.android.youtube": 60 }
    blockSettings: platform === 'android', // Android: 설정 앱 차단 (보호 기능 해제 방지)
  };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const APP_RE = /^[A-Za-z0-9._\-+ ]{1,200}$/;

// 부모가 보낸 규칙을 검사·정리한다 (모르는 값은 버림)
export function cleanPolicy(input, platform) {
  const base = defaultPolicy(platform);
  const p = { ...base };
  if (!input || typeof input !== 'object') return p;
  if (['normal', 'whitelist', 'locked'].includes(input.mode)) p.mode = input.mode;
  if (input.dailyLimitMinutes === null || input.dailyLimitMinutes === '') p.dailyLimitMinutes = null;
  else if (Number.isFinite(Number(input.dailyLimitMinutes))) p.dailyLimitMinutes = clampInt(input.dailyLimitMinutes, 0, 1440);
  if (Array.isArray(input.schedule)) {
    p.schedule = input.schedule.slice(0, 20).map((s) => ({
      days: Array.isArray(s?.days) ? [...new Set(s.days.map(Number).filter((d) => d >= 0 && d <= 6))].sort() : [],
      start: TIME_RE.test(s?.start) ? s.start : '00:00',
      end: TIME_RE.test(s?.end) ? s.end : '24:00',
    })).filter((s) => s.days.length);
  }
  const apps = (a) => Array.isArray(a) ? [...new Set(a.map((x) => String(x).trim()).filter((x) => APP_RE.test(x)))].slice(0, 300) : [];
  if ('allowedApps' in input) p.allowedApps = apps(input.allowedApps);
  if ('blockedApps' in input) p.blockedApps = apps(input.blockedApps);
  if (input.appLimits && typeof input.appLimits === 'object') {
    p.appLimits = {};
    for (const [k, v] of Object.entries(input.appLimits).slice(0, 300)) {
      if (APP_RE.test(k) && Number.isFinite(Number(v))) p.appLimits[k.trim()] = clampInt(v, 0, 1440);
    }
  }
  if ('blockSettings' in input) p.blockSettings = !!input.blockSettings;
  return p;
}

export function clampInt(v, min, max) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : min;
}
