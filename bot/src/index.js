import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import Redis from 'ioredis';
import { createCore, redact } from './core.js';

const required = (env, name) => { const value = env[name]; if (!value) throw new Error(`Missing ${name}`); return value; };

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
const telegram = telegramTransport || (async (method, body) => {
  const response = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`Telegram API ${response.status}`);
  const result = await response.json();
  if (!result?.ok) throw new Error(`Telegram API rejected ${method}`);
  return result;
});
async function send(chatId, text) { await telegram('sendMessage', { chat_id: chatId, text }); }
async function api(path, options = {}) {
  const response = await fetchImpl(new URL(path, apiBase), { ...options, signal: AbortSignal.timeout(10000), cache: 'no-store' });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.code !== 0) throw new Error(`Sub2API ${path} rejected`);
  return body.data;
}

const refreshInFlight = new Map();
async function refreshSession(session) {
  const existing = refreshInFlight.get(String(session.id));
  if (existing) return existing;
  const operation = (async () => {
    try {
      const refreshed = await api('/api/v1/auth/refresh', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: session.refresh_token }) });
      if (!refreshed?.access_token || !refreshed?.refresh_token) throw new Error('invalid refresh response');
      const profile = await api('/api/v1/user/profile', { headers: { authorization: `Bearer ${refreshed.access_token}` } });
      if (profile.id !== session.id) throw new Error('session identity changed');
      const next = { access_token: refreshed.access_token, refresh_token: refreshed.refresh_token, access_expires_at: Date.now() + Number(refreshed.expires_in || 86400) * 1000 };
      if (!await core.updateTokens(session.id, next)) {
        const current = await core.getSessionForChat(session.chat_id);
        if (current?.id === session.id && current.refresh_token !== session.refresh_token && current.access_expires_at > Date.now()) return current;
        throw new Error('session rotation lost race');
      }
      return { ...session, ...next };
    } catch {
      const current = await core.getSessionForChat(session.chat_id);
      if (current?.id === session.id && current.refresh_token !== session.refresh_token && current.access_expires_at > Date.now()) return current;
      await core.unbindChat(session.chat_id, session.id, session.refresh_token);
      return null;
    }
  })();
  refreshInFlight.set(String(session.id), operation);
  try { return await operation; } finally { refreshInFlight.delete(String(session.id)); }
}

async function account(chatId) {
  let session = await core.getSessionForChat(chatId);
  if (!session) return send(chatId, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
  if (session.access_expires_at <= Date.now()) {
    session = await refreshSession(session);
    if (!session) return send(chatId, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
  }
  let profile;
  try {
    profile = await api('/api/v1/user/profile', { headers: { authorization: `Bearer ${session.access_token}` } });
  } catch {
    await core.unbindChat(chatId, session.id, session.refresh_token);
    return send(chatId, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
  }
  if (profile.id !== session.id) { await core.unbindChat(chatId, session.id, session.refresh_token); return send(chatId, 'Authorization expired. Sign in to Cshell and authorize this bot again.'); }
  const fields = { id: profile.id, email: profile.email, username: profile.username, status: profile.status, role: profile.role, balance: profile.balance, created_at: profile.created_at };
  await send(chatId, `Account\nID: ${fields.id}\nEmail: ${fields.email}\nStatus: ${fields.status ?? '—'}\nBalance: ${fields.balance ?? '—'}\nRole: ${fields.role}`);
}

async function handleUpdate(update) {
  const message = update.message;
  if (!message?.chat?.id || message.chat.type !== 'private' || typeof message.text !== 'string') return;
  const chatId = String(message.chat.id);
  if (!/^[1-9][0-9]{0,15}$/.test(chatId)) return;
  const [command, code] = message.text.trim().split(/\s+/, 2);
  if (command === '/start' && code) {
    if (!await core.allowed(chatId)) return send(chatId, 'Too many attempts. Try again later.');
    const identity = await core.consume(code, chatId);
    if (!identity) return send(chatId, 'Invalid or expired code. Request a new one from Cshell.');
    return send(chatId, 'Account linked. Use /account to view your account details.');
  }
  if (command === '/start') return send(chatId, `Your Telegram chat ID is ${chatId}. Enter it in Cshell Profile to link this private chat.`);
  if (command === '/account') return account(chatId);
  if (command === '/unbind') { const ok = await core.unbindChat(chatId); return send(chatId, ok ? 'Account unlinked.' : 'No linked account.'); }
}
let offset = 0;
async function poll() {
  while (!stopping) {
    try {
      const result = await telegram('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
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
    const login = await api('/api/v1/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: body.email, password }) });
    const profile = await api('/api/v1/user/profile', { headers: { authorization: `Bearer ${login.access_token}` } });
    if (profile.id !== body.sub2api_user_id || profile.email.toLowerCase() !== body.email.toLowerCase() || !login.access_token || !login.refresh_token) { res.writeHead(403).end(); return; }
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
return { server, redis, handleUpdate, poll, stop: async () => { stopping = true; server.close(); if (!suppliedRedis) await redis.quit(); } };
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const bot = createBot();
  process.once('SIGTERM', async () => { await bot.stop(); process.exit(0); });
  process.once('SIGINT', async () => { await bot.stop(); process.exit(0); });
  bot.poll();
}
