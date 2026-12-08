import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import Redis from 'ioredis';
import { createCore } from '../src/core.js';
import { createBot, createTelegramTransport, parseTelegramJson, telegramTimeoutMs, TELEGRAM_LONG_POLL_TIMEOUT_SECONDS } from '../src/index.js';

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

const internalToken = 'test-internal-token-at-least-32-characters';
const profileMeta = {
  1002: { status: 'disabled', role: 'admin' },
};

function sub2apiFetch() {
  return async (url, options = {}) => {
    const path = new URL(String(url)).pathname;
    if (path !== '/api/v1/user/profile') throw new Error(`unexpected endpoint ${path}`);
    const token = options.headers?.authorization?.replace(/^Bearer\s+/, '');
    const id = Number(token?.match(/access-(\d+)$/)?.[1]);
    const meta = profileMeta[id] || { status: 'active', role: 'user' };
    return new Response(JSON.stringify({
      code: 0,
      data: { id, email: `${id}@example.test`, balance: id, status: meta.status, role: meta.role },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

async function withBot(run, { env: extraEnv = {}, fetchImpl = sub2apiFetch() } = {}) {
  await withCore(async ({ redis, core, keyPrefix }) => {
    const sends = [];
    const acks = [];
    const calls = [];
    const events = [];
    const telegramTransport = async (method, body) => {
      events.push({ kind: 'telegram', method, body });
      if (method === 'sendMessage') sends.push(body);
      else if (method === 'answerCallbackQuery') acks.push(body);
      return { ok: true, result: [] };
    };
    const wrappedFetch = async (url, options = {}) => {
      const path = new URL(String(url)).pathname;
      calls.push({ path, authorization: options.headers?.authorization });
      events.push({ kind: 'upstream', path });
      return fetchImpl(url, options);
    };
    const bot = createBot({
      env: {
        BOT_INTERNAL_AUTH_TOKEN: internalToken,
        BOT_TOKEN_ENCRYPTION_KEY: encryptionKey.toString('base64'),
        SUB2API_API_BASE_URL: 'http://sub2api.test',
        BOT_HTTP_PORT: '0',
        BOT_HTTP_HOST: '127.0.0.1',
        ...extraEnv,
      },
      redis,
      keyPrefix,
      telegramTransport,
      fetchImpl: wrappedFetch,
      listen: false,
    });
    try {
      await run({ bot, redis, core, keyPrefix, sends, acks, calls, events });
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
}

// Fixtures are built as raw JSON text and parsed through the same lossless
// ingress parser as the real Telegram transport, so exact chat/from IDs are
// never rounded by Number(chatId). Inserting IDs as raw decimal text keeps
// values above Number.MAX_SAFE_INTEGER exact, just like Telegram's wire form.
const telegramIdText = value => {
  const text = String(value);
  assert.match(text, /^-?[1-9][0-9]*$|^-?0$/, 'fixture IDs must be raw decimal text');
  return text;
};

const messageUpdate = (chatId, text, languageCode) => parseTelegramJson(`{
  "message": {
    "chat": { "id": ${telegramIdText(chatId)}, "type": "private" },
    ${languageCode ? `"from": { "id": ${telegramIdText(chatId)}, "language_code": ${JSON.stringify(languageCode)} },` : ''}
    "text": ${JSON.stringify(text)}
  }
}`);

const callbackUpdate = (chatId, data, { fromId = chatId, languageCode, chatType = 'private', callbackId = `cb-${randomUUID()}` } = {}) => parseTelegramJson(`{
  "callback_query": {
    "id": ${JSON.stringify(callbackId)},
    "from": { "id": ${telegramIdText(fromId)}${languageCode ? `, "language_code": ${JSON.stringify(languageCode)}` : ''} },
    "message": { "chat": { "id": ${telegramIdText(chatId)}, "type": ${JSON.stringify(chatType)} } },
    "data": ${JSON.stringify(data)}
  }
}`);

async function bindChat({ core, bot }, chatId, userId, languageCode) {
  const { code } = await core.issue(user(userId), String(chatId));
  await bot.handleUpdate(messageUpdate(chatId, `/start ${code}`, languageCode));
  return code;
}

async function bindExpired({ core, bot }, chatId, userId, languageCode) {
  const { code } = await core.issue({ ...user(userId), access_expires_at: Date.now() - 1000 }, String(chatId));
  await bot.handleUpdate(messageUpdate(chatId, `/start ${code}`, languageCode));
  return code;
}

const jsonResponse = (data, { status = 200, code = 0 } = {}) => new Response(
  JSON.stringify({ code, data }),
  { status, headers: { 'content-type': 'application/json' } },
);

const profileFor = id => ({ id, email: `${id}@example.test`, balance: id, status: 'active', role: 'user' });
const tokensFor = id => ({ access_token: `refresh-access-${id}`, refresh_token: `refresh-refresh-${id}`, expires_in: 3600 });

function transientFailure(mode) {
  if (mode === 'network') throw new TypeError('network unavailable');
  if (mode === 'timeout') throw new DOMException('timed out', 'TimeoutError');
  if (mode === '503') return new Response('upstream unavailable', { status: 503 });
  if (mode === 'envelope') return jsonResponse(null, { code: 'REFRESH_TOKEN_INVALID' });
  if (mode === 'malformed') return jsonResponse(null, { code: 0 });
  throw new Error(`unknown transient mode ${mode}`);
}

const callbackData = (message, prefix) => message?.reply_markup?.inline_keyboard?.flat().find(button => button.callback_data?.startsWith(prefix))?.callback_data;
const buttonTexts = message => message?.reply_markup?.inline_keyboard?.flat().map(button => button.text) ?? [];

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

test('conditional unbind rejects a replaced session but accepts token rotation', async () => {
  const now = Date.now();
  await withCore(async ({ core }) => {
    const first = await core.issue(user(42), '77');
    const firstBound = await core.consume(first.code, '77');
    assert.equal(await core.unbindChat('77', 42, undefined, firstBound.binding_id), true);
    const replacement = await core.issue(user(42), '77');
    const replacementBound = await core.consume(replacement.code, '77');
    assert.equal(replacementBound.expires_at, firstBound.expires_at);
    assert.equal(await core.unbindChat('77', 42, undefined, firstBound.binding_id), false, 'a stale prompt must not delete a replacement session');
    assert.equal((await core.getSessionForChat('77')).binding_id, replacementBound.binding_id);
    assert.equal(await core.updateTokens(42, { access_token: 'rotated-access', refresh_token: 'rotated-refresh' }), true);
    assert.equal(await core.unbindChat('77', 42, undefined, replacementBound.binding_id), true, 'token rotation must not defeat the conditional unbind');
    assert.equal(await core.getSessionForChat('77'), null);
  }, { now: () => now });
});

test('a pending code issued before binding IDs still supports conditional unlink after rotation', async () => {
  await withCore(async ({ redis, core, keyPrefix }) => {
    const { code } = await core.issue(user(42), '77');
    const [codeKey] = await redis.keys(`${keyPrefix}code:*`);
    const legacy = { ...user(42), telegram_chat_id: '77', expires_at: Date.now() + 3600_000 };
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(legacy)), cipher.final()]);
    await redis.set(codeKey, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url'), 'KEEPTTL');

    const bound = await core.consume(code, '77');
    assert.ok(bound.binding_id);
    assert.equal(await core.updateTokens(42, { access_token: 'rotated', refresh_token: 'rotated-refresh', binding_id: 'untrusted' }), true);
    assert.equal(await core.unbindChat('77', 42, undefined, bound.binding_id), true);
    assert.equal(await core.getSessionForChat('77'), null);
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

test('Bot relay maps login failures and rejects TOTP/incomplete responses before profile', async () => {
  await withCore(async ({ redis, keyPrefix }) => {
    let loginMode = 401
    let profileMismatch = false
    let loginCalls = 0
    let profileCalls = 0
    let captchaReason = ''
    const captchaReasons = [
      'TURNSTILE_VERIFICATION_FAILED',
      'TENCENT_CAPTCHA_VERIFICATION_FAILED',
      'ALIYUN_CAPTCHA_VERIFICATION_FAILED',
    ]
    const responseTexts = []
    const ok = (data, status = 200) => new Response(JSON.stringify({ code: 0, data }), { status, headers: { 'content-type': 'application/json' } })
    const fetchImpl = async (url) => {
      const path = new URL(url).pathname
      if (path === '/api/v1/auth/login') {
        loginCalls += 1
        if (loginMode === 401) return new Response(JSON.stringify({ code: 401, reason: 'INVALID_CREDENTIALS', message: 'invalid email or password' }), { status: 401, headers: { 'content-type': 'application/json' } })
        if (loginMode === 403) return new Response(JSON.stringify({ code: 403, reason: 'USER_NOT_ACTIVE', message: 'user is not active' }), { status: 403, headers: { 'content-type': 'application/json' } })
        if (loginMode === 429) return new Response(JSON.stringify({ code: 429, reason: 'RATE_LIMITED', message: 'too many attempts' }), { status: 429, headers: { 'content-type': 'application/json' } })
        if (loginMode === 503) return new Response('upstream unavailable', { status: 503 })
        if (loginMode === 'captcha') return new Response(JSON.stringify({ code: 400, reason: captchaReason, message: 'captcha raw detail' }), { status: 400, headers: { 'content-type': 'application/json' } })
        if (loginMode === 'unrelated400') return new Response(JSON.stringify({ code: 400, reason: 'INVALID_REQUEST', message: 'unrelated raw detail' }), { status: 400, headers: { 'content-type': 'application/json' } })
        if (loginMode === 'two_factor') return ok({ requires_2fa: true, temp_token: 'totp-temp-token', user_email_masked: 'p***@example.test' })
        if (loginMode === 'incomplete') return ok({ requires_2fa: false, access_token: 'partial-access' })
        return ok({ access_token: 'login-access-901', refresh_token: 'login-refresh-901', expires_in: 3600 })
      }
      if (path === '/api/v1/user/profile') {
        profileCalls += 1
        const id = profileMismatch ? 9999 : 901
        return ok({ id, email: 'person@example.test', status: 'active', role: 'user' })
      }
      throw new Error(`unexpected endpoint ${path}`)
    }
    const internalToken = 'test-internal-token-at-least-32-characters'
    const bot = createBot({
      env: {
        BOT_INTERNAL_AUTH_TOKEN: internalToken,
        BOT_TOKEN_ENCRYPTION_KEY: encryptionKey.toString('base64'),
        SUB2API_API_BASE_URL: 'http://sub2api.test',
        BOT_HTTP_PORT: '0',
        BOT_HTTP_HOST: '127.0.0.1',
      },
      redis,
      keyPrefix,
      fetchImpl,
      telegramTransport: async () => ({ ok: true, result: [] }),
      listen: false,
    })
    try {
      await new Promise((resolve, reject) => {
        bot.server.once('error', reject)
        bot.server.listen(0, '127.0.0.1', resolve)
      })
      const base = `http://127.0.0.1:${bot.server.address().port}`
      const payload = { sub2api_user_id: 901, email: 'person@example.test', password: 'login-password-only', telegram_chat_id: '9001' }
      const post = async () => {
        const response = await fetch(`${base}/v1/bindings/code`, {
          method: 'POST',
          headers: { authorization: `Bearer ${internalToken}`, 'content-type': 'application/json' },
          body: JSON.stringify(payload),
        })
        const text = await response.text()
        responseTexts.push(text)
        return { status: response.status, text }
      }
      const keys = () => redis.keys(`${keyPrefix}*`)
      assert.equal((await keys()).length, 0)

      loginMode = 401
      const rejected = await post()
      assert.equal(rejected.status, 422)
      assert.deepEqual(JSON.parse(rejected.text), { error: 'invalid_credentials' })
      assert.equal((await keys()).length, 0, 'a rejected login must not create a pending binding')

      loginMode = 403
      const restricted = await post()
      assert.equal(restricted.status, 422)
      assert.deepEqual(JSON.parse(restricted.text), { error: 'login_rejected' })
      assert.equal((await keys()).length, 0, 'a login restriction must not create a pending binding')

      loginMode = 429
      const limited = await post()
      assert.equal(limited.status, 429)
      assert.deepEqual(JSON.parse(limited.text), { error: 'rate_limited' })
      assert.equal((await keys()).length, 0, 'rate limiting must not create a pending binding')

      loginMode = 503
      const unavailable = await post()
      assert.equal(unavailable.status, 500)
      assert.deepEqual(JSON.parse(unavailable.text), { error: 'internal_error' })
      assert.equal((await keys()).length, 0, 'upstream 5xx must not be relabelled as a credential failure')

      for (const reason of captchaReasons) {
        loginMode = 'captcha'
        captchaReason = reason
        const captcha = await post()
        assert.equal(captcha.status, 422, `${reason} must be relayed as captcha_required`)
        assert.deepEqual(JSON.parse(captcha.text), { error: 'captcha_required' })
        assert.equal(profileCalls, 0, `${reason} must not call the profile endpoint`)
        assert.equal((await keys()).length, 0, `${reason} must not create a pending binding`)
        assert.equal(captcha.text.includes(reason) || captcha.text.includes('captcha raw detail'), false, `${reason} must not echo its reason or message`)
      }

      loginMode = 'unrelated400'
      const unrelated = await post()
      assert.equal(unrelated.status, 500)
      assert.deepEqual(JSON.parse(unrelated.text), { error: 'internal_error' })
      assert.equal(unrelated.text.includes('captcha_required'), false, 'unrelated login 400 must not be mislabelled as captcha')
      assert.equal(unrelated.text.includes('INVALID_REQUEST') || unrelated.text.includes('unrelated raw detail'), false, 'unrelated login 400 must not echo its reason or message')
      assert.equal(profileCalls, 0, 'unrelated login 400 must not call the profile endpoint')
      assert.equal((await keys()).length, 0, 'unrelated login 400 must not create a pending binding')

      loginMode = 'two_factor'
      const challenge = await post()
      assert.equal(challenge.status, 422)
      assert.deepEqual(JSON.parse(challenge.text), { error: 'two_factor_required' })
      assert.equal(profileCalls, 0, 'TOTP challenge must not call the profile endpoint')
      assert.equal((await keys()).length, 0, 'TOTP challenge must not create a pending binding')
      assert.equal(challenge.text.includes('totp-temp-token') || challenge.text.includes('p***@example.test'), false, 'TOTP challenge must not echo its temporary token or masked email')

      loginMode = 'incomplete'
      const incomplete = await post()
      assert.equal(incomplete.status, 500)
      assert.deepEqual(JSON.parse(incomplete.text), { error: 'internal_error' })
      assert.equal(incomplete.text.includes('two_factor_required'), false, 'incomplete non-challenge must not be mislabelled as 2FA')
      assert.equal(profileCalls, 0, 'incomplete login must not call the profile endpoint')
      assert.equal((await keys()).length, 0, 'incomplete login must not create a pending binding')
      assert.equal(incomplete.text.includes('partial-access'), false, 'incomplete login must not echo its partial token')

      loginMode = 200
      profileMismatch = true
      const mismatch = await post()
      assert.equal(mismatch.status, 403, 'verified profile identity mismatch must remain fail-closed and unchanged')
      assert.equal(mismatch.text.includes('invalid_credentials'), false)
      assert.equal(mismatch.text.includes('login_rejected'), false)
      assert.equal((await keys()).length, 0, 'identity mismatch must not create a pending binding')
      assert.equal(profileCalls, 1)

      profileMismatch = false
      const accepted = await post()
      assert.equal(accepted.status, 201)
      const issued = JSON.parse(accepted.text)
      assert.match(issued.code, /^\d{6}$/)
      assert.equal((await keys()).length > 0, true, 'a successful retry must issue a code')
      assert.equal(await redis.get(`${keyPrefix}chat-user:9001`), null)
      assert.equal(profileCalls, 2)
      assert.equal(loginCalls, 12)
      assert.equal(responseTexts.some((text) => text.includes('invalid email or password') || text.includes('user is not active') || text.includes('too many attempts') || text.includes('login-password-only') || text.includes('totp-temp-token') || text.includes('partial-access') || text.includes('p***@example.test') || captchaReasons.some((reason) => text.includes(reason)) || text.includes('captcha raw detail') || text.includes('INVALID_REQUEST') || text.includes('unrelated raw detail')), false, 'relay must not echo upstream detail, challenge/temporary tokens, reasons, or the submitted password')
    } finally {
      if (bot.server.listening) {
        const closed = once(bot.server, 'close')
        await bot.stop()
        await closed
      } else {
        await bot.stop()
      }
    }
  })
})

test('Telegram HTTP transport posts JSON with a long-poll deadline derived from the 25 second timeout', async () => {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), options, body: options.body ? JSON.parse(options.body) : null });
    return new Response(JSON.stringify({ ok: true, result: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const transport = createTelegramTransport({ botToken: '123:secret', fetchImpl });
  await transport('getUpdates', { offset: 7, timeout: TELEGRAM_LONG_POLL_TIMEOUT_SECONDS, allowed_updates: ['message', 'callback_query'] });
  await transport('sendMessage', { chat_id: '42', text: 'hi', reply_markup: { inline_keyboard: [[{ text: 'Account', callback_data: 'ac:42' }]] } });
  await transport('answerCallbackQuery', { callback_query_id: 'cb-1' });

  assert.equal(calls[0].url, 'https://api.telegram.org/bot123:secret/getUpdates');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].body, { offset: 7, timeout: 25, allowed_updates: ['message', 'callback_query'] });
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  assert.equal(calls[0].options.signal.aborted, false);
  assert.equal(TELEGRAM_LONG_POLL_TIMEOUT_SECONDS, 25);
  assert.equal(telegramTimeoutMs('getUpdates'), 35_000);
  assert.ok(telegramTimeoutMs('getUpdates') > calls[0].body.timeout * 1000, 'HTTP deadline must exceed the long-poll hold');
  assert.equal(telegramTimeoutMs('sendMessage'), 15_000);
  assert.equal(telegramTimeoutMs('answerCallbackQuery'), 15_000);
  assert.deepEqual(calls[1].body, {
    chat_id: '42',
    text: 'hi',
    reply_markup: { inline_keyboard: [[{ text: 'Account', callback_data: 'ac:42' }]] },
  });
  assert.deepEqual(calls[2].body, { callback_query_id: 'cb-1' });
  assert.equal(calls.length, 3);
});

test('unbound and linked private chats show commands, keyboards, and account details', async () => {
  await withBot(async ({ bot, core, sends, acks, events }) => {
    const unbound = 'Your Telegram chat ID is 900. Enter it in Cshell Profile to link this private chat.';
    await bot.handleUpdate(messageUpdate('900', '/start'));
    assert.equal(sends.at(-1).text, unbound);
    assert.equal(sends.at(-1).reply_markup, undefined);
    await bot.handleUpdate(messageUpdate('900', '/menu'));
    assert.equal(sends.at(-1).text, unbound, 'unlinked /menu must show the chat ID and binding instructions');
    await bot.handleUpdate(messageUpdate('900', '/account'));
    assert.equal(sends.at(-1).text, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
    await bot.handleUpdate(messageUpdate('900', '/unbind'));
    assert.equal(sends.at(-1).text, 'No linked account.');

    await bindChat({ core, bot }, '900', 1001);
    assert.equal(sends.at(-1).text, 'Account linked. Use /account to view your account details.');
    assert.deepEqual(buttonTexts(sends.at(-1)), ['Account', 'Unlink']);
    assert.equal(callbackData(sends.at(-1), 'ac:'), 'ac:900');
    assert.equal(callbackData(sends.at(-1), 'ul:'), 'ul:900');

    await bot.handleUpdate(messageUpdate('900', '/start'));
    assert.equal(sends.at(-1).text, 'Account linked. Use /menu to choose an account action.');
    assert.deepEqual(buttonTexts(sends.at(-1)), ['Account', 'Unlink']);
    await bot.handleUpdate(messageUpdate('900', '/menu'));
    assert.equal(sends.at(-1).text, 'Choose an account action.');
    assert.deepEqual(buttonTexts(sends.at(-1)), ['Account', 'Unlink']);

    await bot.handleUpdate(messageUpdate('900', '/account'));
    assert.equal(sends.at(-1).text, 'Account\nID: 1001\nEmail: 1001@example.test\nStatus: active\nBalance: 1001\nRole: user');

    const eventStart = events.length;
    const ackStart = acks.length;
    const accountCallback = callbackUpdate('900', 'ac:900', { languageCode: 'en' });
    await bot.handleUpdate(accountCallback);
    assert.equal(acks.length, ackStart + 1);
    assert.equal(acks.at(-1).callback_query_id, accountCallback.callback_query.id);
    assert.match(sends.at(-1).text, /Email: 1001@example.test/);
    const segment = events.slice(eventStart);
    assert.equal(segment[0].method, 'answerCallbackQuery', 'callback must be acknowledged before upstream work');
    assert.ok(segment.some(event => event.kind === 'upstream' && event.path === '/api/v1/user/profile'));
  });
});

test('Russian locales, English fallback, and callback locale do not depend on the previous menu', async () => {
  await withBot(async ({ bot, core, sends }) => {
    const russianUnbound = 'Ваш Telegram chat ID: 901. Укажите его в профиле Cshell, чтобы привязать этот личный чат.';
    await bot.handleUpdate(messageUpdate('901', '/start', 'ru'));
    assert.equal(sends.at(-1).text, russianUnbound);
    await bot.handleUpdate(messageUpdate('901', '/start', 'RU-ru'));
    assert.equal(sends.at(-1).text, russianUnbound, 'Russian primary subtag must be case-insensitive');
    await bot.handleUpdate(messageUpdate('901', '/start', 'de'));
    assert.equal(sends.at(-1).text, 'Your Telegram chat ID is 901. Enter it in Cshell Profile to link this private chat.');
    await bot.handleUpdate(messageUpdate('901', '/start'));
    assert.equal(sends.at(-1).text, 'Your Telegram chat ID is 901. Enter it in Cshell Profile to link this private chat.', 'missing locale must fall back to English');

    await bindChat({ core, bot }, '901', 1002, 'ru');
    assert.equal(sends.at(-1).text, 'Аккаунт привязан. Используйте /account, чтобы просмотреть данные аккаунта.');
    assert.deepEqual(buttonTexts(sends.at(-1)), ['Аккаунт', 'Отвязать']);
    await bot.handleUpdate(messageUpdate('901', '/menu', 'ru'));
    assert.equal(sends.at(-1).text, 'Выберите действие с аккаунтом.');

    await bot.handleUpdate(callbackUpdate('901', 'ul:901', { languageCode: 'en' }));
    assert.equal(sends.at(-1).text, 'Unlink this Telegram chat from your Cshell account?', 'callback locale must come from the callback sender, not the prior menu');
    assert.deepEqual(buttonTexts(sends.at(-1)), ['Confirm unlink', 'Cancel']);
    const cancel = callbackData(sends.at(-1), 'cx:');
    const confirm = callbackData(sends.at(-1), 'cf:');
    await bot.handleUpdate(callbackUpdate('901', cancel, { languageCode: 'ru-RU' }));
    assert.equal(sends.at(-1).text, 'Отвязка отменена.');
    await bot.handleUpdate(callbackUpdate('901', confirm, { languageCode: 'ru' }));
    assert.equal(sends.at(-1).text, 'Подтверждение устарело. Откройте /menu, чтобы запросить отвязку снова.');
    assert.equal((await core.getSessionForChat('901')).id, 1002);

    await bot.handleUpdate(callbackUpdate('901', 'ac:901', { languageCode: 'ru' }));
    assert.equal(sends.at(-1).text, 'Аккаунт\nID: 1002\nПочта: 1002@example.test\nСтатус: отключён\nБаланс: 1002\nРоль: администратор');
  });
});

test('unlink confirmation is one-time, cancellable, superseding, and free of account data in callbacks', async () => {
  await withBot(async ({ bot, core, sends, acks }) => {
    await bindChat({ core, bot }, '910', 1003);
    await bot.handleUpdate(callbackUpdate('910', 'ul:910'));
    const confirm = callbackData(sends.at(-1), 'cf:');
    const cancel = callbackData(sends.at(-1), 'cx:');
    assert.match(confirm, /^cf:910:[0-9a-f]{32}$/);
    assert.match(cancel, /^cx:910:[0-9a-f]{32}$/);
    assert.ok(confirm.length <= 64 && cancel.length <= 64, 'callback data must fit Telegram limits');
    assert.equal(confirm.includes('@') || confirm.includes('example.test'), false, 'callbacks must not carry account identifiers');

    await bot.handleUpdate(callbackUpdate('910', cancel));
    assert.equal(sends.at(-1).text, 'Unlink cancelled.');
    assert.equal((await core.getSessionForChat('910')).id, 1003);
    await bot.handleUpdate(callbackUpdate('910', confirm));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.');
    assert.equal((await core.getSessionForChat('910')).id, 1003, 'a cancelled confirmation cannot unlink later');

    await bot.handleUpdate(callbackUpdate('910', 'ul:910'));
    const first = callbackData(sends.at(-1), 'cf:');
    await bot.handleUpdate(callbackUpdate('910', 'ul:910'));
    const second = callbackData(sends.at(-1), 'cf:');
    assert.notEqual(first, second);
    await bot.handleUpdate(callbackUpdate('910', first));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.');
    assert.equal((await core.getSessionForChat('910')).id, 1003, 'an old prompt must not unlink the still-linked session');
    await bot.handleUpdate(callbackUpdate('910', second));
    assert.equal(sends.at(-1).text, 'Account unlinked.');
    assert.equal(await core.getSessionForChat('910'), null);
    await bot.handleUpdate(callbackUpdate('910', second));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.', 'confirmation must be consumed once');
    assert.equal(acks.length, 8);
  });
});

test('cancel superseded and replayed prompts reply cancelled without consuming newer requests', async () => {
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '960', 1110);
    await bot.handleUpdate(callbackUpdate('960', 'ul:960'));
    const firstCancel = callbackData(sends.at(-1), 'cx:');
    await bot.handleUpdate(callbackUpdate('960', 'ul:960'));
    const secondConfirm = callbackData(sends.at(-1), 'cf:');
    const secondCancel = callbackData(sends.at(-1), 'cx:');

    await bot.handleUpdate(callbackUpdate('960', firstCancel));
    assert.equal(sends.at(-1).text, 'Unlink cancelled.');
    assert.equal((await core.getSessionForChat('960')).id, 1110, 'an old cancel must not revoke the newer prompt or session');
    await bot.handleUpdate(callbackUpdate('960', secondConfirm));
    assert.equal(sends.at(-1).text, 'Account unlinked.', 'the newer prompt must still be confirmable');
    assert.equal(await core.getSessionForChat('960'), null);
    await bot.handleUpdate(callbackUpdate('960', secondCancel));
    assert.equal(sends.at(-1).text, 'Unlink cancelled.', 'a valid cancelled replay is still acknowledged as cancelled');
  });
});

test('cancel on an expired prompt replies cancelled and cannot revive it', async () => {
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '961', 1111);
    await bot.handleUpdate(callbackUpdate('961', 'ul:961'));
    const confirm = callbackData(sends.at(-1), 'cf:');
    const cancel = callbackData(sends.at(-1), 'cx:');
    await new Promise(resolve => setTimeout(resolve, 400));
    await bot.handleUpdate(callbackUpdate('961', cancel));
    assert.equal(sends.at(-1).text, 'Unlink cancelled.');
    await bot.handleUpdate(callbackUpdate('961', confirm));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.');
    assert.equal((await core.getSessionForChat('961')).id, 1111);
  }, { env: { BOT_UNLINK_CONFIRM_TTL_SECONDS: '0.1' } });
});

test('an unlink confirmation still works after the session rotates its tokens', async () => {
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '913', 1008);
    await bot.handleUpdate(callbackUpdate('913', 'ul:913'));
    const confirm = callbackData(sends.at(-1), 'cf:');
    assert.equal(await core.updateTokens(1008, { access_token: 'rotated-access-1008', refresh_token: 'rotated-refresh-1008' }), true);
    await bot.handleUpdate(callbackUpdate('913', confirm));
    assert.equal(sends.at(-1).text, 'Account unlinked.');
    assert.equal(await core.getSessionForChat('913'), null);
  });
});

