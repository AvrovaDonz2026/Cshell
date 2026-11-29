import test from 'node:test';
import assert from 'node:assert/strict';
import { createCore } from '../src/core.js';
import { createBot } from '../src/index.js';
import { spawnSync } from 'node:child_process';
import Redis from 'ioredis';

class FakeRedis {
  constructor() {
    this.data = new Map();
    this.counters = new Map();
  }

  async get(key) {
    const entry = this.data.get(key);
    if (entry && entry.expires <= Date.now()) {
      this.data.delete(key);
      return null;
    }
    return entry?.value ?? null;
  }

  async set(key, value, mode, ttl, nx) {
    if (nx === 'NX' && await this.get(key)) return null;
    this.data.set(key, { value, expires: Date.now() + Number(ttl) * 1000 });
    return 'OK';
  }

  async del(...keys) {
    let deleted = 0;
    for (const key of keys) deleted += this.data.delete(key) ? 1 : 0;
    return deleted;
  }

  async eval(script, keyCount, ...args) {
    if (script.startsWith('local n=')) return 1;
    const keys = args.slice(0, keyCount);
    const argv = args.slice(keyCount);

    if (script.includes("redis.call('EXISTS', KEYS[1])")) {
      const [pendingKey, sessionKey, userChatKey, codeUserKey, codeKey] = keys;
      const [id, ttl, encrypted] = argv;
      if (await this.get(pendingKey) || await this.get(sessionKey) || await this.get(userChatKey)) return -1;
      if (await this.get(codeUserKey) || await this.get(codeKey)) return 0;
      const expires = Date.now() + Number(ttl) * 1000;
      this.data.set(pendingKey, { value: codeKey, expires });
      this.data.set(codeUserKey, { value: id, expires });
      this.data.set(codeKey, { value: encrypted, expires });
      return 1;
    }

    if (script.includes('local session_key = ARGV[1] .. id')) {
      const [chatKey] = keys;
      const [sessionPrefix, userChatPrefix, chatPrefix, expected] = argv;
      const id = await this.get(chatKey);
      if (!id) return 0;
      const sessionKey = `${sessionPrefix}${id}`;
      const record = await this.get(sessionKey);
      if (record !== expected) return 0;
      const chat = await this.get(`${userChatPrefix}${id}`);
      await this.del(sessionKey, `${userChatPrefix}${id}`);
      if (chat) await this.del(`${chatPrefix}${chat}`);
      return 1;
    }

    if (script.includes('local encrypted = redis.call')) {
      const [codeUserKey, codeKey] = keys;
      const [chatId, chatUserPrefix, userChatPrefix, sessionPrefix, pendingPrefix, ttl] = argv;
      const id = await this.get(codeUserKey);
      const encrypted = await this.get(codeKey);
      const pendingKey = `${pendingPrefix}${id}`;
      if (!id || !encrypted || await this.get(pendingKey) !== codeKey) return null;

      const oldChat = await this.get(`${userChatPrefix}${id}`);
      if (oldChat && oldChat !== chatId) return null;
      const oldUser = await this.get(`${chatUserPrefix}${chatId}`);
      if (oldUser && oldUser !== id) {
        const oldUserChat = await this.get(`${userChatPrefix}${oldUser}`);
        await this.del(`${sessionPrefix}${oldUser}`, `${userChatPrefix}${oldUser}`);
        if (oldUserChat) await this.del(`${chatUserPrefix}${oldUserChat}`);
      }

      await this.del(codeUserKey, codeKey, pendingKey);
      this.data.set(`${sessionPrefix}${id}`, { value: encrypted, expires: Date.now() + Number(ttl) * 1000 });
      this.data.set(`${userChatPrefix}${id}`, { value: chatId, expires: Infinity });
      this.data.set(`${chatUserPrefix}${chatId}`, { value: id, expires: Infinity });
      return id;
    }

    if (script.includes('local current = redis.call')) {
      const [sessionKey] = keys;
      const [expected, replacement] = argv;
      const entry = this.data.get(sessionKey);
      if (!entry || entry.value !== expected || entry.expires <= Date.now()) return 0;
      entry.value = replacement;
      return Math.ceil((entry.expires - Date.now()) / 1000);
    }

    if (script.includes('local id = redis.call') && script.includes('local pending = redis.call')) {
      const [chatKey] = keys;
      const [userPrefix, sessionPrefix, chatPrefix, pendingPrefix, codeUserPrefix] = argv;
      const id = await this.get(chatKey);
      if (!id) return 0;
      const chat = await this.get(`${userPrefix}${id}`);
      const pending = await this.get(`${pendingPrefix}${id}`);
      const toDelete = [chatKey, `${userPrefix}${id}`, `${sessionPrefix}${id}`, `${pendingPrefix}${id}`];
      if (chat) toDelete.push(`${chatPrefix}${chat}`);
      if (pending) { toDelete.push(pending); toDelete.push(`${codeUserPrefix}${pending.slice(pending.lastIndexOf(':') + 1)}`); }
      await this.del(...toDelete);
      return 1;
    }

    if (script.includes("local id = redis.call('GET', KEYS[1])\n  if not id then return 0 end")) {
      const [chatUserKey] = keys;
      const [userChatPrefix, sessionPrefix, chatUserPrefix] = argv;
      const id = await this.get(chatUserKey);
      if (!id) return 0;
      const chat = await this.get(`${userChatPrefix}${id}`);
      await this.del(chatUserKey, `${userChatPrefix}${id}`, `${sessionPrefix}${id}`);
      if (chat) await this.del(`${chatUserPrefix}${chat}`);
      return 1;
    }

    if (script.startsWith('\n  local n=')) {
      const [key] = keys;
      const [ttl] = argv;
      const count = (this.counters.get(key) || 0) + 1;
      this.counters.set(key, count);
      if (count === 1) this.data.set(key, { value: String(count), expires: Date.now() + Number(ttl) * 1000 });
      return count;
    }

    throw new Error('unsupported fake Lua script');
  }
}

