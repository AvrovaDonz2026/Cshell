import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(value).digest('hex');
const SESSION_TTL_SECONDS = 72 * 60 * 60;

const isTelegramChatId = value => typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value);

const ISSUE_CODE = `
  if redis.call('EXISTS', KEYS[1]) == 1 or redis.call('EXISTS', KEYS[2]) == 1 or redis.call('EXISTS', KEYS[3]) == 1 then return -1 end
  if redis.call('EXISTS', KEYS[7]) == 1 or redis.call('EXISTS', KEYS[8]) == 1 then return -1 end
  if redis.call('EXISTS', KEYS[4]) == 1 or redis.call('EXISTS', KEYS[5]) == 1 or redis.call('EXISTS', KEYS[6]) == 1 then return 0 end
  redis.call('SET', KEYS[1], KEYS[5], 'EX', ARGV[2])
  redis.call('SET', KEYS[4], ARGV[1], 'EX', ARGV[2])
  redis.call('SET', KEYS[5], ARGV[3], 'EX', ARGV[2])
  redis.call('SET', KEYS[6], ARGV[4], 'EX', ARGV[2])
  redis.call('SET', KEYS[7], KEYS[5], 'EX', ARGV[2])
  return 1
`;

const EXPIRE_SESSION = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  local chat = redis.call('GET', KEYS[2])
  redis.call('DEL', KEYS[1], KEYS[2])
  if chat and redis.call('GET', ARGV[2] .. chat) == ARGV[3] then
    redis.call('DEL', ARGV[2] .. chat)
  end
  return 1
`;

const CONSUME_CODE = `
  local id = redis.call('GET', KEYS[1])
  local encrypted = redis.call('GET', KEYS[2])
  if not id or not encrypted or encrypted ~= ARGV[5] then return nil end
  local pending = ARGV[4] .. id
  if redis.call('GET', pending) ~= KEYS[2] then return nil end
  if redis.call('GET', KEYS[3]) ~= ARGV[1] or redis.call('GET', KEYS[5]) ~= KEYS[2] then return nil end
  local existing_user = redis.call('GET', KEYS[4])
  if existing_user and existing_user ~= id then return nil end
  local old_chat = redis.call('GET', ARGV[2] .. id)
  if old_chat and old_chat ~= ARGV[1] then return nil end
  local expires_at = tonumber(ARGV[6])
  if not expires_at then return nil end
  local time = redis.call('TIME')
  local now_ms = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
  if expires_at <= now_ms then return nil end
  redis.call('DEL', KEYS[1], KEYS[2], KEYS[3], KEYS[5], pending)
  redis.call('SET', ARGV[3] .. id, encrypted, 'PXAT', ARGV[6])
  redis.call('SET', ARGV[2] .. id, ARGV[1], 'PXAT', ARGV[6])
  redis.call('SET', KEYS[4], id, 'PXAT', ARGV[6])
  return id
`;

const UPDATE_SESSION = `
  local current = redis.call('GET', KEYS[1])
  if not current or current ~= ARGV[1] then return 0 end
  local expires_at = redis.call('PEXPIRETIME', KEYS[1])
  if expires_at <= 0 or expires_at ~= tonumber(ARGV[3]) then return 0 end
  redis.call('SET', KEYS[1], ARGV[2], 'PXAT', ARGV[3])
  return 1
`;

const UNBIND_CHAT = `
  local id = redis.call('GET', KEYS[1])
  if not id or (ARGV[1] ~= '' and id ~= ARGV[1]) then return 0 end
  local user_chat_key = ARGV[2] .. id
  local chat = redis.call('GET', user_chat_key)
  if chat and chat ~= ARGV[3] then return 0 end
  local session_key = ARGV[5] .. id
  if ARGV[6] ~= '' and redis.call('GET', session_key) ~= ARGV[6] then return 0 end
  if chat and redis.call('GET', ARGV[4] .. chat) == id then
    redis.call('DEL', ARGV[4] .. chat)
  end
  redis.call('DEL', KEYS[1], user_chat_key, session_key)
  return 1