test('the /unbind command stays immediate and revokes a pending confirmation', async () => {
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '915', 1009);
    await bot.handleUpdate(callbackUpdate('915', 'ul:915'));
    const confirm = callbackData(sends.at(-1), 'cf:');
    await bot.handleUpdate(messageUpdate('915', '/unbind'));
    assert.equal(sends.at(-1).text, 'Account unlinked.');
    assert.equal(await core.getSessionForChat('915'), null);
    await bot.handleUpdate(callbackUpdate('915', confirm));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.');
    assert.equal(await core.getSessionForChat('915'), null);
  });
});

test('an old confirmation cannot delete a rebound session and expires without retained state', async () => {
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '920', 1004);
    await bot.handleUpdate(callbackUpdate('920', 'ul:920'));
    const oldConfirm = callbackData(sends.at(-1), 'cf:');
    assert.equal(await core.unbindChat('920'), true);
    await bindChat({ core, bot }, '920', 1005);
    assert.equal((await core.getSessionForChat('920')).id, 1005);
    await bot.handleUpdate(callbackUpdate('920', oldConfirm));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.');
    assert.equal((await core.getSessionForChat('920')).id, 1005, 'old prompt must not delete a rebound session');
  });

  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '940', 1006);
    await bot.handleUpdate(callbackUpdate('940', 'ul:940'));
    const confirm = callbackData(sends.at(-1), 'cf:');
    await new Promise(resolve => setTimeout(resolve, 400));
    await bot.handleUpdate(callbackUpdate('940', confirm));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.');
    assert.equal((await core.getSessionForChat('940')).id, 1006);
  }, { env: { BOT_UNLINK_CONFIRM_TTL_SECONDS: '0.1' } });
});

