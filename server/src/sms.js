// SMS 발송: SMS_PROVIDER = solapi | twilio | console | none
//  - solapi : 국내 문자 (https://solapi.com) SOLAPI_API_KEY, SOLAPI_API_SECRET, SMS_FROM(발신번호 사전 등록 필요)
//  - twilio : 해외 문자 TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, SMS_FROM
//  - console: 서버 로그에만 출력 (개발용)
//  - none   : 서버는 보내지 않음. Android 기기가 자기 문자로 직접 보낸다 (PC 는 웹 대시보드에만 뜸)
import crypto from 'node:crypto';

const PROVIDER = (process.env.SMS_PROVIDER || 'none').toLowerCase();
const FROM = process.env.SMS_FROM || '';

export const smsEnabled = () => PROVIDER !== 'none';
export const smsProvider = () => PROVIDER;

export function normalizePhone(p) {
  return String(p || '').replace(/[^0-9+]/g, '');
}

// 성공하면 'sent', 아니면 'failed: 사유' 를 돌려준다 (예외를 던지지 않음)
export async function sendSms(to, text) {
  to = normalizePhone(to);
  if (!to) return 'failed: 부모 전화번호가 없습니다';
  try {
    switch (PROVIDER) {
      case 'console':
        console.log(`[SMS → ${to}] ${text}`);
        return 'sent';
      case 'solapi':
        return await solapi(to, text);
      case 'twilio':
        return await twilio(to, text);
      default:
        return 'none';
    }
  } catch (e) {
    console.error('SMS 발송 실패:', e);
    return `failed: ${e.message}`.slice(0, 200);
  }
}

async function solapi(to, text) {
  const key = process.env.SOLAPI_API_KEY, secret = process.env.SOLAPI_API_SECRET;
  if (!key || !secret || !FROM) return 'failed: SOLAPI 설정(SOLAPI_API_KEY/SECRET, SMS_FROM)이 없습니다';
  const date = new Date().toISOString();
  const salt = crypto.randomBytes(16).toString('hex');
  const signature = crypto.createHmac('sha256', secret).update(date + salt).digest('hex');
  const res = await fetch('https://api.solapi.com/messages/v4/send', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `HMAC-SHA256 apiKey=${key}, date=${date}, salt=${salt}, signature=${signature}`,
    },
    body: JSON.stringify({ message: { to, from: normalizePhone(FROM), text } }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return `failed: solapi ${res.status} ${(await res.text()).slice(0, 150)}`;
  return 'sent';
}

async function twilio(to, text) {
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN;
  if (!sid || !token || !FROM) return 'failed: Twilio 설정(TWILIO_ACCOUNT_SID/AUTH_TOKEN, SMS_FROM)이 없습니다';
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64'),
    },
    body: new URLSearchParams({ To: to, From: FROM, Body: text }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) return `failed: twilio ${res.status} ${(await res.text()).slice(0, 150)}`;
  return 'sent';
}
