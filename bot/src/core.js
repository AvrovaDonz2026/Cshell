import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const SESSION_TTL_SECONDS = 72 * 60 * 60;

const ISSUE_CODE = `
  if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1 or redis.call('EXISTS', KEYS[3]) == 1 then return -1 end
  if redis.call('EXISTS', KEYS[4]) == 1 or redis.call('EXISTS', KEYS[5]) == 1 then return 0 end
  redis.call('SET', KEYS[1], KEYS[5], 'EX', ARGV[2])
  redis.call('SET', KEYS[4], ARGV[1], 'EX', ARGV[2])
  redis.call('SET', KEYS[5], ARGV[3], 'EX', ARGV[2])
  return 1
`;

const EXPIRE_SESSION = `
  local id = redis.call('GET', KEYS[1])
  if not id then return 0 end
  local session_key = ARGV[1] .. id
  local session = redis.call('GET', session_key)
  if session ~= ARGV[4] then return 0 end
  local chat = redis.call('GET', ARGV[2] .. id)
  redis.call('DEL', session_key, ARGV[2] .. id)
  if chat then redis.call('DEL', ARGV[3] .. chat) end
  return 1
`;

const CONSUME_CODE = `
  local id = redis.call('GET', KEYS[1])
  local encrypted = redis.call('GET', KEYS[2])
  if not id or not encrypted then return nil end
  local pending = ARGV[5] .. id
  if redis.call('GET', pending) ~= KEYS[2] then return nil end
  local chat = ARGV[1]
  local existing_user = redis.call('GET', ARGV[2] .. chat)
  if existing_user and existing_user ~= id then return nil end
  local old_chat = redis.call('GET', ARGV[3] .. id)
  if old_chat and old_chat ~= chat then return nil end
  redis.call('DEL', KEYS[1], KEYS[2], pending)
  redis.call('SET', ARGV[4] .. id, encrypted, 'EX', ARGV[6])
  redis.call('SET', ARGV[3] .. id, chat)
  redis.call('SET', ARGV[2] .. chat, id)
  return id
`;

const UPDATE_SESSION = `
  local current = redis.call('GET', KEYS[1])
  if not current or current ~= ARGV[1] then return 0 end
  local ttl = redis.call('TTL', KEYS[1])
  if ttl <= 0 then return 0 end
  redis.call('SET', KEYS[1], ARGV[2], 'EX', ttl)
  return ttl
`;

const UNBIND_CHAT = `
  local id = redis.call('GET', KEYS[1])
  if not id then return 0 end
  local chat = redis.call('GET', ARGV[1] .. id)
  local pending = redis.call('GET', ARGV[4] .. id)
  local keys = {KEYS[1], ARGV[1] .. id, ARGV[2] .. id, ARGV[4] .. id}
  if chat then table.insert(keys, ARGV[3] .. chat) end
  if pending then
    table.insert(keys, pending)
    local code_digest = string.match(pending, '([^:]+)$')
    table.insert(keys, ARGV[5] .. code_digest)
  end
  redis.call('DEL', unpack(keys))
  return 1
`;

