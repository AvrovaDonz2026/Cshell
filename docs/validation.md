# Cshell validation

## Local real-backend functional acceptance

Local functional UI and browser acceptance use the complete real Sub2API backend through Cshell; no business API routes are mocked. Do not start a mock UI fixture for functional acceptance.

```sh
node scripts/cshell-local-real.mjs start
node scripts/cshell-local-real.mjs status
node scripts/cshell-local-real.mjs logs
node scripts/cshell-local-real.mjs stop   # keep database volume
node scripts/cshell-local-real.mjs reset  # stop and wipe database volume
```

The launcher binds only to loopback: Cshell at `http://127.0.0.1:18080`, upstream at `http://127.0.0.1:18081`. It provisions a real Sub2API container (default latest image resolved/pinned by digest), PostgreSQL and Redis, builds production `web/dist` and Cshell when stale, and verifies a real login. Generated credentials are stored in `artifacts/local-real/state.json` with mode 0600; `start` prints the account credentials required for browser login. `stop` tears down services but preserves database data; `reset` deletes the database volume so the next start creates a clean registration state. Do not commit or share the state file.

Real model inference, payment settlement, external outbound email, and OAuth/Passkey provider flows are intentionally not exercised. An empty real account may legitimately have no keys or usage; assertions must distinguish the documented empty state from errors. The CI browser gate is the exception: it uses a pinned local Mailpit catcher for OTP delivery and never contacts an external mail provider.

## Proxy protocol unit tests (not UI functional acceptance)

After building Cshell and the independent `web/` UI:

```sh
cargo build --bin cshell
node scripts/proxy-smoke.mjs --binary target/debug/cshell --static-dir web/dist
```

This starts a local Node HTTP fixture and the real Cshell binary on ephemeral loopback ports. It checks health, same-origin SPA/static delivery, representative auth/order/payment callback forwarding, request bytes and response headers. These are wire-level Rust proxy unit tests only: fixture callback acknowledgements do not establish payment, validate signatures, contact providers, or test browser behavior. `scripts/mock-sub2api.mjs` is also restricted to proxy protocol tests; it is not an acceptable UI functional backend.

## Auth layout geometry

Auth layout geometry is checked by `scripts/sub2api-browser.mjs` against the production bundle served by Cshell and a real Sub2API backend. The browser acceptance job runs the `/login`, `/register`, and `/email-verify` layout matrix in English, Chinese and Russian across desktop, tablet, narrow-phone, and short-landscape viewports for both backend variants. It asserts one visible heading, centered auth content no wider than 380px, a non-overlapping brand/preferences header, and no horizontal overflow. Locale changes use the production custom select.

This is a presentation check performed in the real-backend browser acceptance run; it does not mock API routes or business responses. Vitest remains backend-independent. All functional/API/browser flows use real Sub2API; there is no auth geometry test that assumes a backend is already listening at `127.0.0.1:18080`.

## Local full CI matrix

`scripts/ci-local.mjs` mirrors the required jobs of `.github/workflows/ci.yml` and takes a subcommand as its first positional argument. `all` (the default) runs static checks, the container image checks, the real-backend matrix, and the Bot end-to-end contract. The remaining subcommands run one slice each:

- `static` — Bot unit tests against a real Redis container (`bot-real-redis-tests`), then Rust license gate, fmt, tests, a debug Cshell build for the smoke harness, proxy smoke tests, clippy, web dependency install, lint, typecheck, tests, build, the npm license gate (after the web build, mirroring CI), release artifact packaging/check, and harness unit tests.
- `image` — container image build, plus create/export/release-contents inspection and cleanup of the temporary container and image.
- `backends` — each invocation provisions a separate per-run environment and manifest for every selected mode. Sub2API resource names are generated uniquely by `up`; teardown uses that run's manifest rather than fixed profile names or broad cleanup. The lane configures through the real admin API, registers a regular test user upstream, starts Cshell on loopback, checks the mismatched-email relay, then runs the API integration contract and Chromium browser gate. With no `--mode`, both `baseline-source` and `latest-image` run; `--mode=<name>` selects one. The local runner starts pinned Mailpit and automatically passes `SUB2API_EMAIL_CATCHER=true` plus the per-run `SUB2API_MANIFEST` to the browser gate. As in CI, real OTP delivery, registration, fresh-context password login, and restored email-verification state are required; missing catcher or delivery fails closed. The API integration step runs without the catcher.
- `bot` — the Bot end-to-end contract described in the next section.
- `status` — prints a JSON document (container engine, engine version, and the list of leftover `cshell-*` containers from previous runs).
- `cleanup` — force-removes leftover `cshell-*` containers, volumes, and networks; fails if any leftovers remain.