test('a stale conditional confirm leaves a replacement session and points to /menu', async () => {
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '921', 1004);
    await bot.handleUpdate(callbackUpdate('921', 'ul:921'));
    const oldConfirm = callbackData(sends.at(-1), 'cf:');
    assert.equal(await core.unbindChat('921'), true);
    const issued = await core.issue(user(1004), '921');
    assert.equal((await core.consume(issued.code, '921')).id, 1004);

    await bot.handleUpdate(callbackUpdate('921', oldConfirm));
    assert.equal(sends.at(-1).text, 'This confirmation expired. Open /menu to start a new unlink request.');
    assert.equal((await core.getSessionForChat('921')).id, 1004, 'a conditional unbind failure must not delete the replacement session');
  });
});

test('group, foreign-sender, foreign-chat, and malformed callbacks are ignored and not acknowledged', async () => {
  await withBot(async ({ bot, core, sends, acks }) => {
    await bindChat({ core, bot }, '950', 1007);
    const sentBefore = sends.length;
    const ackBefore = acks.length;
    const ignored = [
      callbackUpdate('950', 'ac:950', { chatType: 'group' }),
      callbackUpdate('950', 'ac:950', { fromId: 951 }),
      callbackUpdate('950', 'ac:951'),
      callbackUpdate('950', 'zz:950'),
      callbackUpdate('950', 'ac:950:abcd'),
      { callback_query: { id: `cb-${randomUUID()}`, from: { id: 950 }, data: 'ac:950' } },
    ];
    for (const update of ignored) await bot.handleUpdate(update);
    assert.equal(sends.length, sentBefore, 'invalid callbacks must not send messages');
    assert.equal(acks.length, ackBefore, 'invalid callbacks must not be acknowledged');

    await bot.handleUpdate(callbackUpdate('950', 'ac:950'));
    assert.equal(acks.length, ackBefore + 1);
    assert.match(sends.at(-1).text, /Email: 1007@example.test/);
  });
});

