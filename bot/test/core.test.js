import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import Redis from 'ioredis';
import { createCore } from '../src/core.js';
import { createBot } from '../src/index.js';

const redisUrl = process.env.BOT_TEST_REDIS_URL;
const encryptionKey = Buffer.alloc(32, 7);
const user = (id, email = `${id}@example.test`) => ({
  id,
  email,
  access_token: `access-${id}`,
  refresh_token: `refresh-${id}`,
  access_expires_at: Date.now() + 3600_000,
});

async function removeNamespace(redis, prefix) {
  let cursor = '0';
  do {
    const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
    if (keys.length) await redis.del(...keys);
    cursor = next;
  } while (cursor !== '0');
}

async function withCore(run, options = {}) {
  if (!redisUrl) throw new Error('BOT_TEST_REDIS_URL must point to a private disposable Redis instance');
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 2, enableReadyCheck: true });
  const keyPrefix = `cshell:bot:test:${process.pid}:${randomUUID()}:`;
  try {
    await redis.ping();
    const core = createCore({ ...options, redis, encryptionKey, keyPrefix });
    await run({ redis, core, keyPrefix });
  } finally {
    await removeNamespace(redis, keyPrefix).catch(() => {});
    await redis.quit().catch(() => {});
  }
}

test('codes are opaque, one-time, and redeemable only by the selected chat', async () => {
  await withCore(async ({ redis, core, keyPrefix }) => {
    const { code } = await core.issue(user(42), '7654322');
    const codeKey = (await redis.keys(`${keyPrefix}code:*`))[0];
    assert.ok(codeKey);
    assert.equal(codeKey.includes(code), false, 'Redis key must contain only the code digest');
    const encrypted = await redis.get(codeKey);
    assert.ok(encrypted);
    assert.equal(encrypted.includes('access-42'), false);
    assert.equal(encrypted.includes('refresh-42'), false);
    assert.equal(await core.consume(code, '7654323'), null);
    assert.ok(await redis.get(codeKey), 'wrong-chat attempt must not consume the code');

    const bound = await core.consume(code, '7654322');
    assert.equal(bound.id, 42);
    assert.equal(bound.refresh_token, 'refresh-42');
    assert.equal(bound.chat_id, '7654322');
    assert.equal(await core.consume(code, '7654322'), null, 'code must be consumed exactly once');
    assert.equal((await core.getSessionForChat('7654322')).id, 42);
  });
});

test('accounts and chats are exclusive; stale unbind cannot delete a replacement', async () => {
  await withCore(async ({ redis, core, keyPrefix }) => {
    const first = await core.issue(user(42), '77');
    await assert.rejects(core.issue(user(43), '77'), error => error.status === 409, 'pending chat must be exclusive');
    const bound = await core.consume(first.code, '77');
    await assert.rejects(core.issue(user(42), '88'), error => error.status === 409, 'account must be exclusive');
    await assert.rejects(core.issue(user(43), '77'), error => error.status === 409, 'bound chat must be exclusive');
    assert.equal(await core.unbindChat('77', 43), false);
    assert.equal(await core.unbindChat('77', 42, 'stale-refresh'), false);
    assert.equal((await core.getSessionForChat('77')).id, 42);

    assert.equal(await core.unbindChat('77', 42, bound.refresh_token), true);
    assert.equal(await redis.exists(`${keyPrefix}session:42`, `${keyPrefix}user-chat:42`, `${keyPrefix}chat-user:77`), 0);
    const next = await core.issue(user(42), '88');
    assert.equal((await core.consume(next.code, '88')).id, 42);
  });
});

test('one absolute expiry is shared by session and mappings and survives token rotation', async () => {
  let now = Date.now();
  await withCore(async ({ redis, core, keyPrefix }) => {
    const issued = await core.issue(user(5), '55');
    await core.consume(issued.code, '55');
    const sessionKey = `${keyPrefix}session:5`;
    const userChatKey = `${keyPrefix}user-chat:5`;
    const chatUserKey = `${keyPrefix}chat-user:55`;
    const expiresAt = await redis.pexpiretime(sessionKey);
    assert.equal(expiresAt, now + 72 * 3600_000);
    assert.equal(await redis.pexpiretime(userChatKey), expiresAt);
    assert.equal(await redis.pexpiretime(chatUserKey), expiresAt);

    now += 60_000;
    assert.equal(await core.updateTokens(5, { access_token: 'rotated-access', refresh_token: 'rotated-refresh' }), true);
    assert.equal((await core.getSessionForChat('55')).refresh_token, 'rotated-refresh');
    assert.equal(await redis.pexpiretime(sessionKey), expiresAt);
    assert.equal(await redis.pexpiretime(userChatKey), expiresAt);
    assert.equal(await redis.pexpiretime(chatUserKey), expiresAt);

    now = expiresAt;
    assert.equal(await core.getSessionForChat('55'), null);
    assert.equal(await redis.exists(sessionKey, userChatKey, chatUserKey), 0);
  }, { now: () => now });
});

