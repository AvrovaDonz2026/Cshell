# Cshell Telegram binding backend

Node 24 ESM service. Deploy it as a separate process/container on a private network with a dedicated Redis instance and credentials. It holds per-user Sub2API session tokens encrypted in its private Redis vault. Cshell verifies the browser session against the profile and passes the user password only to the isolated Bot relay for a single independent login; the browser refresh token is never forwarded. Only this process receives `TELEGRAM_BOT_TOKEN`, `BOT_REDIS_URL`, `BOT_INTERNAL_AUTH_TOKEN` (at least 32 random characters), and `BOT_TOKEN_ENCRYPTION_KEY` (base64-encoded random 32-byte key). It never receives an Admin API key. Cshell receives only `CSHELL_BOT_API_URL` and the matching `CSHELL_BOT_INTERNAL_TOKEN`; the website never receives the Bot session tokens.

Required settings: `BOT_REDIS_URL`, `BOT_INTERNAL_AUTH_TOKEN`, `BOT_TOKEN_ENCRYPTION_KEY`, `TELEGRAM_BOT_TOKEN`, `SUB2API_API_BASE_URL`. Optional `BOT_HTTP_PORT` (8090) and `BOT_CODE_TTL_SECONDS` (600). Bind/allow TCP 8090 only from Cshell. The service defaults to `0.0.0.0` for container networking; enforce inbound policy with the private Compose network and do not publish its port to the host. Cshell refuses plain HTTP for non-loopback bot origins unless `CSHELL_BOT_ALLOW_PRIVATE_HTTP=true` is explicitly set for a trusted private network. Redis must be separate from Sub2API and require authentication/TLS as appropriate. Use one bot replica (Telegram `getUpdates` long polling does not support competing pollers). Run `npm --prefix bot install` once to produce package-lock, then `npm --prefix bot test` and `npm --prefix bot start`.

## HTTP contract

`POST /bot/v1/bindings/code` accepts the authenticated browser `Authorization: Bearer <Sub2API access token>` plus `{ "email": "...", "password": "...", "telegram_chat_id": "123456" }`. `telegram_chat_id` is the exact positive decimal string shown by the Bot's `/start` response in a private chat. Cshell validates the bearer with upstream `GET /api/v1/user/profile`, requires submitted email to match the verified profile, and forwards only verified user ID/email, the one-time password, and this chat ID to private Bot. Bot uses the password once for a separate `/api/v1/auth/login`, verifies profile ID/email, and discards the password immediately. The browser refresh token is never forwarded.

Relay error contract: `POST /v1/bindings/code` returns HTTP 422 `{ "error": "invalid_credentials" }` only when the upstream login call itself returns HTTP 401, and HTTP 422 `{ "error": "login_rejected" }` only for upstream login HTTP 403 (account/login restriction). Upstream login HTTP 429 returns 429 `{ "error": "rate_limited" }`. Verified profile identity mismatches remain 403, and infrastructure/5xx or profile failures are not remapped. Responses never include upstream message text or the submitted password, and a rejected login creates no pending binding. An explicit upstream TOTP challenge (`data.requires_2fa === true`) returns HTTP 422 `{ "error": "two_factor_required" }` without forwarding or storing its temporary token; an incomplete or absent token pair without that explicit challenge takes the generic HTTP 500 `{ "error": "internal_error" }` path. Neither case calls the profile endpoint or creates a pending binding. On `/api/v1/auth/login` only, HTTP 400 with a confirmed provider verification-failure reason (`TURNSTILE_VERIFICATION_FAILED`, `TENCENT_CAPTCHA_VERIFICATION_FAILED`, or `ALIYUN_CAPTCHA_VERIFICATION_FAILED`) returns HTTP 422 `{ "error": "captcha_required" }`; unrelated HTTP 400 responses keep the generic internal-error path. Captcha is never bypassed or solved, and the upstream reason or message is not echoed.

The Bot returns a short code (`201 {"code":"NNNNNN","expires_in":600}`); only a SHA-256 digest of the code is stored. The code cannot be redeemed by another chat, and group/supergroup updates are ignored; each chat and each account is bound exclusively. `/account` calls only that session's `GET /api/v1/user/profile`; if the access token expired, Bot rotates that session with `/api/v1/auth/refresh` and persists new tokens encrypted without extending the 72-hour absolute session expiry shared by the ciphertext and both chat mappings. Only explicit HTTP 401/403 auth rejection (or a verified profile identity mismatch) removes the token ciphertext and mappings, together with `/unbind` and the shared absolute expiry; transient network, timeout, HTTP 5xx, non-zero envelope, and malformed responses keep the binding and return a temporary retry message. A successful refresh is persisted before the single `/account` profile identity lookup, so a later transient profile failure cannot force a rebind after the upstream consumed the old refresh token. The Bot never calls an Admin endpoint and has no cross-account query capability.

## Private chat flow

All user-facing Telegram operations happen in the Bot private chat; there is no separate admin or management website. The English strings shown in this section remain the default contract for existing callers and logs.