test('profile network, timeout, 5xx, envelope, and malformed failures keep the binding and recover', async () => {
  const modes = ['network', 'timeout', '503', 'envelope', 'malformed'];
  const pending = modes.slice();
  let profileCalls = 0;
  const fetchImpl = async url => {
    assert.equal(new URL(String(url)).pathname, '/api/v1/user/profile');
    profileCalls += 1;
    if (pending.length) return transientFailure(pending.shift());
    return jsonResponse(profileFor(1101));
  };
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '970', 1101);
    for (const mode of modes) {
      await bot.handleUpdate(messageUpdate('970', '/account'));
      assert.equal(sends.at(-1).text, 'Cshell account service is temporarily unavailable. Try again later.', mode);
      assert.equal((await core.getSessionForChat('970')).id, 1101, `${mode} must not unbind`);
    }
    await bot.handleUpdate(messageUpdate('970', '/account'));
    assert.match(sends.at(-1).text, /Email: 1101@example.test/);
    assert.equal(profileCalls, modes.length + 1);
  }, { fetchImpl });
});

test('refresh network, timeout, 5xx, envelope, and malformed failures keep the binding and recover', async () => {
  const modes = ['network', 'timeout', '503', 'envelope', 'malformed'];
  const pending = modes.slice();
  let refreshCalls = 0;
  let profileCalls = 0;
  const fetchImpl = async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/refresh') {
      refreshCalls += 1;
      if (pending.length) return transientFailure(pending.shift());
      return jsonResponse(tokensFor(1102));
    }
    assert.equal(path, '/api/v1/user/profile');
    profileCalls += 1;
    return jsonResponse(profileFor(1102));
  };
  await withBot(async ({ bot, core, sends }) => {
    await bindExpired({ core, bot }, '972', 1102);
    for (const mode of modes) {
      await bot.handleUpdate(messageUpdate('972', '/account'));
      assert.equal(sends.at(-1).text, 'Cshell account service is temporarily unavailable. Try again later.', mode);
      assert.equal((await core.getSessionForChat('972')).id, 1102, `${mode} must not unbind`);
    }
    assert.equal(refreshCalls, modes.length);
    assert.equal(profileCalls, 0);
    await bot.handleUpdate(messageUpdate('972', '/account'));
    assert.match(sends.at(-1).text, /Email: 1102@example.test/);
    const session = await core.getSessionForChat('972');
    assert.equal(session.access_token, tokensFor(1102).access_token);
    assert.equal(session.refresh_token, tokensFor(1102).refresh_token);
    assert.equal(refreshCalls, modes.length + 1);
    assert.equal(profileCalls, 1);
    await bot.handleUpdate(messageUpdate('972', '/account'));
    assert.match(sends.at(-1).text, /Email: 1102@example.test/);
    assert.equal(refreshCalls, modes.length + 1, 'the persisted rotation must be reused');
    assert.equal(profileCalls, 2);
  }, { fetchImpl });
});