let integrationRedisUrl;
let redisContainerId;
let redisContainerEngine;
let redisRuntime;
let redisRuntimePromise;
let redisCleanupRegistered = false;
const key = Buffer.alloc(32, 7);
const user = (id, email = 'a@example.test') => ({
  id,
  email,
  access_token: `access-${id}`,
  refresh_token: `refresh-${id}`,
  access_expires_at: Date.now() + 3600_000,
  chat_id: String(id),
});

test('encrypted tokens are opaque in Redis and binding code is one-time', async () => {
  const redis = new FakeRedis();
  const core = createCore({ redis, encryptionKey: key });
  const { code } = await core.issue(user(42));
  const stored = [...redis.data.entries()].find(([redisKey]) => redisKey.startsWith('cshell:bot:code:'))[1].value;
  assert.equal(stored.includes('refresh-42'), false);
  assert.equal((await core.consume(code, '7654322')).refresh_token, 'refresh-42');
  assert.equal(await core.consume(code, '7654321'), null);
  assert.equal((await core.getSessionForChat('7654322')).id, 42);
});

test('account and chat bindings stay exclusive; unbind deletes encrypted tokens', async () => {
  const redis = new FakeRedis();
  const core = createCore({ redis, encryptionKey: key });
  const first = await core.issue(user(42));
  await core.consume(first.code, '77');
  const second = await core.issue(user(43, 'b@example.test'));
  await core.consume(second.code, '78');
  assert.equal((await core.getSessionForUser('42')).id, 42);
  assert.equal((await core.getSessionForChat('77')).id, 42);
  assert.equal((await core.getSessionForChat('78')).id, 43);
  assert.equal(await core.unbindChat('78'), true);
  assert.equal(await core.getSessionForUser('43'), null);
  assert.equal(await core.getSessionForChat('78'), null);
});