test('token rotations use atomic compare-and-set and reject wrong vault keys', async () => {
  await withCore(async ({ redis, core, keyPrefix }) => {
    const issued = await core.issue(user(6), '66');
    await core.consume(issued.code, '66');
    const sessionKey = `${keyPrefix}session:6`;
    let reads = 0;
    let releaseReads;
    const bothRead = new Promise(resolve => { releaseReads = resolve; });
    const racingRedis = {
      get: async key => {
        const value = await redis.get(key);
        if (key === sessionKey) {
          reads += 1;
          if (reads === 2) releaseReads();
          await bothRead;
        }
        return value;
      },
      eval: (...args) => redis.eval(...args),
    };
    const racingCore = createCore({ redis: racingRedis, encryptionKey, keyPrefix });
    const results = await Promise.all([
      racingCore.updateTokens(6, { access_token: 'access-a', refresh_token: 'refresh-a' }),
      racingCore.updateTokens(6, { access_token: 'access-b', refresh_token: 'refresh-b' }),
    ]);
    assert.equal(results.filter(Boolean).length, 1, 'only one concurrent rotation may win the ciphertext CAS');
    const other = createCore({ redis, encryptionKey: Buffer.alloc(32, 8), keyPrefix });
    await assert.rejects(() => other.getSessionForChat('66'));
    assert.ok(await redis.get(`${keyPrefix}session:6`));
  });
});