test('a rotated token pair survives a transient profile failure and the next /account succeeds', async () => {
  let refreshCalls = 0;
  let profileCalls = 0;
  const fetchImpl = async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/refresh') {
      refreshCalls += 1;
      return jsonResponse(tokensFor(1103));
    }
    assert.equal(path, '/api/v1/user/profile');
    profileCalls += 1;
    if (profileCalls === 1) return new Response('temporarily unavailable', { status: 503 });
    return jsonResponse(profileFor(1103));
  };
  await withBot(async ({ bot, core, sends }) => {
    await bindExpired({ core, bot }, '974', 1103);
    await bot.handleUpdate(messageUpdate('974', '/account'));
    assert.equal(sends.at(-1).text, 'Cshell account service is temporarily unavailable. Try again later.');
    assert.equal(refreshCalls, 1);
    assert.equal(profileCalls, 1);
    const rotated = await core.getSessionForChat('974');
    assert.equal(rotated.id, 1103);
    assert.equal(rotated.access_token, tokensFor(1103).access_token, 'rotated access token must be persisted before the profile call');
    assert.equal(rotated.refresh_token, tokensFor(1103).refresh_token);
    await bot.handleUpdate(messageUpdate('974', '/account'));
    assert.match(sends.at(-1).text, /Email: 1103@example.test/);
    assert.equal(refreshCalls, 1, 'the persisted rotated pair must avoid another refresh');
    assert.equal(profileCalls, 2);
  }, { fetchImpl });
});