Useful options: `--engine=docker|podman` (auto-detected when omitted, with Podman used when Docker is unavailable; `CONTAINER_ENGINE` also overrides auto-detection), `--mode=baseline-source|latest-image` (a single value, last one wins; selects the backend mode for `backends` and `bot`), and `--checks=<name1>,<name2>` to rerun only the named `static` phases by their exact phase names (for example `--checks=rust-fmt,web-build` after fixing formatting or web code). Reports, per-backend manifests, browser artifacts, Cshell logs, and sanitized stage output are written under `artifacts/ci-local/<run-id>/`; the main report is `report.json` there, and each backend mode adds `<mode>.manifest.json`. Playwright Chromium must already be installed (`pnpm --dir web exec playwright install chromium`). Runtime services and temporary containers are cleaned up after each backend; credentials are generated locally unless CI-style test values are supplied in the environment. The source baseline build and Chromium run can take several minutes.

Note the npm license gate runs after the web build (mirroring CI), so it inspects the dependency closure of the production build.

## Bot end-to-end contract (local)

`scripts/bot-local-e2e.mjs` (also runnable via `node scripts/ci-local.mjs bot`) exercises the Telegram binding feature against fully real components: a real Sub2API upstream (latest image by default, `BOT_E2E_SUB2API_MODE=baseline-source` to override), the real Cshell binary and its authenticated `/bot/v1/bindings/code` relay, the real Bot HTTP binding server, and a dedicated password-protected Redis vault container started the same way `compose.example.yml` does. Only the Telegram transport is simulated: updates are injected through `handleUpdate` and outgoing messages are recorded in memory, so no `TELEGRAM_BOT_TOKEN` and no Telegram network traffic is involved.

The contract verifies that an unauthenticated relay request is rejected with 401, a mismatched email is rejected with 403 before reaching the Bot service, an attacker-supplied `sub2api_user_id` is ignored in favor of the verified upstream profile id, binding succeeds via `/start <code>`, two bound users only see their own account data, an expired access token triggers exactly one upstream refresh under concurrent `/account` requests without unbinding, the 72-hour absolute TTL removes the session and chat mappings atomically, and `/unbind` deletes the encrypted session and both mapping keys. The Bot unit suite separately covers unlinked and linked `/start`/`/menu` inline keyboards, account actions, unlink confirmation cancel/replay/supersede/rebind/expiry and stale-cancel behavior, private-chat and sender isolation, transient profile/refresh failures with rotated-token recovery, explicit 401/403 terminal auth rejection and identity mismatch, Russian temporary text with English fallback, and real Telegram transport request construction (including the 25-second long-poll setting and derived HTTP deadline) through an injected fetch; no real Telegram account or network activity is used. The debug Cshell binary and `web/dist` must already be built (for example via `node scripts/ci-local.mjs static`). Set `BOT_E2E_KEEP=1` to keep the Redis vault container for inspection. Every secret is sanitized before it reaches stdout/stderr or the JSON report, which lands at `/tmp/bot-local-e2e-*/report.json`.

## Real-backend browser gate

CI runs `scripts/sub2api-browser.mjs` against the production bundle and real Sub2API, for both fixed source baseline `2af3f1e15c98c893a89255a037f551046883b8c0` and latest image pinned to its resolved digest. The browser matrix job is the only job with job-wide `SUB2API_EMAIL_CATCHER: 'true'`; it keeps a single browser invocation and the existing `SUB2API_MANIFEST`. The gate itself fails closed on a malformed flag, missing manifest/Mailpit catcher, missing credentials, unavailable upstream, interactive captcha, non-loopback base URL, runtime/console/request/HTTP errors, and undeclared negative responses. It temporarily enables email verification, sends/receives a real OTP for the unique recipient via the isolated Mailpit, registers and proves a fresh-context password login, then restores/read-backs verification disabled before the existing no-code scenarios. CI separately runs `scripts/sub2api-integration.mjs` with no email catcher for real API contracts. See [compatibility.md](compatibility.md) for CI and historical evidence boundaries.

The browser gate covers production asset serving/deep links, guest pages, real registered-account login, real OTP email registration via the isolated Mailpit (exact unique recipient, 6-digit code, registration, fresh-context password login, and restored email-verification state), desktop light/dark and mobile localized UI, theme/locale persistence, section and drawer navigation, preference/settings gates, dialogs and focus/Escape hierarchy (including nested selects), real key create/edit/delete, Usage's four scales and applied filters, real empty-data states, profile update/revert, logout/protected redirects, admin redirect, and billing paths that never claim an unpaid order is paid. Only exact, declared negative responses are tolerated; stale same-origin usage GET cancellations are narrowly tolerated.

