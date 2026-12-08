import http from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import Redis from 'ioredis';
import { createCore, redact } from './core.js';
import { catalog, localizeRole, localizeStatus, resolveLocale } from './locales.js';

const required = (env, name) => { const value = env[name]; if (!value) throw new Error(`Missing ${name}`); return value; };

export const TELEGRAM_LONG_POLL_TIMEOUT_SECONDS = 25;
const TELEGRAM_HTTP_CUSHION_MS = 10_000;
const TELEGRAM_QUICK_TIMEOUT_MS = 15_000;
const DEFAULT_UNLINK_CONFIRM_TTL_SECONDS = 60;

// Only HTTP 401/403 are terminal authentication failures in the Sub2API contract.
// Non-zero envelopes, 5xx, timeouts, network failures, and malformed bodies are transient.
class UpstreamError extends Error {
  constructor(path, responseStatus, envelopeCode, upstreamReason) {
    super(`Sub2API ${path} rejected`);
    this.name = 'UpstreamError';
    this.path = path;
    this.responseStatus = responseStatus;
    this.envelopeCode = envelopeCode;
    this.upstreamReason = upstreamReason;
  }
}

class UpstreamTransientError extends Error {}

const LOGIN_CAPTCHA_REASONS = new Set([
  'TURNSTILE_VERIFICATION_FAILED',
  'TENCENT_CAPTCHA_VERIFICATION_FAILED',
  'ALIYUN_CAPTCHA_VERIFICATION_FAILED',
]);

const isAuthRejection = error => error instanceof UpstreamError && (error.responseStatus === 401 || error.responseStatus === 403);

// Telegram long polling holds the HTTP request for the same 25 seconds advertised in getUpdates;
// the HTTP deadline only needs a bounded cushion on top of that shared value.
export function telegramTimeoutMs(method) {
  return method === 'getUpdates'
    ? TELEGRAM_LONG_POLL_TIMEOUT_SECONDS * 1000 + TELEGRAM_HTTP_CUSHION_MS
    : TELEGRAM_QUICK_TIMEOUT_MS;
}

// Telegram sends chat/user IDs as JSON numbers, and JSON.parse rounds integers
// beyond 2^53 before application code can see them, so String(chat.id) would
// already be wrong for IDs such as 9007199254740993. Quote the exact integer
// text of chat/from "id" fields before parsing, keeping every validator's
// canonical decimal-string contract lossless end to end. This focuses only on
// those objects: it tracks string escapes and object depth (direct "id" keys
// only, last duplicate wins as in JSON.parse) instead of acting as a general
// JSON parser; all other values keep normal JSON.parse semantics, including
// their rounding, since nothing else depends on their exact integer text.
export function parseTelegramJson(text) {
  JSON.parse(text); // validate first: a malformed body must fail exactly as before.
  const isSpace = ch => ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
  const skipString = start => {
    let i = start + 1;
    while (i < text.length) {
      if (text[i] === '\\') i += 2;
      else if (text[i] === '"') return i + 1;
      else i += 1;
    }
    return text.length;
  };
  const readKey = (start, end) => {
    try { return JSON.parse(text.slice(start, end)); } catch { return null; }
  };
  const findObjectEnd = start => {
    let depth = 0;
    let i = start;
    while (i < text.length) {
      if (text[i] === '"') { i = skipString(i); continue; }
      if (text[i] === '{' || text[i] === '[') depth += 1;
      else if (text[i] === '}' || text[i] === ']') {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
      i += 1;
    }
    return text.length;
  };
  // Span of the last direct integer "id" value in the object at [start, end), if any.
  const idSpanInObject = (start, end) => {
    let span = null;
    let i = start + 1;
    while (i < end) {
      if (text[i] !== '"') { i += 1; continue; }
      const keyEnd = skipString(i);
      const key = readKey(i, keyEnd);
      let j = keyEnd;
      while (j < end && isSpace(text[j])) j += 1;
      if (text[j] !== ':') { i = keyEnd; continue; }
      j += 1;
      while (j < end && isSpace(text[j])) j += 1;
      if (key === 'id' && (text[j] === '-' || (text[j] >= '0' && text[j] <= '9'))) {
        let k = text[j] === '-' ? j + 1 : j;
        const digitsStart = k;
        while (k < end && text[k] >= '0' && text[k] <= '9') k += 1;
        if (k > digitsStart && text[k] !== '.' && text[k] !== 'e' && text[k] !== 'E') span = [j, k];
        i = k;
      } else if (text[j] === '{' || text[j] === '[') i = findObjectEnd(j);
      else if (text[j] === '"') i = skipString(j);
      else i = j;
    }
    return span;
  };
  const output = [];
  let copiedUpTo = 0;
  let cursor = 0;
  while (cursor < text.length) {
    if (text[cursor] !== '"') { cursor += 1; continue; }
    const keyEnd = skipString(cursor);
    const key = readKey(cursor, keyEnd);
    let j = keyEnd;
    while (j < text.length && isSpace(text[j])) j += 1;
    if (text[j] !== ':') { cursor = keyEnd; continue; }
    j += 1;
    while (j < text.length && isSpace(text[j])) j += 1;
    if ((key === 'chat' || key === 'from') && text[j] === '{') {
      const objectEnd = findObjectEnd(j);
      const span = idSpanInObject(j, objectEnd);
      if (span) {
        output.push(text.slice(copiedUpTo, span[0]), '"', text.slice(span[0], span[1]), '"');
        copiedUpTo = span[1];
      }
      cursor = objectEnd;
    } else cursor = keyEnd;
  }
  output.push(text.slice(copiedUpTo));
  return JSON.parse(output.join(''));
}

// Telegram ingress now preserves chat/from IDs as exact decimal text; injected
// update objects may still carry a Number, so accept both without re-rounding
// a string that arrived exact.
function telegramExactId(value) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value)) return String(value);
  return null;
}