test('explicit 401/403 auth rejection is terminal', async () => {
  let refreshProfileCalls = 0;
  const refreshRejected = async url => {
    const path = new URL(String(url)).pathname;
    if (path === '/api/v1/auth/refresh') return jsonResponse(null, { status: 401, code: 'REFRESH_TOKEN_INVALID' });
    refreshProfileCalls += 1;
    return jsonResponse(profileFor(1104));
  };
  await withBot(async ({ bot, core, sends }) => {
    await bindExpired({ core, bot }, '976', 1104);
    await bot.handleUpdate(messageUpdate('976', '/account'));
    assert.equal(sends.at(-1).text, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
    assert.equal(await core.getSessionForChat('976'), null);
    assert.equal(refreshProfileCalls, 0);
  }, { fetchImpl: refreshRejected });

  const profileRejected = async url => {
    assert.equal(new URL(String(url)).pathname, '/api/v1/user/profile');
    return jsonResponse(null, { status: 403, code: 'USER_NOT_ACTIVE' });
  };
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '977', 1105);
    await bot.handleUpdate(messageUpdate('977', '/account'));
    assert.equal(sends.at(-1).text, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
    assert.equal(await core.getSessionForChat('977'), null);
  }, { fetchImpl: profileRejected });
});

test('verified identity mismatch remains fail-closed', async () => {
  const fetchImpl = async url => {
    assert.equal(new URL(String(url)).pathname, '/api/v1/user/profile');
    return jsonResponse(profileFor(9999));
  };
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '978', 1106);
    await bot.handleUpdate(messageUpdate('978', '/account'));
    assert.equal(sends.at(-1).text, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
    assert.equal(await core.getSessionForChat('978'), null);
    assert.equal(sends.at(-1).text.includes('9999@example.test'), false);
  }, { fetchImpl });
});

