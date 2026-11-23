/**
 * SMS through BulkSMSBD (bulksmsbd.net): per-workspace connection, balance check, sending and the opt-out line.
 *
 *  - every workspace connects its OWN BulkSMSBD account (API key + approved sender ID); the key is stored encrypted
 *    (AES-256-GCM, secrets.ts), is write-only from the browser and is only ever used for that workspace's messages;
 *  - every campaign SMS ends with the workspace's opt-out line (BulkSMSBD does not pass replies back, so a STOP
 *    reply cannot be detected: the line must say how to stop, e.g. a number to call);
 *  - BulkSMSBD has no delivery-report callback, so a message ends at "sent" (= accepted by BulkSMSBD);
 *  - errors about the account or sender ID (balance used up, IP not whitelisted…) pause the campaign instead of
 *    failing every remaining recipient the same way.
 * Without a connection (and outside production) the workspace runs in TEST mode: nothing is sent.
 */
import { one, q } from './db.js';
import { HttpError, body, need, on, str } from './http.js';
import { decrypt, encrypt } from './secrets.js';
import { normalizeWaPhone } from './whatsapp.js';

const API = 'https://bulksmsbd.net/api';
const TIMEOUT_MS = 15_000;
/** Longest campaign message (before the opt-out line); ~15 Bangla or ~6 English SMS parts. */
export const SMS_MAX_BODY = 1000;
export const SMS_MAX_OPT_OUT = 160;

/** BulkSMSBD response codes (bulksmsbd.com/bulksms-api-bangladesh.php). 202 = submitted. */
const CODES: Record<number, string> = {
  1002: 'sender ID is not correct or is disabled',
  1003: 'a required field is missing',
  1005: 'internal error at BulkSMSBD',
  1006: 'balance validity has expired',
  1007: 'balance is insufficient: top up your BulkSMSBD account',
  1011: 'user ID not found: check the API key',
  1012: 'masking SMS must be sent in Bengali',
  1013: 'sender ID has no gateway for this API key',
  1014: 'sender type not found for this sender ID',
  1015: 'sender ID has no valid gateway for this API key',
  1016: 'no active price for this sender ID',
  1017: 'no price for this sender ID',
  1018: 'the BulkSMSBD account is disabled',
  1019: 'the price for this sender type is disabled on the account',
  1020: 'the parent of this account was not found',
  1021: 'the parent account has no active price for this sender type',
  1031: 'the BulkSMSBD account is not verified: contact BulkSMSBD',
  1032: 'this server\'s IP address is not whitelisted: add it in the BulkSMSBD panel',
};
/** Codes about the account, key or sender ID rather than one number: the next message would fail the same way. */
const ACCOUNT_CODES = new Set([1002, 1006, 1007, 1011, 1012, 1013, 1014, 1015, 1016, 1017, 1018, 1019, 1020, 1021, 1031, 1032]);

export class SmsError extends Error {
  constructor(msg: string, public code: number | null, public account: boolean) { super(msg); }
}

export type SmsMode = 'live' | 'test' | 'disabled';
export async function smsConfig(ws: string) {
  const s = await one<{ sms_api_key_enc: string | null; sms_sender_id: string | null; sms_opt_out: string | null }>(
    `SELECT sms_api_key_enc, sms_sender_id, sms_opt_out FROM workspace_settings WHERE workspace_id = $1`, [ws]);
  const live = !!(s?.sms_api_key_enc && s.sms_sender_id);
  return {
    mode: (live ? 'live' : process.env.NODE_ENV === 'production' ? 'disabled' : 'test') as SmsMode,
    senderId: s?.sms_sender_id ?? null, optOut: s?.sms_opt_out ?? null, hasKey: !!s?.sms_api_key_enc,
    apiKey: async () => decrypt(s?.sms_api_key_enc),
  };
}