test('Bot relay authenticates, binds a private chat, and limits account queries to its session', async () => {
  await withCore(async ({ redis, keyPrefix }) => {
    const calls = [];
    const sent = [];
    const fetchImpl = async (url, options = {}) => {
      const path = new URL(url).pathname;
      const body = options.body ? JSON.parse(options.body) : null;
      calls.push({ path, body, authorization: options.headers?.authorization });
      let data;
      if (path === '/api/v1/auth/login') {
        const id = body.email === 'b@example.test' ? 802 : 801;
        data = { access_token: `login-access-${id}`, refresh_token: `login-refresh-${id}`, expires_in: id === 801 ? -1 : 3600 };
      } else if (path === '/api/v1/auth/refresh') {
        const id = Number(body.refresh_token.match(/\d+$/)?.[0]);
        data = { access_token: `refresh-access-${id}`, refresh_token: `refresh-refresh-${id}`, expires_in: 3600 };
      } else if (path === '/api/v1/user/profile') {
        const id = Number(options.headers?.authorization?.match(/access-(\d+)$/)?.[1]);
        if (id !== 801 && id !== 802) throw new Error('unexpected profile token');
        data = { id, email: id === 801 ? 'a@example.test' : 'b@example.test', balance: id === 801 ? 10 : 20, role: 'user' };
      } else throw new Error(`unexpected endpoint ${path}`);
      return new Response(JSON.stringify({ code: 0, data }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const internalToken = 'test-internal-token-at-least-32-characters';
    const env = {
      BOT_INTERNAL_AUTH_TOKEN: internalToken,
      BOT_TOKEN_ENCRYPTION_KEY: encryptionKey.toString('base64'),
      SUB2API_API_BASE_URL: 'http://sub2api.test',
      BOT_HTTP_PORT: '0',
      BOT_HTTP_HOST: '127.0.0.1',
    };
    const bot = createBot({
      env,
      redis,
      keyPrefix,
      fetchImpl,
      telegramTransport: async (method, body) => { if (method === 'sendMessage') sent.push(body); return { ok: true, result: [] }; },
      listen: false,
    });
    try {
      await new Promise((resolve, reject) => {
        bot.server.once('error', reject);
        bot.server.listen(0, '127.0.0.1', resolve);
      });
      const base = `http://127.0.0.1:${bot.server.address().port}`;
      const payload = { sub2api_user_id: 801, email: 'a@example.test', password: 'once-only-secret', telegram_chat_id: '444' };
      const denied = await fetch(`${base}/v1/bindings/code`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
      assert.equal(denied.status, 401);
      assert.equal(calls.length, 0, 'unauthenticated relay must not trigger Sub2API login');
      const invalidChat = await fetch(`${base}/v1/bindings/code`, {
        method: 'POST',
        headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
        body: JSON.stringify({ ...payload, telegram_chat_id: '0444' }),
      });
      assert.equal(invalidChat.status, 400);
      assert.equal(calls.length, 0, 'invalid chat ID must not trigger Sub2API login');

      const bound = await fetch(`${base}/v1/bindings/code`, {
        method: 'POST',
        headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      assert.equal(bound.status, 201);
      assert.equal(bound.headers.get('cache-control'), 'no-store');
      const issued = await bound.json();
      assert.match(issued.code, /^\d{6}$/);
      assert.equal(issued.expires_in, 600);

      await bot.handleUpdate({ message: { chat: { id: -44, type: 'group' }, text: `/start ${issued.code}` } });
      assert.equal(sent.length, 0, 'group commands must be ignored');
      await bot.handleUpdate({ message: { chat: { id: 444, type: 'private' }, text: '/start' } });
      assert.match(sent.at(-1).text, /444/);
      await bot.handleUpdate({ message: { chat: { id: 444, type: 'private' }, text: `/start ${issued.code}` } });
      assert.equal(sent.at(-1).text, 'Account linked. Use /account to view your account details.');
      await Promise.all([
        bot.handleUpdate({ message: { chat: { id: 444, type: 'private' }, text: '/account' } }),
        bot.handleUpdate({ message: { chat: { id: 444, type: 'private' }, text: '/account' } }),
      ]);
      assert.equal(calls.filter(call => call.path === '/api/v1/auth/refresh').length, 1, 'concurrent account requests share one token refresh');
      assert.equal(sent.filter(message => message.text.includes('Email: a@example.test')).length, 2);

      const secondPayload = { sub2api_user_id: 802, email: 'b@example.test', password: 'second-only-secret', telegram_chat_id: '555' };
      const secondBound = await fetch(`${base}/v1/bindings/code`, {
        method: 'POST',
        headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(secondPayload),
      });
      assert.equal(secondBound.status, 201);
      const secondIssued = await secondBound.json();
      await bot.handleUpdate({ message: { chat: { id: 555, type: 'private' }, text: '/start' } });
      assert.match(sent.at(-1).text, /555/);
      await bot.handleUpdate({ message: { chat: { id: 555, type: 'private' }, text: `/start ${secondIssued.code}` } });
      assert.equal(sent.at(-1).text, 'Account linked. Use /account to view your account details.');
      await bot.handleUpdate({ message: { chat: { id: 555, type: 'private' }, text: '/account' } });
      assert.ok(sent.at(-1).text.includes('Email: b@example.test'));
      await bot.handleUpdate({ message: { chat: { id: 444, type: 'private' }, text: '/account' } });
      assert.ok(sent.at(-1).text.includes('Email: a@example.test'), 'each Telegram chat must remain tied to its own account');

      assert.equal(calls.filter(call => call.path === '/api/v1/auth/login').length, 2);
      assert.ok(calls.some(call => call.path === '/api/v1/auth/login' && call.body.email === 'a@example.test' && call.body.password === 'once-only-secret'));
      assert.ok(calls.some(call => call.path === '/api/v1/auth/login' && call.body.email === 'b@example.test' && call.body.password === 'second-only-secret'));
      assert.equal(calls.filter(call => call.path === '/api/v1/auth/refresh').length, 1);
      assert.ok(calls.some(call => call.path === '/api/v1/user/profile' && call.authorization === 'Bearer login-access-801'));
      assert.ok(calls.some(call => call.path === '/api/v1/user/profile' && call.authorization === 'Bearer refresh-access-801'));
      assert.ok(calls.some(call => call.path === '/api/v1/user/profile' && call.authorization === 'Bearer login-access-802'));
      assert.ok(calls.every(call => !call.path.includes('/admin/')));
      const firstCiphertext = await redis.get(`${keyPrefix}session:801`);
      const secondCiphertext = await redis.get(`${keyPrefix}session:802`);
      assert.ok(firstCiphertext);
      assert.ok(secondCiphertext);
      assert.equal(firstCiphertext.includes('refresh-refresh-801'), false);
      assert.equal(firstCiphertext.includes('once-only-secret'), false);
      assert.equal(secondCiphertext.includes('login-refresh-802'), false);
      assert.equal(secondCiphertext.includes('second-only-secret'), false);

      await bot.handleUpdate({ message: { chat: { id: 444, type: 'private' }, text: '/unbind' } });
      await bot.handleUpdate({ message: { chat: { id: 555, type: 'private' }, text: '/unbind' } });
      assert.equal(await redis.exists(`${keyPrefix}session:801`, `${keyPrefix}user-chat:801`, `${keyPrefix}chat-user:444`, `${keyPrefix}session:802`, `${keyPrefix}user-chat:802`, `${keyPrefix}chat-user:555`), 0);
    } finally {
      if (bot.server.listening) {
        const closed = once(bot.server, 'close');
        await bot.stop();
        await closed;
      } else {
        await bot.stop();
      }
    }
  });
});