test('Russian temporary account text preserves the binding', async () => {
  const fetchImpl = async url => {
    assert.equal(new URL(String(url)).pathname, '/api/v1/user/profile');
    return new Response('temporarily unavailable', { status: 503 });
  };
  await withBot(async ({ bot, core, sends }) => {
    await bindChat({ core, bot }, '980', 1107);
    await bot.handleUpdate(messageUpdate('980', '/account', 'ru'));
    assert.equal(sends.at(-1).text, 'Сервис аккаунта Cshell временно недоступен. Повторите попытку позже.');
    assert.equal((await core.getSessionForChat('980')).id, 1107);
  }, { fetchImpl });
});

test('raw Telegram message text preserves chat IDs above Number.MAX_SAFE_INTEGER and redeems the exact chat code', async () => {
  const exactChatId = '9007199254740993';
  const rawUpdate = text => `{"ok":true,"result":[{"update_id":9007199254740999,"message":{"message_id":9,"from":{"id":9007199254740993,"language_code":"en"},"chat":{"id":9007199254740993,"type":"private"},"date":1700000000,"text":${JSON.stringify(text)}}}]}`;
  const transportResult = parseTelegramJson(rawUpdate('/start'));
  assert.equal(transportResult.result[0].message.chat.id, exactChatId);
  assert.equal(transportResult.result[0].message.from.id, exactChatId);
  await withBot(async ({ bot, core, sends }) => {
    const sentBefore = sends.length;
    await bot.handleUpdate(parseTelegramJson(rawUpdate('/start')).result[0]);
    assert.equal(sends.length, sentBefore + 1);
    assert.equal(sends.at(-1).text, `Your Telegram chat ID is ${exactChatId}. Enter it in Cshell Profile to link this private chat.`);

    const { code } = await core.issue(user(1201), exactChatId);
    await bot.handleUpdate(parseTelegramJson(rawUpdate(`/start ${code}`)).result[0]);
    assert.equal(sends.at(-1).text, 'Account linked. Use /account to view your account details.');
    assert.equal(callbackData(sends.at(-1), 'ac:'), `ac:${exactChatId}`);
    assert.equal((await core.getSessionForChat(exactChatId)).id, 1201);

    const wrongChat = 9007199254740992;
    const wrongRaw = `{"ok":true,"result":[{"update_id":9007199254741000,"message":{"message_id":10,"from":{"id":${wrongChat},"language_code":"en"},"chat":{"id":${wrongChat},"type":"private"},"date":1700000000,"text":"/account"}}]}`;
    const sentBeforeWrong = sends.length;
    await bot.handleUpdate(parseTelegramJson(wrongRaw).result[0]);
    assert.equal(sends.at(-1).chat_id, String(wrongChat), 'rounded neighbour must not reuse the exact chat binding');
    assert.equal(sends.length, sentBeforeWrong + 1);
    assert.equal(sends.at(-1).text, 'Authorization expired. Sign in to Cshell and authorize this bot again.');
    assert.equal((await core.getSessionForChat(exactChatId)).id, 1201);
  });
});