export function createTelegramTransport({ botToken, fetchImpl = fetch }) {
  return async (method, body) => {
    const response = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(telegramTimeoutMs(method)),
    });
    if (!response.ok) throw new Error(`Telegram API ${response.status}`);
    const result = parseTelegramJson(await response.text());
    if (!result?.ok) throw new Error(`Telegram API rejected ${method}`);
    return result;
  };
}

export function createBot({ env = process.env, redis: suppliedRedis, telegramTransport, fetchImpl = fetch, listen = true, keyPrefix = 'cshell:bot:' } = {}) {
const redis = suppliedRedis || new Redis(required(env, 'BOT_REDIS_URL'), { maxRetriesPerRequest: 2, enableReadyCheck: true });
redis.on('error', error => console.error('redis error:', redact(error.message)));
const botToken = env.TELEGRAM_BOT_TOKEN || '';
const internalToken = required(env, 'BOT_INTERNAL_AUTH_TOKEN');
if (internalToken.length < 32) throw new Error('BOT_INTERNAL_AUTH_TOKEN must be at least 32 characters');
const encryptionKey = Buffer.from(required(env, 'BOT_TOKEN_ENCRYPTION_KEY'), 'base64');
if (encryptionKey.length !== 32) throw new Error('BOT_TOKEN_ENCRYPTION_KEY must be base64-encoded 32-byte key');
const core = createCore({ redis, encryptionKey, codeTtl: Number(env.BOT_CODE_TTL_SECONDS || 600), keyPrefix });
const apiBase = new URL(required(env, 'SUB2API_API_BASE_URL'));
const port = Number(env.BOT_HTTP_PORT || 8090);
const bindHost = env.BOT_HTTP_HOST || '0.0.0.0';
const telegram = telegramTransport || createTelegramTransport({ botToken, fetchImpl });
const configuredUnlinkTtl = Number(env.BOT_UNLINK_CONFIRM_TTL_SECONDS ?? DEFAULT_UNLINK_CONFIRM_TTL_SECONDS);
const unlinkConfirmTtlMs = Number.isFinite(configuredUnlinkTtl) && configuredUnlinkTtl > 0
  ? Math.max(100, configuredUnlinkTtl * 1000)
  : DEFAULT_UNLINK_CONFIRM_TTL_SECONDS * 1000;
const unlinkConfirmations = new Map();
const unlinkNonce = () => randomBytes(16).toString('hex');

const menuKeyboard = (locale, chatId) => ({
  inline_keyboard: [[
    { text: catalog[locale].accountButton, callback_data: `ac:${chatId}` },
    { text: catalog[locale].unlinkButton, callback_data: `ul:${chatId}` },
  ]],
});
const confirmKeyboard = (locale, chatId, nonce) => ({
  inline_keyboard: [[
    { text: catalog[locale].confirmUnlinkButton, callback_data: `cf:${chatId}:${nonce}` },
    { text: catalog[locale].cancelButton, callback_data: `cx:${chatId}:${nonce}` },
  ]],
});

function clearUnlinkConfirmation(chatId, expectedNonce) {
  const pending = unlinkConfirmations.get(chatId);
  if (!pending) return false;
  if (expectedNonce !== undefined && pending.nonce !== expectedNonce) return false;
  clearTimeout(pending.timer);
  unlinkConfirmations.delete(chatId);
  return true;
}

function issueUnlinkConfirmation(chatId, session) {
  clearUnlinkConfirmation(chatId);
  const nonce = unlinkNonce();
  const timer = setTimeout(() => {
    const pending = unlinkConfirmations.get(chatId);
    if (pending?.nonce === nonce) unlinkConfirmations.delete(chatId);
  }, unlinkConfirmTtlMs);
  timer.unref?.();
  unlinkConfirmations.set(chatId, { nonce, timer, userId: session.id, bindingId: session.binding_id });
  return nonce;
}

function takeUnlinkConfirmation(chatId, expectedNonce) {
  const pending = unlinkConfirmations.get(chatId);
  if (!pending || pending.nonce !== expectedNonce) return null;
  clearTimeout(pending.timer);
  unlinkConfirmations.delete(chatId);
  return pending;
}

async function send(chatId, text, replyMarkup) {
  const body = { chat_id: chatId, text };
  if (replyMarkup) body.reply_markup = replyMarkup;
  await telegram('sendMessage', body);
}

function formatAccount(locale, profile) {
  const t = catalog[locale];
  return `${t.accountTitle}\n${t.idLabel}: ${profile.id}\n${t.emailLabel}: ${profile.email}\n${t.statusLabel}: ${localizeStatus(locale, profile.status)}\n${t.balanceLabel}: ${profile.balance ?? '—'}\n${t.roleLabel}: ${localizeRole(locale, profile.role)}`;
}

async function api(path, options = {}) {
  const response = await fetchImpl(new URL(path, apiBase), { ...options, signal: AbortSignal.timeout(10000), cache: 'no-store' });
  const body = await response.json().catch(() => null);
  const reason = typeof body?.reason === 'string' ? body.reason : null;
  if (!response.ok) throw new UpstreamError(path, response.status, body?.code ?? null, reason);
  if (body?.code !== 0) throw new UpstreamError(path, response.status, body?.code ?? null, reason);
  return body.data;
}

const refreshInFlight = new Map();
async function refreshSession(session) {
  const existing = refreshInFlight.get(String(session.id));
  if (existing) return existing;
  const operation = (async () => {
    let refreshed;
    try {
      refreshed = await api('/api/v1/auth/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: session.refresh_token }) });
    } catch (error) {
      if (isAuthRejection(error)) {
        await core.unbindChat(session.chat_id, session.id, session.refresh_token);
        return null;
      }
      throw new UpstreamTransientError('refresh unavailable');
    }
    if (typeof refreshed?.access_token !== 'string' || !refreshed.access_token ||
        typeof refreshed?.refresh_token !== 'string' || !refreshed.refresh_token) {
      throw new UpstreamTransientError('invalid refresh response');
    }
    const expiresIn = Number(refreshed.expires_in);
    const next = {
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token,
      access_expires_at: Date.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 86400) * 1000,
    };
    // Persist a successful rotation before the only identity-bearing profile lookup: the
    // upstream has already consumed the old refresh token, so a later transient profile
    // failure must not force a rebind.
    if (!await core.updateTokens(session.id, next)) {
      const current = await core.getSessionForChat(session.chat_id);
      if (!current || current.id !== session.id) return null;
      if (current.access_expires_at > Date.now()) return current;
      throw new UpstreamTransientError('session rotation lost race');
    }
    return { ...session, ...next };
  })();
  refreshInFlight.set(String(session.id), operation);
  try { return await operation; } finally { refreshInFlight.delete(String(session.id)); }
}

async function account(chatId, locale) {
  const t = catalog[locale];
  let session = await core.getSessionForChat(chatId);
  if (!session) return send(chatId, t.authExpired);
  if (session.access_expires_at <= Date.now()) {
    try {
      session = await refreshSession(session);
    } catch (error) {
      if (error instanceof UpstreamTransientError) return send(chatId, t.temporaryError);
      throw error;
    }
    if (!session) return send(chatId, t.authExpired);
  }
  let profile;
  try {
    profile = await api('/api/v1/user/profile', { headers: { authorization: `Bearer ${session.access_token}` } });
  } catch (error) {
    if (isAuthRejection(error)) {
      await core.unbindChat(chatId, session.id, session.refresh_token);
      return send(chatId, t.authExpired);
    }
    return send(chatId, t.temporaryError);
  }
  const wellFormed = profile && typeof profile === 'object' && !Array.isArray(profile) &&
    Number.isSafeInteger(profile.id) && profile.id > 0 && typeof profile.email === 'string' && profile.email.length > 0;
  if (!wellFormed) return send(chatId, t.temporaryError);
  if (profile.id !== session.id) {
    await core.unbindChat(chatId, session.id, session.refresh_token);
    return send(chatId, t.authExpired);
  }
  await send(chatId, formatAccount(locale, profile));
}

async function handleMessage(message) {
  if (!message?.chat?.id || message.chat.type !== 'private' || typeof message.text !== 'string') return;
  const chatId = telegramExactId(message.chat.id);
  if (!chatId || !/^[1-9][0-9]{0,15}$/.test(chatId)) return;
  const locale = resolveLocale(message.from?.language_code);
  const t = catalog[locale];
  const [command, code] = message.text.trim().split(/\s+/, 2);
  if (command === '/start' && code) {
    if (!await core.allowed(chatId)) return send(chatId, t.rateLimited);
    const identity = await core.consume(code, chatId);
    if (!identity) return send(chatId, t.invalidCode);
    clearUnlinkConfirmation(chatId);
    return send(chatId, t.linkedSuccess, menuKeyboard(locale, chatId));
  }
  if (command === '/start' || command === '/menu') {
    const session = await core.getSessionForChat(chatId);
    if (!session) return send(chatId, t.startUnlinked(chatId));
    return send(chatId, command === '/start' ? t.linkedStart : t.linkedMenu, menuKeyboard(locale, chatId));
  }
  if (command === '/account') return account(chatId, locale);
  if (command === '/unbind') {
    clearUnlinkConfirmation(chatId);
    const ok = await core.unbindChat(chatId);
    return send(chatId, ok ? t.unlinked : t.noLinkedAccount);
  }
}

const CALLBACK_DATA = /^(ac|ul|cf|cx):([1-9][0-9]{0,15})(?::([0-9a-f]{32}))?$/;

async function handleCallbackQuery(query) {
  const chat = query?.message?.chat;
  const sender = query?.from;
  if (!query?.id || !sender || !chat || chat.type !== 'private' || !chat.id) return;
  const chatId = telegramExactId(chat.id);
  if (!chatId || !/^[1-9][0-9]{0,15}$/.test(chatId) || telegramExactId(sender.id) !== chatId) return;
  const match = typeof query.data === 'string' ? CALLBACK_DATA.exec(query.data) : null;
  if (!match || match[2] !== chatId) return;
  const action = match[1];
  const nonce = match[3];
  if ((action === 'ac' || action === 'ul') ? nonce !== undefined : nonce === undefined) return;
  const locale = resolveLocale(sender.language_code);
  const t = catalog[locale];
  // Stop the client spinner before any vault lookup or upstream call can delay the response.
  try { await telegram('answerCallbackQuery', { callback_query_id: query.id }); } catch (error) { console.error('callback acknowledgement failed:', redact(error.message)); }
  if (action === 'ac') return account(chatId, locale);
  if (action === 'ul') {
    const session = await core.getSessionForChat(chatId);
    if (!session) return send(chatId, t.noLinkedAccount);
    return send(chatId, t.unlinkConfirm, confirmKeyboard(locale, chatId, issueUnlinkConfirmation(chatId, session)));
  }
  const pending = action === 'cx' ? null : takeUnlinkConfirmation(chatId, nonce);
  if (action === 'cx') {
    // A valid cancel is always acknowledged as cancelled. It only removes a prompt carrying
    // its own nonce, so an old/replayed cancel cannot revoke a newer confirmation.
    clearUnlinkConfirmation(chatId, nonce);
    return send(chatId, t.unlinkCancelled);
  }
  if (!pending) return send(chatId, t.staleConfirmation);
  // The prompt is bound to the session that existed when it was shown. If the chat was rebound
  // (or the session was replaced) while this callback was in flight, the conditional unbind fails.
  const ok = await core.unbindChat(chatId, pending.userId, undefined, pending.bindingId);
  return send(chatId, ok ? t.unlinked : t.staleConfirmation);
}

async function handleUpdate(update) {
  if (update?.callback_query) return handleCallbackQuery(update.callback_query);
  return handleMessage(update?.message);
}

let offset = 0;
async function poll() {
  while (!stopping) {
    try {
      const result = await telegram('getUpdates', { offset, timeout: TELEGRAM_LONG_POLL_TIMEOUT_SECONDS, allowed_updates: ['message', 'callback_query'] });
      if (!result.ok || !Array.isArray(result.result)) continue;
      for (const updateData of result.result) {
        offset = Math.max(offset, updateData.update_id + 1);
        try { await handleUpdate(updateData); } catch (error) { console.error('update failed:', redact(error.message)); }
      }
    } catch (error) { if (!stopping) { console.error('poll failed:', redact(error.message)); await new Promise(r => setTimeout(r, 1500)); } }
  }
}
let stopping = false;
const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') { res.writeHead(200).end('ok\n'); return; }
  if (req.method !== 'POST' || req.url !== '/v1/bindings/code') { res.writeHead(404).end(); return; }
  const chunks = []; let size = 0;
  for await (const chunk of req) { size += chunk.length; if (size > 4096) { res.writeHead(413).end(); return; } chunks.push(chunk); }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString());
    // Only Cshell's authenticated relay may call this service; its internal secret is not a browser credential.
    if (!safeSecret(req.headers.authorization, internalToken)) { res.writeHead(401).end(); return; }
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Number.isSafeInteger(body.sub2api_user_id) || typeof body.email !== 'string' || typeof body.password !== 'string' || body.password.length < 1 || body.password.length > 1024 || typeof body.telegram_chat_id !== 'string' || !/^[1-9][0-9]{0,15}$/.test(body.telegram_chat_id)) { res.writeHead(400).end(); return; }
    const password = body.password; body.password = ''; delete body.password;
    let login;
    try {
      login = await api('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: body.email, password }) });
    } catch (error) {
      // Only the upstream login call maps credential/login restriction responses. Profile
      // identity checks, infrastructure failures, and 5xx auth responses keep their semantics.
      if (error instanceof UpstreamError && error.responseStatus === 401) {
        res.writeHead(422, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'invalid_credentials' }));
        return;
      }
      if (error instanceof UpstreamError && error.responseStatus === 403) {
        res.writeHead(422, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'login_rejected' }));
        return;
      }
      if (error instanceof UpstreamError && error.responseStatus === 429) {
        res.writeHead(429, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'rate_limited' }));
        return;
      }
      if (error instanceof UpstreamError && error.responseStatus === 400 && error.upstreamReason && LOGIN_CAPTCHA_REASONS.has(error.upstreamReason)) {
        // Confirmed login captcha rejection only. Never solve/bypass captcha or echo upstream detail.
        res.writeHead(422, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'captcha_required' }));
        return;
      }
      throw error;
    }
    if (login?.requires_2fa === true) {
      // The explicit TOTP challenge is not a completed login. Never echo or persist its temp token.
      res.writeHead(422, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'two_factor_required' }));
      return;
    }
    if (typeof login?.access_token !== 'string' || !login.access_token ||
        typeof login?.refresh_token !== 'string' || !login.refresh_token) {
      // No explicit challenge means an incomplete token pair is an invalid upstream response.
      throw new Error('invalid login response');
    }
    const profile = await api('/api/v1/user/profile', { headers: { authorization: `Bearer ${login.access_token}` } });
    if (profile.id !== body.sub2api_user_id || profile.email.toLowerCase() !== body.email.toLowerCase()) { res.writeHead(403).end(); return; }
    const issued = await core.issue({ id: profile.id, email: profile.email, access_token: login.access_token, refresh_token: login.refresh_token, access_expires_at: Date.now() + Number(login.expires_in || 86400) * 1000 }, body.telegram_chat_id);
    res.writeHead(201, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(issued));
  } catch (error) {
    const status = error.status || (error instanceof SyntaxError ? 400 : 500);
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: status === 409 ? 'already_bound' : status === 400 ? 'invalid_request' : status === 403 ? 'account_mismatch' : 'internal_error' }));
    if (status >= 500) console.error('binding request failed:', redact(error.message));
  }
});
function safeSecret(header, secret) { if (!header?.startsWith('Bearer ')) return false; const a = Buffer.from(header.slice(7)), b = Buffer.from(secret); return a.length === b.length && timingSafeEqual(a, b); }
if (listen) server.listen(port, bindHost);
return { server, redis, handleUpdate, poll, stop: async () => { stopping = true; for (const [chatId, pending] of unlinkConfirmations) { clearTimeout(pending.timer); unlinkConfirmations.delete(chatId); } server.close(); if (!suppliedRedis) await redis.quit(); } };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const bot = createBot();
  process.once('SIGTERM', async () => { await bot.stop(); process.exit(0); });
  process.once('SIGINT', async () => { await bot.stop(); process.exit(0); });
  bot.poll();
}