Manual execution requires the email-catcher manifest produced by the fixture; a bare local preview has no Mailpit catcher and the gate fails closed.

```sh
# Use the CI/local fixture that provisions the pinned Mailpit and writes SUB2API_MANIFEST.
CSHELL_BASE_URL=http://127.0.0.1:18080 \
SUB2API_TEST_EMAIL=... SUB2API_TEST_PASSWORD=... \
SUB2API_ADMIN_EMAIL=... SUB2API_ADMIN_PASSWORD=... \
SUB2API_UPSTREAM_ID=<commit-or-image-digest> \
SUB2API_MANIFEST=<manifest.json> \
SUB2API_EMAIL_CATCHER=true \
node scripts/sub2api-browser.mjs
```


## Auth header locale label alignment — 2026-11-25

The compact auth-header language trigger now centers only the selected locale label; its listbox option labels remain start/left aligned and retain 44px hit targets. Verified against the refreshed real production bundle through Cshell at `127.0.0.1:18080`: selected `中文` computed `text-align:center`, both options computed `text-align:start`, option height 44px, theme control height 44px. The earlier computed-style check had loaded a stale server bundle; verification was repeated after `pnpm --dir web build` and browser reload.

Frontend verification: `lint:check`, `typecheck`, **21 test files / 142 tests**, and `git diff --check` passed. The specific alignment was verified in the real browser.

## Auth refresh and cross-tab session identity

Contract and identity rules:

- `/auth/refresh` is pinned to the actual token-only response (`access_token`, `refresh_token`, `expires_in`, `token_type`; no `user`). The store preserves the authenticated user/role from the live session (or the stored user of the same session) across every refresh, rotation, storage event, and reload; a legacy literal-`undefined` refresh token is normalized instead of spent, and a malformed success response (missing/empty tokens) is rejected before any state or storage write.
- Every authenticated request is bound to the logical session that started it (`auth_session_id`, minted at login and lazily for legacy sessions, preserved across rotations). Request identity is captured in-process; the persisted owner is the authority every check compares against, so a stale view's request cannot start, refresh, replay, or commit a result with another session's credentials — including a relogin of the same user — even before the storage event arrives.
- Refresh single-flight is keyed by logical session; a definitive rejection (HTTP/envelope 401 or pinned invalid-grant reason) clears storage only when the persisted owner is still the session that began the refresh.
- Logout invalidates the old session up front (early refs+storage clear; the upstream call carries the captured old Bearer with `auth:false`), and the lock-queued final clear is identity-guarded: a login that lands before the queued cleanup runs — same tab or another tab — is never wiped. Where Web Locks are unavailable the same guards run unlocked; the lock wrapper also no longer double-executes the operation when the operation itself throws.
- Other tabs on protected views leave them on logout/relogin: the app root keys protected route rendering by logical session (remount on identity change), renders protected routes only while authenticated, and navigates to login (logout) or the workspace (account switch) via the storage event, so a previous account's protected data is not shown after a switch. Admin upstream redirect behavior is unchanged. Async view updates (e.g. profile saves) are session-guarded centrally through the request identity check.

Focused Vitest coverage (`auth-store.spec.ts`, `api-client.spec.ts`, `profile-binding.spec.ts`, `shell.spec.ts`, and the app-root session-mount spec): token-only refresh preserving user/role, malformed-response rejection, legacy-undefined normalization, same-session rotation across locks/storage, queued-cleanup vs later login (same tab and cross-tab), stale-bound refresh refusal with deterministic no-live-account ordering, post-401 replay with a switched persisted session, post-parse success drop, profile-view remount/guard behavior, and protected-route logout/remount under storage changes.

Real-browser coverage (`scripts/sub2api-browser.mjs`, producing only exact declared negatives and sanitized errors): OTP registration through the isolated Mailpit provisions its own unique account for the registration flow. Separately, the token-refresh check logs in anew with the regular CI fixture account, replaces a single outgoing profile `Authorization` header with an invalid value before it reaches the real Sub2API (stored tokens stay intact in storage, and no response is fabricated), then asserts the production frontend's real 401 → refresh → retried profile → protected-route reload sequence: the real endpoint returns 200, the refresh token rotates, the stored user is unchanged, and the workspace stays authenticated across a reload. Additional production checks exercise logout/protected redirects and the admin handoff.

Web Locks serialize refresh across tabs where available; the unlocked fallback has no cross-tab lock and instead verifies the persisted identity and token on every read, so its correctness rests on those persisted checks rather than on mutual exclusion.