// ------------------------------------------------------------------ message length
// GSM 03.38 basic set; the extension characters count twice. Anything else (Bangla, emoji) makes the whole SMS Unicode.
const GSM_BASIC = new Set('@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà');
const GSM_EXT = new Set('^{}\\[~]|€');
/** How many SMS parts a text is billed as: 160/153 characters (plain), 70/67 (Unicode, e.g. Bangla). */
export function smsParts(text: string): { unicode: boolean; length: number; parts: number } {
  const chars = [...text];
  const unicode = chars.some((c) => !GSM_BASIC.has(c) && !GSM_EXT.has(c));
  const length = unicode ? chars.reduce((n, c) => n + (c.codePointAt(0)! > 0xffff ? 2 : 1), 0) : chars.reduce((n, c) => n + (GSM_EXT.has(c) ? 2 : 1), 0);
  const [single, multi] = unicode ? [70, 67] : [160, 153];
  return { unicode, length, parts: length === 0 ? 0 : length <= single ? 1 : Math.ceil(length / multi) };
}

/** The SMS a recipient gets: the rendered message, then the workspace's opt-out line. */
export const smsText = (rendered: string, optOut: string | null) => [rendered.trim(), (optOut ?? '').trim()].filter(Boolean).join('\n');

// ------------------------------------------------------------------ BulkSMSBD calls
async function call(path: string, params: Record<string, string>, method: 'GET' | 'POST'): Promise<Record<string, unknown>> {
  const form = new URLSearchParams(params);
  let res: Response;
  try {
    res = method === 'GET'
      ? await fetch(`${API}/${path}?${form}`, { signal: AbortSignal.timeout(TIMEOUT_MS) })
      : await fetch(`${API}/${path}`, { method: 'POST', body: form, headers: { 'content-type': 'application/x-www-form-urlencoded' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    // never include the request URL or body in errors: they carry the API key
    throw new SmsError(`BulkSMSBD did not answer (${(e as Error).name === 'TimeoutError' ? 'timed out' : 'network error'}).`, null, false);
  }
  const text = await res.text();
  let data: Record<string, unknown>;
  try { data = JSON.parse(text) as Record<string, unknown>; } catch { throw new SmsError(`BulkSMSBD sent an unexpected reply (HTTP ${res.status}).`, null, false); }
  const code = Number(data.response_code);
  if (Number.isFinite(code) && code !== 202) {
    const why = CODES[code] ?? (typeof data.error_message === 'string' && data.error_message ? data.error_message : 'unknown error');
    throw new SmsError(`BulkSMSBD ${code}: ${why}.`, code, ACCOUNT_CODES.has(code));
  }
  if (!res.ok) throw new SmsError(`BulkSMSBD answered HTTP ${res.status}.`, null, false);
  return data;
}

/** Account balance in BDT for an API key (also proves the key works). */
export async function bulkSmsBalance(apiKey: string): Promise<number> {
  const data = await call('getBalanceApi', { api_key: apiKey }, 'GET');
  const balance = Number(data.balance);
  if (data.balance === undefined || data.balance === null || !Number.isFinite(balance)) throw new SmsError('BulkSMSBD did not return a balance: check the API key.', null, true);
  return balance;
}

/** Sends one SMS from the workspace's own BulkSMSBD account. `to` must already be 8801XXXXXXXXX. */
export async function sendSms(ws: string, to: string, text: string): Promise<{ mode: 'live' | 'test'; id: string | null }> {
  const cfg = await smsConfig(ws);
  if (cfg.mode === 'test') return { mode: 'test', id: null };
  if (cfg.mode === 'disabled') throw new SmsError('SMS is not connected: add your BulkSMSBD API key and sender ID in Settings → Sending.', null, true);
  const apiKey = await cfg.apiKey();
  if (!apiKey) throw new SmsError('The saved BulkSMSBD API key cannot be read: enter it again in Settings → Sending.', null, true);
  const data = await call('smsapi', { api_key: apiKey, type: 'text', number: to, senderid: cfg.senderId!, message: text }, 'POST');
  return { mode: 'live', id: data.message_id !== undefined && data.message_id !== null ? String(data.message_id).slice(0, 100) : null };
}

// ------------------------------------------------------------------ routes: settings
const SENDER_ID = /^[A-Za-z0-9 ._-]{1,20}$/;

on('PUT', '/api/settings/sms', async ({ req, ctx }) => {
  need(ctx, 'admin');
  const b = await body(req);
  const key = str(b.api_key, 200), senderId = str(b.sender_id, 20), optOut = str(b.opt_out, SMS_MAX_OPT_OUT);
  if (!SENDER_ID.test(senderId)) throw new HttpError(400, 'Enter the sender ID approved in your BulkSMSBD panel (letters, digits, spaces, up to 20 characters).');
  if (!optOut) throw new HttpError(400, 'Write an opt-out line, e.g. "SMS bondho korte call: 01XXXXXXXXX". It is added to every campaign SMS.');
  if (key && !/^[A-Za-z0-9_-]{8,200}$/.test(key)) throw new HttpError(400, 'That does not look like a BulkSMSBD API key. Copy it again from the BulkSMSBD panel.');
  const cfg = await smsConfig(ctx.workspaceId);
  // no key yet: the sender ID and opt-out line are still saved, the workspace just stays unconnected (test mode / disabled)
  const check = key || (await cfg.apiKey());
  let balance: number | null = null;
  if (check) {
    try { balance = await bulkSmsBalance(check); }
    catch (e) { throw new HttpError(400, `BulkSMSBD rejected these details: ${(e as Error).message}`); }
  }
  await q(`INSERT INTO workspace_settings (workspace_id, sms_api_key_enc, sms_sender_id, sms_opt_out) VALUES ($1, $2, $3, $4)
    ON CONFLICT (workspace_id) DO UPDATE SET sms_api_key_enc = COALESCE($2, workspace_settings.sms_api_key_enc), sms_sender_id = $3, sms_opt_out = $4, updated_at = now()`,
    [ctx.workspaceId, key ? await encrypt(key) : null, senderId, optOut]);
  return { ok: true, balance };
});

on('DELETE', '/api/settings/sms', async ({ ctx }) => {
  need(ctx, 'admin');
  await q(`UPDATE workspace_settings SET sms_api_key_enc = NULL, sms_sender_id = NULL, updated_at = now() WHERE workspace_id = $1`, [ctx.workspaceId]);
  return { ok: true };
});

on('GET', '/api/settings/sms/balance', async ({ ctx }) => {
  need(ctx);
  const cfg = await smsConfig(ctx.workspaceId);
  if (cfg.mode !== 'live') return { mode: cfg.mode, balance: null };
  const key = await cfg.apiKey();
  if (!key) throw new HttpError(400, 'The saved BulkSMSBD API key cannot be read: enter it again.');
  try { return { mode: cfg.mode, balance: await bulkSmsBalance(key) }; }
  catch (e) { throw new HttpError(502, (e as Error).message); }
});

/** Sends one short message to a number the admin types, to prove the key AND the sender ID work. */
on('POST', '/api/settings/sms/test', async ({ req, ctx }) => {
  need(ctx, 'admin');
  const to = normalizeWaPhone(str((await body(req)).phone, 30));
  if (!to) throw new HttpError(400, 'Enter a Bangladeshi mobile number, e.g. 01712345678.');
  const cfg = await smsConfig(ctx.workspaceId);
  try {
    const r = await sendSms(ctx.workspaceId, to, smsText('Test SMS from BizMap: your BulkSMSBD connection works.', cfg.optOut));
    return { ok: true, to, mode: r.mode };
  } catch (e) { throw new HttpError(e instanceof SmsError ? 400 : 502, (e as Error).message); }
});
