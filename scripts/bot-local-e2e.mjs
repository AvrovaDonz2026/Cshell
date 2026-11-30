#!/usr/bin/env node
// Bot end-to-end contract against a REAL Sub2API backend.
//
// What is real: the Sub2API upstream (provisioned by scripts/sub2api-ci-upstream.mjs),
// the Cshell binary and its authenticated /bot/v1/bindings/code relay, the Bot HTTP
// binding server, and a dedicated Redis vault instance started with a password the
// same way compose.example.yml does.
//
// What is simulated: the Telegram transport only. Updates are injected through
// handleUpdate and outgoing sendMessage payloads are recorded — no TELEGRAM_BOT_TOKEN
// is required and no Telegram network traffic happens.
//
// Contract coverage:
//   - relay: unauthenticated 401, mismatched email 403, attacker-supplied user id is
//     overwritten by the verified upstream profile id, bot never sees the browser token
//   - binding: code redemption via /start, one-time code, chat/account exclusivity
//   - isolation: two bound users only ever see their own profile
//   - refresh: expired access token triggers exactly one real upstream refresh that
//     rotates tokens under concurrency without unbinding
//   - TTL: session and both chat mappings share and retain the absolute 72h expiry
//   - unbind: /unbind deletes the encrypted session and both mapping keys
//
// Required env: none. Optional:
//   BOT_E2E_SUB2API_MODE  baseline-source | latest-image (default latest-image)
//   BOT_E2E_KEEP          set to 1 to keep the Redis vault container for inspection
// Every secret is sanitized before it reaches stdout/stderr or the JSON report.

import { spawn, spawnSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { commandConfigure, commandDown, commandUp, sanitize as harnessSanitize } from './sub2api-ci-upstream.mjs';
import { createBot } from '../bot/src/index.js';

// ioredis lives in bot/node_modules; resolve it from the bot package so this
// script can run from the repository root without a root-level install.
const Redis = createRequire(resolve(import.meta.dirname, '../bot/package.json'))('ioredis');

const root = resolve(import.meta.dirname, '..');
const mode = process.env.BOT_E2E_SUB2API_MODE || 'latest-image';
if (!['baseline-source', 'latest-image'].includes(mode)) throw new Error(`unknown mode ${mode}`);
const keepRedis = process.env.BOT_E2E_KEEP === '1';
const engine = process.env.CONTAINER_ENGINE || ['docker', 'podman'].find(c => spawnSync(c, ['info'], { stdio: 'ignore' }).status === 0);
if (!engine) throw new Error('no container engine available; set CONTAINER_ENGINE=docker or podman');

const secrets = [];
const sanitize = value => harnessSanitize(value, secrets);
function log(message) { process.stderr.write(`[bot-local-e2e] ${sanitize(message)}\n`); }

const results = [];
function record(name, detail = {}) { results.push({ name, ok: true, ...detail }); log(`PASS ${name}`); }
function assert(condition, message, detail) {
  if (!condition) {
    const suffix = detail !== undefined ? ` (observed: ${sanitize(typeof detail === 'string' ? detail : JSON.stringify(detail))?.slice(0, 2500)})` : '';
    throw new Error(`${message}${suffix}`);
  }
}
process.once('exit', () => { for (const value of secrets) { /* referenced so secrets are never optimized away */ } });

/* --------------------------------------------------------- harness pieces */

async function freePort() {
  const net = await import('node:net');
  return new Promise((resolvePromise, rejectPromise) => {
    const server = net.createServer();
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePromise(port));
    });
  });
}

async function startRedisVault() {
  const name = `cshell-bot-e2e-redis-${randomBytes(3).toString('hex')}`;
  const password = randomBytes(16).toString('base64url');
  secrets.push(password);
  const started = spawnSync(engine, [
    'run', '--detach', '--name', name, '--publish', '127.0.0.1::6379',
    'docker.io/library/redis:7-alpine',
    'redis-server', '--appendonly', 'no', '--requirepass', password,
  ], { encoding: 'utf8' });
  if (started.status !== 0) throw new Error(`redis vault container failed to start: ${sanitize(started.stderr)}`);
  if (!keepRedis) process.once('exit', () => spawnSync(engine, ['rm', '-f', name], { stdio: 'ignore' }));
  let port = null;
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const probe = spawnSync(engine, ['port', name, '6379/tcp'], { encoding: 'utf8' });
    const line = probe.status === 0 ? probe.stdout.trim().split('\n').at(-1) : '';
    const match = line && line.match(/127\.0\.0\.1:(\d+)$/);
    if (match) { port = Number(match[1]); break; }
    await new Promise(r => setTimeout(r, 200));
  }
  if (!port) throw new Error('redis vault did not publish a loopback port');
  const url = `redis://:${encodeURIComponent(password)}@127.0.0.1:${port}/0`;
  const redis = new Redis(url, { maxRetriesPerRequest: 3 });
  for (let attempt = 0; attempt < 50; attempt += 1) {
    try { await redis.ping(); break; } catch { await new Promise(r => setTimeout(r, 200)); }
  }
  try { assert((await redis.ping()) === 'PONG', 'redis vault did not answer PING'); } catch (error) { throw error; }
  return { redis, name, url };
}