1. Send `/start` or `/menu` in a private chat with the Bot. Before binding, the reply shows the exact positive decimal chat ID and instructions to enter it in Cshell Profile.
2. In Cshell Profile, enter that chat ID and the account password again. Cshell verifies the browser session and issues a one-time code through the relay.
3. Send `/start NNNNNN` in the same private chat. Success replies `Account linked. Use /account to view your account details.` and attaches an inline keyboard with `Account` and `Unlink`.
4. While linked, `/start` or `/menu` reopens the same keyboard. The `Account` button and `/account` command return only that session's sanitized profile summary.
5. The `Unlink` button shows `Confirm unlink` / `Cancel` inside the chat. The confirmation is a random one-time nonce for that chat, expires after 60 seconds, and is revoked by Cancel, a newer request, `/unbind`, or a successful bind/rebind. Only the exact prompt from the currently linked chat can unlink it, so an old prompt cannot delete a rebound session. `/unbind` itself remains an immediate command without a confirmation step.

Callback queries are accepted only from the canonical private chat of the sender (`from.id` equals the chat ID), only for this Bot's callback data, and are acknowledged with `answerCallbackQuery` before vault or upstream work. Callback payloads carry only an action, the chat ID, and an optional random nonce; they never contain passwords, tokens, emails, or account IDs.

## Language

The Bot resolves the language from every Telegram update's `from.language_code`, using the primary subtag case-insensitively: `ru` and `ru-RU` use Russian; any missing or unsupported value falls back to English. The choice is not stored, so a later menu or button click uses that update's own sender language. Commands stay `/start`, `/menu`, `/account`, and `/unbind`; only Bot replies and inline-button labels are localized. Russian quick start:

```text
/start          # до привязки: показывает chat ID и инструкцию в профиле Cshell
/menu           # повторно открывает кнопки «Аккаунт» и «Отвязать»
/account        # данные аккаунта
/unbind         # немедленная отвязка
```

English remains the default fallback, including the exact binding, invalid-code, rate-limit, and expired-authorization strings exercised by `scripts/bot-local-e2e.mjs`.

## Telegram API bounds

Polling uses `getUpdates` with `timeout: 25` and `allowed_updates: ["message", "callback_query"]`. The real transport derives its HTTP deadline from the same 25-second long-poll hold plus a 10-second cushion (35 seconds), so a normal long poll is not aborted early; `sendMessage` and `answerCallbackQuery` keep a bounded 15-second deadline. Requests are JSON POSTs to `https://api.telegram.org/bot<token>/<method>`; tests inject the fetch implementation to verify request construction without contacting Telegram.

## Local end-to-end contract testing

`scripts/bot-local-e2e.mjs` (also runnable as `node scripts/ci-local.mjs bot`) verifies the full binding flow against a real Sub2API upstream, the real Cshell relay, the real Bot HTTP binding server, and a dedicated password-protected Redis vault started the same way Compose does. Only the Telegram transport is simulated: updates are injected through `handleUpdate` and outgoing messages are recorded in memory, so no `TELEGRAM_BOT_TOKEN` and no Telegram network traffic is involved.

The contract covers the relay security properties (401 for unauthenticated callers, 403 for a mismatched email before the Bot is reached, attacker-supplied user IDs overwritten by the verified profile ID), exact-chat redemption including rejection of wrong private chats and ignored group updates, two-user account isolation, exactly one upstream refresh when the access token expires under concurrent `/account` requests without extending the shared 72-hour session/mapping expiry, and `/unbind` deletion of the encrypted session plus both mapping keys. Secrets are sanitized in all output and in the report at `/tmp/bot-local-e2e-*/report.json`. Build the debug Cshell binary and `web/dist` first; `BOT_E2E_KEEP=1` keeps the Redis vault container for inspection.

`npm --prefix bot test` requires `BOT_TEST_REDIS_URL` to point to a private, disposable real Redis instance; the test suite does not start or auto-detect Redis and deletes only its unique test-key prefixes (it does not flush the database). `node scripts/ci-local.mjs static` starts and always removes a disposable Redis 7 container bound to loopback for the Bot test phase when the variable is unset, or uses the explicitly supplied URL. CI supplies its isolated Redis service directly. The suite also covers unlinked/linked `/start` and `/menu` keyboards, account display, unlink confirmation cancel/replay/supersede/rebind/expiry behavior (including cancelled replies for stale prompts), private-chat and sender isolation, transient refresh/profile failures and rotated-token recovery, terminal 401/403 auth rejection, Russian selection with English fallback, and real transport request construction and deadlines through an injected fetch; Telegram itself remains simulated in all local and CI tests.


## Upstream compatibility evidence

`docs/compatibility.md` records live contract testing through Cshell for the pinned baseline source commit `2af3f1e15c98c893a89255a037f551046883b8c0` and a digest-pinned latest image (tested digest recorded there). The Bot session CI matrix additionally exercises independent user login, self profile access, refresh, and prior refresh-token invalidation for both backends. The Bot code itself never contains an Admin API path. Live Telegram delivery is not verified; validate in the deployment environment before enabling this feature. Upstream `latest` is re-resolved by CI, so check current `docs/compatibility.md` / CI manifest for updated digest results.