test('raw Telegram callback text preserves chat and sender IDs above Number.MAX_SAFE_INTEGER through account lookup', async () => {
  const exactChatId = '9007199254740993';
  const rawCallback = data => `{"ok":true,"result":[{"update_id":9007199254741001,"callback_query":{"id":"callback-exact-9007199254740993","from":{"id":9007199254740993,"language_code":"en"},"message":{"message_id":11,"from":{"id":1234567890123456789},"chat":{"id":9007199254740993,"type":"private"},"date":1700000000},"data":${JSON.stringify(data)}}}]}`;
  const transportResult = parseTelegramJson(rawCallback(`ac:${exactChatId}`));
  assert.equal(transportResult.result[0].callback_query.message.chat.id, exactChatId);
  assert.equal(transportResult.result[0].callback_query.from.id, exactChatId);
  assert.equal(transportResult.result[0].callback_query.message.from.id, '1234567890123456789', 'any from object keeps its exact id text');
  await withBot(async ({ bot, core, sends, acks }) => {
    await bindChat({ core, bot }, exactChatId, 1202);
    const ackBefore = acks.length;
    await bot.handleUpdate(parseTelegramJson(rawCallback(`ac:${exactChatId}`)).result[0]);
    assert.equal(acks.length, ackBefore + 1);
    assert.equal(acks.at(-1).callback_query_id, 'callback-exact-9007199254740993');
    assert.equal(sends.at(-1).chat_id, exactChatId);
    assert.match(sends.at(-1).text, /Email: 1202@example\.test/);
    assert.equal((await core.getSessionForChat(exactChatId)).id, 1202);
  });
});

test('Telegram transport parses raw getUpdates text without rounding exact chat and from IDs', async () => {
  const rawBody = '{"ok":true,"result":[{"update_id":9007199254740999,"message":{"message_id":9,"from":{"id":9007199254740993,"language_code":"en"},"chat":{"id":9007199254740993,"type":"private"},"date":1700000000,"text":"/start"}}]}';
  const transport = createTelegramTransport({
    botToken: '123:secret',
    fetchImpl: async () => new Response(rawBody, { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  const result = await transport('getUpdates', { offset: 3, timeout: TELEGRAM_LONG_POLL_TIMEOUT_SECONDS, allowed_updates: ['message', 'callback_query'] });
  assert.equal(result.result[0].message.chat.id, '9007199254740993');
  assert.equal(result.result[0].message.from.id, '9007199254740993');
});

test('parseTelegramJson preserves exact negative group IDs and ignores ID-looking strings', async () => {
  const exactGroupId = '-1001234567890123';
  const raw = '{"message":{"chat":{"id":-1001234567890123,"type":"supergroup"},"text":"fake {\\"chat\\":{\\"id\\":42}} and \\"from\\":9007199254740993"}}';
  const parsed = parseTelegramJson(raw);
  assert.equal(parsed.message.chat.id, exactGroupId);
  assert.match(parsed.message.text, /"chat":\{"id":42\}/);
  await withBot(async ({ bot, sends }) => {
    const sentBefore = sends.length;
    await bot.handleUpdate(parsed);
    assert.equal(sends.length, sentBefore, 'supergroup updates must remain ignored');
  });
});

test('parseTelegramJson handles whitespace, nested chat objects, and duplicate id keys like JSON.parse', () => {
  const parsed = parseTelegramJson(`{
    "message" : {
      "chat" : { "photo" : [{ "id" : 42 }], "id" : 111, "id" : 9007199254740993, "type" : "private" },
      "from" : { "id" : 9007199254740993 }
    }
  }`);
  assert.equal(parsed.message.chat.id, '9007199254740993', 'last duplicate direct id wins');
  assert.equal(parsed.message.from.id, '9007199254740993');
  assert.equal(parsed.message.chat.photo[0].id, 42, 'nested non-chat IDs keep ordinary parsing');
});