export function createCore({ redis, encryptionKey, codeTtl = 600, sessionTtl = SESSION_TTL_SECONDS, maxAttempts = 5, windowSeconds = 3600, now = () => Date.now() }) {
  if (!Buffer.isBuffer(encryptionKey) || encryptionKey.length !== 32) {
    throw new Error('BOT_TOKEN_ENCRYPTION_KEY must decode to 32 bytes');
  }

  const encrypt = value => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', encryptionKey, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  };

  const decrypt = value => {
    const packed = Buffer.from(value, 'base64url');
    if (packed.length < 29) throw new Error('invalid encrypted session');
    const decipher = createDecipheriv('aes-256-gcm', encryptionKey, packed.subarray(0, 12));
    decipher.setAuthTag(packed.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(packed.subarray(28)), decipher.final()]).toString());
  };

  const codeKey = code => `cshell:bot:code:${digest(code)}`;
  const codeUserKey = code => `cshell:bot:code-user:${digest(code)}`;
  const userChatKey = id => `cshell:bot:user-chat:${id}`;
  const chatUserKey = id => `cshell:bot:chat-user:${id}`;
  const sessionKey = id => `cshell:bot:session:${id}`;
  const pendingUserKey = id => `cshell:bot:pending-user:${id}`;
  const attemptsKey = id => `cshell:bot:attempts:${id}`;

  async function issue(session) {
    if (!Number.isSafeInteger(session.id) || session.id <= 0 ||
        typeof session.email !== 'string' || !session.email.trim() ||
        typeof session.access_token !== 'string' || !session.access_token ||
        typeof session.refresh_token !== 'string' || !session.refresh_token) {
      throw new Error('invalid user session');
    }
    const expiresAt = now() + sessionTtl * 1000;
    const encrypted = encrypt({ ...session, email: session.email.trim().toLowerCase(), expires_at: expiresAt });

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      const result = await redis.eval(
        ISSUE_CODE, 5,
        pendingUserKey(session.id), sessionKey(session.id), userChatKey(session.id),
        codeUserKey(code), codeKey(code),
        String(session.id), String(codeTtl), encrypted,
      );
      if (result === 1) return { code, expires_in: codeTtl };
      if (result === -1) throw Object.assign(new Error('already bound or authorization pending'), { status: 409 });
    }
    throw new Error('code unavailable');
  }

  async function consume(code, chatId) {
    const chat = String(chatId);
    if (!/^\d{6}$/.test(code) || !/^\d{1,20}$/.test(chat)) return null;
    const id = await redis.eval(
      CONSUME_CODE, 2, codeUserKey(code), codeKey(code), chat,
      'cshell:bot:chat-user:', 'cshell:bot:user-chat:', 'cshell:bot:session:',
      'cshell:bot:pending-user:', sessionTtl,
    );
    if (!id) return null;
    const session = await getSessionForUser(String(id));
    return session ? { ...session, chat_id: chat } : null;
  }

  async function getSessionForUser(id) {
    const encrypted = await redis.get(sessionKey(id));
    if (!encrypted) return null;
    const session = decrypt(encrypted);
    if (session.expires_at <= now()) {
      const chat = await redis.get(userChatKey(id));
      if (chat) await redis.eval(EXPIRE_SESSION, 1, chatUserKey(chat), 'cshell:bot:session:', 'cshell:bot:user-chat:', 'cshell:bot:chat-user:', encrypted);
      else await redis.del(sessionKey(id), userChatKey(id));
      return null;
    }
    return session;
  }

  async function getSessionForChat(chatId) {
    const id = await redis.get(chatUserKey(String(chatId)));
    if (!id) return null;
    const session = await getSessionForUser(id);
    if (!session) {
      await removeUser(id);
      return null;
    }
    return { ...session, chat_id: String(chatId) };
  }

  async function updateTokens(id, tokens) {
    const current = await getSessionForUser(String(id));
    if (!current) return false;
    const original = await redis.get(sessionKey(id));
    if (!original) return false;
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) return false;
    const encrypted = encrypt({ ...current, ...tokens, expires_at: current.expires_at });
    return Number(await redis.eval(UPDATE_SESSION, 1, sessionKey(id), original, encrypted)) > 0;
  }

  async function removeUser(id) {
    const chat = await redis.get(userChatKey(id));
    const pending = await redis.get(pendingUserKey(id));
    const keys = [sessionKey(id), userChatKey(id), pendingUserKey(id)];
    if (chat) keys.push(chatUserKey(chat));
    if (pending) {
      keys.push(pending);
      keys.push(`cshell:bot:code-user:${pending.slice(pending.lastIndexOf(':') + 1)}`);
    }
    return redis.del(...keys);
  }

  async function unbindChat(chatId) {
    const id = await redis.get(chatUserKey(String(chatId)));
    if (!id) return false;
    await removeUser(id);
    return true;
  }

  async function allowed(chatId) {
    const count = await redis.eval(
      `local n=redis.call('INCR',KEYS[1]); if n == 1 then redis.call('EXPIRE',KEYS[1],ARGV[1]) end; return n`,
      1, attemptsKey(chatId), windowSeconds,
    );
    return count <= maxAttempts;
  }

  return { issue, consume, getSessionForChat, getSessionForUser, updateTokens, unbindChat, allowed };
}

export function redact(value) {
  return String(value).replace(/\b\d{6}\b/g, '[REDACTED]').replace(/\b\d{5,20}\b/g, '[REDACTED]').replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
}