test('absolute expiry is 72 hours and token rotation preserves it', async () => {
  let time = 1_000_000;
  const redis = new FakeRedis();
  const core = createCore({ redis, encryptionKey: key, now: () => time });
  const { code } = await core.issue(user(5));
  await core.consume(code, '5');
  const first = await core.getSessionForChat('5');
  const expiresAt = first.expires_at;
  assert.equal(expiresAt - time, 72 * 3600_000);
  time += 3600_000;
  assert.equal(await core.updateTokens(5, { access_token: 'rotated-access', refresh_token: 'rotated-refresh' }), true);
  const updated = await core.getSessionForChat('5');
  assert.equal(updated.refresh_token, 'rotated-refresh');
  assert.equal(updated.expires_at, expiresAt);
  time = expiresAt + 1;
  assert.equal(await core.getSessionForChat('5'), null);
  assert.equal(await core.getSessionForUser('5'), null);
});

test('encrypted vault rejects wrong keys and validates encryption key size', async () => {
  const redis = new FakeRedis();
  const core = createCore({ redis, encryptionKey: key });
  const { code } = await core.issue(user(6));
  await core.consume(code, '6');
  assert.throws(() => createCore({ redis, encryptionKey: Buffer.alloc(16) }));
  const other = createCore({ redis, encryptionKey: Buffer.alloc(32, 8) });
  await assert.rejects(() => other.getSessionForChat('6'));
});