`;

export function createCore({ redis, encryptionKey, codeTtl = 600, sessionTtl = SESSION_TTL_SECONDS, maxAttempts = 5, windowSeconds = 3600, keyPrefix = 'cshell:bot:', now = () => Date.now() }) {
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

  const decryptSession = encrypted => {
    const session = decrypt(encrypted);
    // Older bindings and pending codes have no ID. Their randomized ciphertext identifies them until rotation persists it.
    session.binding_id ??= `legacy:${digest(encrypted)}`;
    return session;
  };

  const codeKey = code => `${keyPrefix}code:${digest(code)}`;
  const codeUserKey = code => `${keyPrefix}code-user:${digest(code)}`;
  const codeChatKey = code => `${keyPrefix}code-chat:${digest(code)}`;
  const pendingChatKey = id => `${keyPrefix}pending-chat:${id}`;
  const userChatKey = id => `${keyPrefix}user-chat:${id}`;
  const chatUserKey = id => `${keyPrefix}chat-user:${id}`;
  const sessionKey = id => `${keyPrefix}session:${id}`;
  const pendingUserKey = id => `${keyPrefix}pending-user:${id}`;
  const attemptsKey = id => `${keyPrefix}attempts:${id}`;

  async function issue(session, telegramChatId) {
    if (!isTelegramChatId(telegramChatId)) throw Object.assign(new Error('invalid Telegram chat id'), { status: 400 });
    if (!Number.isSafeInteger(session.id) || session.id <= 0 ||
        typeof session.email !== 'string' || !session.email.trim() ||
        typeof session.access_token !== 'string' || !session.access_token ||
        typeof session.refresh_token !== 'string' || !session.refresh_token) {
      throw new Error('invalid user session');
    }
    const expiresAt = now() + sessionTtl * 1000;
    const encrypted = encrypt({ ...session, email: session.email.trim().toLowerCase(), telegram_chat_id: telegramChatId, expires_at: expiresAt, binding_id: randomUUID() });

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
      const result = await redis.eval(
        ISSUE_CODE, 8,
        pendingUserKey(session.id), sessionKey(session.id), userChatKey(session.id),
        codeUserKey(code), codeKey(code), codeChatKey(code), pendingChatKey(telegramChatId), chatUserKey(telegramChatId),
        String(session.id), String(codeTtl), encrypted, telegramChatId,
      );
      if (result === 1) return { code, expires_in: codeTtl };
      if (result === -1) throw Object.assign(new Error('already bound or authorization pending'), { status: 409 });
    }
    throw new Error('code unavailable');
  }

  async function consume(code, chatId) {
    const chat = String(chatId);
    if (!/^\d{6}$/.test(code) || !isTelegramChatId(chat)) return null;
    const codeCiphertext = await redis.get(codeKey(code));
    if (!codeCiphertext) return null;
    const pendingSession = decrypt(codeCiphertext);
    const expiresAt = pendingSession.expires_at;
    if (pendingSession.telegram_chat_id !== chat || !Number.isSafeInteger(expiresAt) || expiresAt <= now()) return null;
    const id = await redis.eval(
      CONSUME_CODE, 5,
      codeUserKey(code), codeKey(code), codeChatKey(code), chatUserKey(chat), pendingChatKey(chat),
      chat, `${keyPrefix}user-chat:`, `${keyPrefix}session:`, `${keyPrefix}pending-user:`, codeCiphertext, String(expiresAt),
    );
    if (!id) return null;
    const session = await getSessionForUser(String(id));
    return session ? { ...session, chat_id: chat } : null;
  }

  async function getSessionForUser(id) {
    const encrypted = await redis.get(sessionKey(id));
    if (!encrypted) return null;
    const session = decryptSession(encrypted);
    if (!Number.isSafeInteger(session.expires_at) || session.expires_at <= now()) {
      await redis.eval(EXPIRE_SESSION, 2, sessionKey(id), userChatKey(id), encrypted, `${keyPrefix}chat-user:`, String(id));
      return null;
    }
    return session;
  }

  async function getSessionForChat(chatId) {
    const chat = String(chatId);
    const id = await redis.get(chatUserKey(chat));
    if (!id) return null;
    const session = await getSessionForUser(id);
    if (!session || await redis.get(userChatKey(id)) !== chat) return null;
    return { ...session, chat_id: chat };
  }

  async function updateTokens(id, tokens) {
    const key = sessionKey(String(id));
    const original = await redis.get(key);
    if (!original) return false;
    const current = decryptSession(original);
    if (!Number.isSafeInteger(current.expires_at) || current.expires_at <= now()) return false;
    if (typeof tokens.access_token !== 'string' || !tokens.access_token || typeof tokens.refresh_token !== 'string' || !tokens.refresh_token) return false;
    const encrypted = encrypt({ ...current, ...tokens, expires_at: current.expires_at, binding_id: current.binding_id });
    return Number(await redis.eval(UPDATE_SESSION, 1, key, original, encrypted, String(current.expires_at))) === 1;
  }

  async function unbindChat(chatId, expectedUserId, expectedRefreshToken, expectedBindingId) {
    const chat = String(chatId);
    if (!isTelegramChatId(chat)) return false;
    let expectedEncrypted = '';
    if (expectedRefreshToken !== undefined || expectedBindingId !== undefined) {
      if (expectedUserId == null) return false;
      expectedEncrypted = await redis.get(sessionKey(String(expectedUserId)));
      if (!expectedEncrypted) return false;
      const current = decryptSession(expectedEncrypted);
      if (expectedRefreshToken !== undefined && current.refresh_token !== expectedRefreshToken) return false;
      if (expectedBindingId !== undefined && current.binding_id !== expectedBindingId) return false;
    }
    return Number(await redis.eval(
      UNBIND_CHAT, 1, chatUserKey(chat), expectedUserId == null ? '' : String(expectedUserId),
      `${keyPrefix}user-chat:`, chat, `${keyPrefix}chat-user:`, `${keyPrefix}session:`, expectedEncrypted,
    )) === 1;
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