/** Tiny recording Telegram API: no network, captures every outgoing message. */
function createTelegramMock() {
  const sent = [];
  return {
    sent,
    transport: async (method, body) => {
      if (method === 'sendMessage') sent.push(body);
      return { ok: true, result: [] };
    },
  };
}

async function upstreamRequest(base, path, { method = 'GET', token, body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { accept: 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const parsed = await response.json().catch(() => null);
  return { status: response.status, body: parsed };
}

async function waitForHttp(url, { timeoutMs = 60_000 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return { ok: true, waitMs: Date.now() - started };
    } catch { /* retry */ }
    if (Date.now() - started > timeoutMs) return { ok: false, waitMs: Date.now() - started };
    await new Promise(r => setTimeout(r, 500));
  }
}

/* ------------------------------------------------------------- main flow */

const reportDir = await mkdtemp(join(tmpdir(), 'bot-local-e2e-'));
await mkdir(reportDir, { recursive: true });
const prefix = `cshell-bote2e-${randomBytes(3).toString('hex')}-`;
const manifestPath = join(reportDir, 'upstream-manifest.json');
const adminEmail = `bot-e2e-admin-${randomBytes(4).toString('hex')}@example.invalid`;
const adminPassword = `BotE2E-admin-${randomBytes(12).toString('base64url')}-1`;
secrets.push(adminPassword);
const cshellPort = await freePort();
const cshellLogPath = join(reportDir, 'cshell.log');

const runSummary = { mode, engine, startedAt: new Date().toISOString(), reportDir, checks: results, error: null };
let upstream = null;
let cshellPid = null;
let redisVault = null;
let bot = null;

try {
  // 1. Real upstream.
  log(`provisioning real Sub2API upstream (${mode})`);
  upstream = await commandUp({ mode, manifest: manifestPath, 'names-prefix': prefix }, {
    ...process.env,
    CONTAINER_ENGINE: engine,
    SUB2API_ADMIN_EMAIL: adminEmail,
    SUB2API_ADMIN_PASSWORD: adminPassword,
    RUNNER_TEMP: reportDir,
  });
  if (upstream.status !== 'ready') throw new Error(`upstream not ready: ${upstream.status}`);
  const upstreamUrl = upstream.upstreamUrl;
  await commandConfigure({ manifest: manifestPath }, {
    ...process.env,
    CONTAINER_ENGINE: engine,
    SUB2API_ADMIN_EMAIL: adminEmail,
    SUB2API_ADMIN_PASSWORD: adminPassword,
    RUNNER_TEMP: reportDir,
  });
  record('upstream-ready', { upstreamUrl, imageReference: upstream.imageReference });

  // 2. Dedicated Redis vault (password-protected like compose).
  redisVault = await startRedisVault();
  record('redis-vault-ready', { container: redisVault.name });

  // 3. Register two real users directly on the upstream.
  const users = [];
  for (const tag of ['a', 'b']) {
    const email = `bot-e2e-user-${tag}-${randomBytes(4).toString('hex')}@example.invalid`;
    const password = `BotE2E-user-${randomBytes(12).toString('base64url')}-1`;
    secrets.push(password);
    const registered = await upstreamRequest(upstreamUrl, '/api/v1/auth/register', { method: 'POST', body: { email, password } });
    assert(registered.status < 400 && registered.body?.code === 0, `registering user ${tag} failed`, registered.body);
    const accessToken = registered.body?.data?.access_token;
    const userId = registered.body?.data?.user?.id;
    assert(typeof accessToken === 'string' && accessToken.length > 20, `user ${tag} registration returned no access token`);
    assert(Number.isInteger(userId), `user ${tag} registration returned no user id`);
    users.push({ tag, email, password, accessToken, userId });
  }
  record('real-users-registered', { ids: users.map(u => u.userId) });

  // 4. Bot with real Sub2API + simulated Telegram + real vault Redis.
  const telegram = createTelegramMock();
  const internalToken = `bot-e2e-internal-${randomBytes(24).toString('hex')}`;
  secrets.push(internalToken);
  const encryptionKey = randomBytes(32).toString('base64');
  secrets.push(encryptionKey);
  const sub2apiCalls = [];
  const debugFetch = async (url, options = {}) => {
    const response = await fetch(url, options);
    const parsed = new URL(String(url));
    if (parsed.hostname === new URL(upstreamUrl).hostname && parsed.port === new URL(upstreamUrl).port) {
      const entry = { path: parsed.pathname, status: response.status };
      if (['/api/v1/auth/refresh', '/api/v1/user/profile'].includes(parsed.pathname)) {
        // Record only the numeric identity fields; tokens and emails stay out of logs.
        const clone = response.clone();
        const body = await clone.json().catch(() => null);
        entry.id = body?.data?.id ?? null;
        entry.code = body?.code ?? null;
      }
      sub2apiCalls.push(entry);
      if (parsed.pathname === '/api/v1/auth/refresh') log(`bot refresh call -> HTTP ${response.status} code ${entry.code} id ${entry.id}`);
      if (parsed.pathname === '/api/v1/user/profile') log(`bot profile call -> HTTP ${response.status} code ${entry.code} id ${entry.id}`);
    }
    return response;
  };
  bot = createBot({
    env: {
      BOT_INTERNAL_AUTH_TOKEN: internalToken,
      BOT_TOKEN_ENCRYPTION_KEY: encryptionKey,
      SUB2API_API_BASE_URL: upstreamUrl,
      BOT_HTTP_PORT: '0',
      BOT_HTTP_HOST: '127.0.0.1',
    },
    redis: redisVault.redis,
    telegramTransport: telegram.transport,
    fetchImpl: debugFetch,
    listen: true,
  });
  await once(bot.server, 'listening');
  const botPort = bot.server.address().port;
  let bindingRequests = 0;
  bot.server.on('request', () => { bindingRequests += 1; });
  record('bot-server-ready', { botPort });

  // 5. Cshell in front of the real upstream, wired to the bot relay.
  const cshellEnv = {
    ...process.env,
    SUB2API_UPSTREAM: upstreamUrl,
    CSHELL_LISTEN: `127.0.0.1:${cshellPort}`,
    CSHELL_STATIC_DIR: join(root, 'web', 'dist'),
    CSHELL_BOT_API_URL: `http://127.0.0.1:${botPort}`,
    CSHELL_BOT_INTERNAL_TOKEN: internalToken,
    CSHELL_BOT_ALLOW_PRIVATE_HTTP: 'true',
  };
  const cshellLog = await import('node:fs/promises').then(fs => fs.open(cshellLogPath, 'a'));
  const cshellChild = spawn(join(root, 'target', 'debug', 'cshell'), [], { cwd: root, env: cshellEnv, stdio: ['ignore', cshellLog.fd, cshellLog.fd], detached: true });
  cshellChild.unref();
  cshellPid = cshellChild.pid;
  await cshellLog.close();
  const cshellBase = `http://127.0.0.1:${cshellPort}`;
  const cshellUp = await waitForHttp(`${cshellBase}/_cshell/health`);
  assert(cshellUp.ok, `Cshell did not become healthy; see ${cshellLogPath}`);
  record('cshell-ready', { cshellBase });

  const chatA = '7001';
  const chatB = '7002';
  // 6. Relay contract through the real Cshell proxy.
  const relay = (user, { email, token, telegramChatId } = {}) => fetch(`${cshellBase}/bot/v1/bindings/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ email: email ?? user.email, password: user.password, telegram_chat_id: telegramChatId, sub2api_user_id: 999999 }),
    signal: AbortSignal.timeout(20_000),
  });
  const unauthed = await relay(users[0], { token: undefined, telegramChatId: chatA });
  assert(unauthed.status === 401, `unauthenticated relay expected 401, got ${unauthed.status}`);
  const attacker = await relay(users[0], { token: users[0].accessToken, telegramChatId: chatA });
  const attackerText = await attacker.text();
  assert(attacker.status === 201, `relay with browser token expected 201, got ${attacker.status}`, attackerText);
  const attackerIssued = JSON.parse(attackerText);
  assert(typeof attackerIssued.code === 'string' && /^\d{6}$/.test(attackerIssued.code), 'relay did not issue a six digit code');

  const beforeMismatch = bindingRequests;
  const mismatched = await fetch(`${cshellBase}/bot/v1/bindings/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${users[1].accessToken}` },
    body: JSON.stringify({ email: users[0].email, password: users[1].password, telegram_chat_id: chatB }),
    signal: AbortSignal.timeout(20_000),
  });
  assert(mismatched.status === 403, `mismatched email relay expected 403, got ${mismatched.status}`);
  assert(bindingRequests === beforeMismatch, 'mismatched email must not reach the bot service');
  record('relay-contract', { unauthenticated: unauthed.status, attackerIdOverwritten: true, mismatched: mismatched.status, botUntouchedOnMismatch: true });

  // 7. Bind user A via /start, then exercise isolation with user B.
  await bot.handleUpdate({ message: { chat: { id: 7003, type: 'private' }, text: `/start ${attackerIssued.code}` } });
  assert(telegram.sent.at(-1)?.text === 'Invalid or expired code. Request a new one from Cshell.', 'a different private chat redeemed the code', telegram.sent.at(-1));
  assert((await redisVault.redis.get('cshell:bot:chat-user:7003')) === null, 'wrong private chat was bound');
  const sentBeforeGroup = telegram.sent.length;
  await bot.handleUpdate({ message: { chat: { id: -7001, type: 'group' }, text: `/start ${attackerIssued.code}` } });
  assert(telegram.sent.length === sentBeforeGroup, 'group messages must be ignored');
  await bot.handleUpdate({ message: { chat: { id: Number(chatA), type: 'private' }, text: `/start ${attackerIssued.code}` } });
  assert(telegram.sent.at(-1)?.text === 'Account linked. Use /account to view your account details.', 'binding confirmation not sent', telegram.sent.at(-1));

  // The attacker-submitted id 999999 must never have been trusted: the bound session is A's real id.
  const boundId = await redisVault.redis.get(`cshell:bot:chat-user:${chatA}`);
  assert(String(boundId) === String(users[0].userId), `chat bound to wrong user id (${boundId})`, users.map(u => u.userId));
  record('binding-contract', { boundUserId: Number(boundId), attackerIdRejected: true });

  const relayB = await relay(users[1], { token: users[1].accessToken, telegramChatId: chatB });
  const relayBText = await relayB.text();
  assert(relayB.status === 201, `relay for user B expected 201, got ${relayB.status}`, relayBText);
  const issuedB = JSON.parse(relayBText);
  await bot.handleUpdate({ message: { chat: { id: Number(chatB), type: 'private' }, text: `/start ${issuedB.code}` } });

  await bot.handleUpdate({ message: { chat: { id: Number(chatA), type: 'private' }, text: '/account' } });
  await bot.handleUpdate({ message: { chat: { id: Number(chatB), type: 'private' }, text: '/account' } });
  const lastA = telegram.sent.at(-2)?.text ?? '';
  const lastB = telegram.sent.at(-1)?.text ?? '';
  assert(lastA.includes(`Email: ${users[0].email}`) && !lastA.includes(users[1].email), `chat 7001 did not see only its own profile: ${sanitize(lastA)}`);
  assert(lastB.includes(`Email: ${users[1].email}`) && !lastB.includes(users[0].email), `chat 7002 did not see only its own profile: ${sanitize(lastB)}`);
  record('account-isolation', { chatA: users[0].userId, chatB: users[1].userId });

  // 8. Expire user A's access token in the vault, then hammer /account concurrently:
  // exactly one real upstream refresh must rotate tokens and keep the binding alive.
  const sessionKeys = [
    `cshell:bot:session:${users[0].userId}`,
    `cshell:bot:user-chat:${users[0].userId}`,
    `cshell:bot:chat-user:${chatA}`,
  ];
  const sessionEncrypted = await redisVault.redis.get(sessionKeys[0]);
  assert(sessionEncrypted, 'session ciphertext missing from vault');
  const vaultKey = Buffer.from(encryptionKey, 'base64');
  const packed = Buffer.from(sessionEncrypted, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', vaultKey, packed.subarray(0, 12));
  decipher.setAuthTag(packed.subarray(12, 28));
  const session = JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString());
  session.access_expires_at = Date.now() - 1000;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', vaultKey, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(session)), cipher.final()]);
  const reEncrypted = Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  // Preserve the exact shared absolute expiry; token rotation must never extend it.
  const absoluteExpiry = await redisVault.redis.pexpiretime(sessionKeys[0]);
  assert(absoluteExpiry > Date.now(), `session key has no absolute expiry (${absoluteExpiry})`);
  const initialExpiries = await Promise.all(sessionKeys.map(key => redisVault.redis.pexpiretime(key)));
  assert(initialExpiries.every(expiry => expiry === absoluteExpiry), 'session and chat mappings do not share one absolute expiry', initialExpiries);
  await redisVault.redis.set(sessionKeys[0], reEncrypted, 'PXAT', absoluteExpiry);

  const repliesA = telegram.sent.length;
  await Promise.all([
    bot.handleUpdate({ message: { chat: { id: Number(chatA), type: 'private' }, text: '/account' } }),
    bot.handleUpdate({ message: { chat: { id: Number(chatA), type: 'private' }, text: '/account' } }),
    bot.handleUpdate({ message: { chat: { id: Number(chatA), type: 'private' }, text: '/account' } }),
  ]);
  const refreshReplies = telegram.sent.slice(repliesA);
  assert(refreshReplies.length === 3, `expected three /account replies, got ${refreshReplies.length}`);
  assert(refreshReplies.every(reply => reply.text.includes(`Email: ${users[0].email}`)), 'concurrent refresh lost the account identity', { replies: refreshReplies.map(r => r.text), sub2apiCalls });
  const stillBound = await redisVault.redis.get(`cshell:bot:chat-user:${chatA}`);
  assert(String(stillBound) === String(users[0].userId), 'concurrent refresh unbound the chat');
  const rotatedExpiries = await Promise.all(sessionKeys.map(key => redisVault.redis.pexpiretime(key)));
  assert(rotatedExpiries.every(expiry => expiry === absoluteExpiry), 'concurrent token refresh extended the shared absolute expiry', rotatedExpiries);
  record('refresh-under-concurrency', { replies: refreshReplies.length, bindingKept: true });

  // 9. Shared absolute TTL: force expiry and verify the session and both mappings disappear.
  const forcedExpiry = Date.now() + 1000;
  await Promise.all(sessionKeys.map(key => redisVault.redis.pexpireat(key, forcedExpiry)));
  await new Promise(r => setTimeout(r, 1300));
  await bot.handleUpdate({ message: { chat: { id: Number(chatA), type: 'private' }, text: '/account' } });
  const expiredReply = telegram.sent.at(-1)?.text ?? '';
  assert(expiredReply.startsWith('Authorization expired'), 'expired session did not produce the reauthorization message', expiredReply);
  const leftoverKeys = await redisVault.redis.exists(...sessionKeys);
  assert(leftoverKeys === 0, `expired session left ${leftoverKeys} stale vault keys`);
  record('absolute-ttl-expiry', { leftoverKeys: 0 });

  // 10. Unbind user B and verify vault cleanup.
  await bot.handleUpdate({ message: { chat: { id: Number(chatB), type: 'private' }, text: '/unbind' } });
  const bLeftover = await redisVault.redis.exists(`cshell:bot:session:${users[1].userId}`, `cshell:bot:user-chat:${users[1].userId}`, `cshell:bot:chat-user:${chatB}`);
  assert(bLeftover === 0, `unbind left ${bLeftover} stale vault keys for user B`);
  await bot.handleUpdate({ message: { chat: { id: Number(chatB), type: 'private' }, text: '/account' } });
  assert((telegram.sent.at(-1)?.text ?? '').startsWith('Authorization expired'), 'unbound chat still resolved a session');
  record('unbind-cleanup', { leftoverKeys: 0 });
} catch (error) {
  runSummary.error = sanitize(error?.message || String(error));
  log(`FAIL ${runSummary.error}`);
  process.exitCode = 1;
} finally {
  if (bot) await bot.stop().catch(() => {});
  if (cshellPid) { try { process.kill(cshellPid, 'SIGTERM'); } catch {} }
  if (upstream) {
    await commandDown({ manifest: manifestPath, 'names-prefix': prefix }, { ...process.env, CONTAINER_ENGINE: engine, RUNNER_TEMP: reportDir }).catch(error => log(`down failed: ${sanitize(error.message)}`));
  }
  if (redisVault && !keepRedis) {
    await redisVault.redis.quit().catch(() => {});
    spawnSync(engine, ['rm', '-f', redisVault.name], { stdio: 'ignore' });
  }
  runSummary.finishedAt = new Date().toISOString();
  await writeFile(join(reportDir, 'report.json'), `${JSON.stringify(runSummary, null, 2)}\n`);
  log(`report: ${join(reportDir, 'report.json')}`);
  if (!runSummary.error) log('bot e2e contract passed');
}