async function getIntegrationRedis() {
  if (process.env.BOT_TEST_REDIS_URL) return new Redis(process.env.BOT_TEST_REDIS_URL);
  if (!redisRuntimePromise) redisRuntimePromise = (async () => {
    const engine = ['docker', 'podman'].find(candidate => spawnSync(candidate, ['info'], { stdio: 'ignore' }).status === 0);
    if (!engine) return null;
    const started = spawnSync(engine, ['run', '-d', '-p', '127.0.0.1::6379', 'docker.io/library/redis:7-alpine'], { encoding: 'utf8' });
    if (started.status !== 0) throw new Error(`unable to start Redis test container: ${started.stderr}`);
    redisContainerId = started.stdout.trim();
    redisContainerEngine = engine;
    if (!redisCleanupRegistered) { redisCleanupRegistered = true; process.once('exit', () => { if (redisContainerEngine && redisContainerId) spawnSync(redisContainerEngine, ['rm', '-f', redisContainerId], { stdio: 'ignore' }); }); }
    for (let attempt = 0; attempt < 40; attempt++) {
      const result = spawnSync(engine, ['port', redisContainerId, '6379/tcp'], { encoding: 'utf8' });
      if (result.status === 0 && result.stdout.trim()) {
        const port = result.stdout.trim().split(':').at(-1);
        redisRuntime = `redis://127.0.0.1:${port}`;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!redisRuntime) throw new Error('Redis container did not publish a port');
    return redisRuntime;
  })();
  const endpoint = await redisRuntimePromise;
  return endpoint ? new Redis(endpoint) : null;
}

test('real Redis executes atomic binding scripts and preserves absolute session TTL', async t => {
  const redis = await getIntegrationRedis();
  if (!redis) return t.skip('BOT_TEST_REDIS_URL not set and no Docker/Podman daemon available');
  t.after(async () => { await redis.quit().catch(() => {}); });
  integrationRedisUrl = redis.options.host ? `redis://${redis.options.host}:${redis.options.port}` : process.env.BOT_TEST_REDIS_URL;
  await redis.flushdb();
  const core = createCore({ redis, encryptionKey: key, codeTtl: 30, sessionTtl: 60 });
  const first = await core.issue(user(701));
  const second = await core.issue(user(702, 'b@example.test'));
  const [boundA, boundB] = await Promise.all([core.consume(first.code, '9001'), core.consume(second.code, '9001')]);
  assert.equal([boundA, boundB].filter(Boolean).length, 1);
  const winner = boundA ? 701 : 702;
  const chat = '9001';
  assert.equal((await core.getSessionForChat(chat)).id, winner);
  const before = await redis.ttl(`cshell:bot:session:${winner}`);
  assert.ok(before > 0 && before <= 60);
  assert.equal(await core.updateTokens(winner, { access_token: 'rotated', refresh_token: 'rotated-refresh' }), true);
  const after = await redis.ttl(`cshell:bot:session:${winner}`);
  assert.ok(after <= before && after > 0);
  assert.equal(await core.unbindChat(chat), true);
  assert.equal(await redis.exists(`cshell:bot:session:${winner}`, `cshell:bot:user-chat:${winner}`, `cshell:bot:chat-user:${chat}`), 0);
});


test('Bot authenticates bind requests and handles account, refresh, and unbind updates', async () => {
  const redis = new FakeRedis();
  const calls = [];
  const sent = [];
  const actualRedis = new Redis(process.env.BOT_TEST_REDIS_URL || redisRuntime, { retryStrategy: () => null });
  actualRedis.on('error', () => {});
  await actualRedis.flushdb();
  const sessions = new Map([
    ['a@example.test', { access_token: 'a-access', refresh_token: 'a-refresh', user: { id: 801 } }],
    ['b@example.test', { access_token: 'b-access', refresh_token: 'b-refresh', user: { id: 802 } }],
  ]);
  const fetchImpl = async (url, options = {}) => {
    const path = new URL(url).pathname;
    const body = options.body ? JSON.parse(options.body) : null;
    calls.push({ path, body, authorization: options.headers?.authorization });
    let data;
    if (path === '/api/v1/auth/login') data = sessions.get(body.email);
    else if (path === '/api/v1/auth/refresh') data = { access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 };
    else if (path === '/api/v1/user/profile') {
      const token = options.headers?.authorization?.slice(7);
      const id = token === 'b-access' ? 802 : token === 'rotated-access' ? 801 : 801;
      data = { id, email: id === 802 ? 'b@example.test' : 'a@example.test', balance: 10, role: 'user' };
    } else throw new Error(`unexpected endpoint ${path}`);
    return new Response(JSON.stringify({ code: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const env = { BOT_INTERNAL_AUTH_TOKEN: 'test-internal-token-at-least-32-characters', BOT_TOKEN_ENCRYPTION_KEY: key.toString('base64'), SUB2API_API_BASE_URL: 'http://sub2api.test' };
  const bot = createBot({ env, redis: actualRedis, fetchImpl, telegramTransport: async (method, body) => { if (method === 'sendMessage') sent.push(body); return { ok: true, result: [] }; }, listen: false });
  try {
    const server = bot.server;
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const payload = { sub2api_user_id: 801, email: 'a@example.test', password: 'once-only-secret' };
    const denied = await fetch(`${base}/v1/bindings/code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(denied.status, 401);
    const bound = await fetch(`${base}/v1/bindings/code`, { method: 'POST', headers: { authorization: `Bearer ${env.BOT_INTERNAL_AUTH_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    assert.equal(bound.status, 201);
    const { code } = await bound.json();
    await bot.handleUpdate({ message: { chat: { id: 444 }, text: `/start ${code}` } });
    await bot.handleUpdate({ message: { chat: { id: 444 }, text: '/account' } });
    assert.ok(sent.at(-1).text.includes('Email: a@example.test'));
    assert.ok(calls.every(call => !call.path.includes('/admin/')));
    assert.ok(calls.some(call => call.path === '/api/v1/auth/login' && call.body.password === 'once-only-secret'));
    await bot.handleUpdate({ message: { chat: { id: 444 }, text: '/unbind' } });
    assert.equal(await actualRedis.get('cshell:bot:session:801'), null);
  } finally { await bot.stop(); await actualRedis.quit(); }
});
