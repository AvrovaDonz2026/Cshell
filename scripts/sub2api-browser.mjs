#!/usr/bin/env node
/**
 * Real-backend browser gate for the production `web/dist` served by Cshell.
 *
 * Cshell serves the downloaded production build and reverse-proxies a real
 * Sub2API reachable at CSHELL_BASE_URL. There is no API mocking, no fixture
 * server and no interception or fabrication of business responses: every
 * assertion below is made against the deployed backend. The only routing
 * rules are a loopback guard that aborts non-loopback destinations (so a
 * leaked external dependency fails loudly instead of silently leaving the
 * machine) and, in one dedicated check, a one-shot request-side rewrite of a
 * single same-origin `Authorization` header before forwarding to the real
 * backend — the backend still decides every status, and persisted
 * credentials are never changed.
 *
 * Required environment:
 *   CSHELL_BASE_URL                default http://127.0.0.1:18080 (loopback only)
 *   SUB2API_TEST_EMAIL/PASSWORD    non-admin account used for the whole user flow
 *   SUB2API_ADMIN_EMAIL/PASSWORD   administrator account, redirect check only
 *   SUB2API_UPSTREAM_ID            commit or image digest, recorded as evidence
 * Optional:
 *   SUB2API_BROWSER_ARTIFACTS      default artifacts/sub2api-browser
 *   CHROME_PATH / WORKSPACE_CHROME optional Chrome executable
 *
 * The gate never skips: an unreachable Cshell, a non-ready upstream, missing
 * credentials or an enabled interactive captcha is a hard failure. Expected
 * negative HTTP responses must be declared by exact method, path, status and
 * count; every other runtime, console, request or HTTP error fails the run.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { access, mkdir, open, readFile, unlink, writeFile } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const root = fileURLToPath(new URL('../', import.meta.url))
const webPkg = path.join(root, 'web/package.json')

/* --------------------------------------------------------------- fail closed */

function failConfig(message) {
  throw new Error(message)
}

const rawBase = (process.env.CSHELL_BASE_URL || 'http://127.0.0.1:18080').replace(/\/+$/, '')
let parsedBase
try {
  parsedBase = new URL(rawBase)
} catch {
  failConfig(`CSHELL_BASE_URL is not a valid URL: ${rawBase}`)
}
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
  failConfig('CSHELL_BASE_URL must be an http(s) loopback origin')
}
if (!LOOPBACK.has(parsedBase.hostname)) {
  failConfig(
    `CSHELL_BASE_URL must be loopback (127.0.0.1, localhost or [::1]); got ${parsedBase.hostname}`,
  )
}
if (parsedBase.pathname !== '/' || parsedBase.search || parsedBase.hash) {
  failConfig('CSHELL_BASE_URL must be an origin without path, query or fragment')
}
const baseUrl = parsedBase.origin
const baseOrigin = parsedBase.origin
const sensitiveDiagnosticValues = new Set()

const env = {
  email: process.env.SUB2API_TEST_EMAIL || '',
  password: process.env.SUB2API_TEST_PASSWORD || '',
  adminEmail: process.env.SUB2API_ADMIN_EMAIL || '',
  adminPassword: process.env.SUB2API_ADMIN_PASSWORD || '',
  upstream: process.env.SUB2API_UPSTREAM_ID || '',
}
const missing = [
  ['SUB2API_TEST_EMAIL', env.email],
  ['SUB2API_TEST_PASSWORD', env.password],
  ['SUB2API_ADMIN_EMAIL', env.adminEmail],
  ['SUB2API_ADMIN_PASSWORD', env.adminPassword],
]
  .filter(([, value]) => !value)
  .map(([name]) => name)
if (missing.length) failConfig(`Missing required environment: ${missing.join(', ')}`)
if (env.email.toLowerCase() === env.adminEmail.toLowerCase()) {
  failConfig('SUB2API_TEST_EMAIL must be a non-admin account distinct from SUB2API_ADMIN_EMAIL')
}
if (!env.upstream) failConfig('Missing required environment: SUB2API_UPSTREAM_ID')
const emailCatcherFlag = process.env.SUB2API_EMAIL_CATCHER
let emailCatcherRequired = false
let provisioner = null
if (emailCatcherFlag !== undefined) {
  try {
    provisioner = await import('./sub2api-ci-upstream.mjs')
  } catch {
    failConfig('SUB2API_EMAIL_CATCHER requires the provisioner helpers')
  }
  if (typeof provisioner.emailCatcherEnabled !== 'function') {
    failConfig('SUB2API_EMAIL_CATCHER requires provisioner export emailCatcherEnabled')
  }
  try {
    emailCatcherRequired = provisioner.emailCatcherEnabled(process.env)
  } catch {
    failConfig('SUB2API_EMAIL_CATCHER must be exactly "true" or "false" when set')
  }
}
const EMAIL_REGISTRATION_CHECK = 'real email registration is delivered, authenticated, and password-login capable'
let emailCatcher = null
let emailCatcherManifest = null
let configureEmailVerification = null
if (emailCatcherRequired) {
  const manifestPath = process.env.SUB2API_MANIFEST
  if (!manifestPath) failConfig('SUB2API_EMAIL_CATCHER=true requires SUB2API_MANIFEST')
  try {
    emailCatcherManifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  } catch {
    failConfig('SUB2API_EMAIL_CATCHER=true requires a readable JSON manifest')
  }
  if (!emailCatcherManifest || typeof emailCatcherManifest !== 'object' || Array.isArray(emailCatcherManifest)) {
    failConfig('SUB2API_EMAIL_CATCHER=true requires a manifest object')
  }
  if (typeof provisioner.loadEmailCatcher !== 'function' || typeof provisioner.configureEmailVerification !== 'function') {
    failConfig('SUB2API_EMAIL_CATCHER=true requires loadEmailCatcher and configureEmailVerification')
  }
  try {
    emailCatcher = await provisioner.loadEmailCatcher(process.env)
  } catch {
    failConfig('SUB2API_EMAIL_CATCHER=true requires an available isolated Mailpit catcher')
  }
  let mailpitUrl
  try {
    mailpitUrl = new URL(emailCatcher?.apiUrl)
  } catch {
    failConfig('SUB2API_EMAIL_CATCHER=true requires a valid loopback Mailpit API URL')
  }
  if (
    mailpitUrl.protocol !== 'http:' || !LOOPBACK.has(mailpitUrl.hostname) ||
    mailpitUrl.pathname !== '/' || mailpitUrl.search || mailpitUrl.hash ||
    mailpitUrl.username || mailpitUrl.password
  ) {
    failConfig('SUB2API_EMAIL_CATCHER=true requires a loopback Mailpit HTTP origin')
  }
  if (
    typeof emailCatcher.username !== 'string' || !emailCatcher.username ||
    typeof emailCatcher.password !== 'string' || !emailCatcher.password ||
    emailCatcher.recipientDomain !== 'example.invalid'
  ) {
    failConfig('SUB2API_EMAIL_CATCHER=true requires isolated Mailpit credentials and recipient domain')
  }
  emailCatcher = { ...emailCatcher, apiUrl: mailpitUrl.origin }
  configureEmailVerification = provisioner.configureEmailVerification
  sensitiveDiagnosticValues.add(emailCatcher.username)
  sensitiveDiagnosticValues.add(emailCatcher.password)
}

const artifactsDir = path.resolve(
  root,
  process.env.SUB2API_BROWSER_ARTIFACTS || 'artifacts/sub2api-browser',
)
await mkdir(artifactsDir, { recursive: true })

async function loadPlaywright() {
  try {
    await access(webPkg, fsConstants.R_OK)
    return createRequire(webPkg)('playwright')
  } catch {
    throw new Error(
      'playwright not found under web/; install web dependencies (pnpm --dir web install) first',
    )
  }
}

const { chromium } = await loadPlaywright()

/* ------------------------------------------------------------- sanitization */

const SECRET_PARAMS =
  /^(?:token|access_token|refresh_token|id_token|resume_token|authorization|password|old_password|new_password|secret|api[_-]?key|key|code|verify_code|turnstile_token)$/i
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi
const QUERY_SECRET = new RegExp(
  '([?&](?:token|access_token|refresh_token|id_token|resume_token|authorization|password|secret|api[_-]?key|key|code|verify_code|turnstile_token)=)[^&#\\s]+',
  'gi',
)

/** Redact bearer tokens, configured credentials and secret query parameters. */
function redactText(value) {
  let text = String(value)
    .replace(BEARER, 'Bearer [REDACTED]')
    .replace(QUERY_SECRET, '$1[REDACTED]')
  for (const secret of sensitiveDiagnosticValues) {
    if (!secret) continue
    for (const variant of new Set([secret, encodeURIComponent(secret)])) {
      text = text.split(variant).join('[REDACTED]')
    }
  }
  return text
}
/** Redact credentials and secret query parameters from a URL. */
function redactUrl(value) {
  try {
    const url = new URL(value)
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_PARAMS.test(key)) url.searchParams.set(key, '[REDACTED]')
    }
    url.username = ''
    url.password = ''
    return redactText(url.toString())
  } catch {
    return redactText(value)
  }
}

/* ------------------------------------------------------------------- report */

const report = {
  scope:
    'real Sub2API through the Cshell proxy plus production web/dist; no API mocks, no fixtures, no business-response interception',
  base: baseUrl,
  upstream: env.upstream,
  startedAt: new Date().toISOString(),
  browser: null,
  preflight: [],
  settings: null,
  unauthenticatedProfileStatus: null,
  /** Status a rejected login returns; learned from a synthetic identity, not the test account. */
  wrongPasswordStatus: null,
  sessionObserved: null,
  checks: [],
  failures: [],
  runtimeErrors: [],
  consoleErrors: [],
  requestFailures: [],
  httpFailures: [],
  unexpectedExternalRequests: [],
  toleratedStaleUsageAborts: [],
  expectedNegatives: [],
  /** Upstream admin UI is out of scope (never crawled); its noise is recorded only. */
  adminDiagnostics: [],
  emailRegistration: {
    required: emailCatcherRequired,
    stages: [],
    failureStage: null,
    restored: false,
  },
  screenshots: [],
  passed: false,
}

const resultsPath = path.join(artifactsDir, 'results.json')
const flush = async () =>
  writeFile(resultsPath, JSON.stringify({ ...report, inProgress: true }, null, 2))
await flush()

const lockPath = path.join(artifactsDir, 'browser.lock')
async function acquireLock() {
  try {
    const lock = await open(lockPath, 'wx')
    await lock.writeFile(String(process.pid))
    await lock.close()
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const pid = Number(await readFile(lockPath, 'utf8').catch(() => '0'))
    let alive = false
    if (pid > 0) {
      try {
        process.kill(pid, 0)
        alive = true
      } catch {
        alive = false
      }
    }
    if (alive) throw new Error(`Another sub2api browser gate owns ${lockPath}: pid ${pid}`)
    await unlink(lockPath)
    const lock = await open(lockPath, 'wx')
    await lock.writeFile(String(process.pid))
    await lock.close()
  }
}
await acquireLock()

/* --------------------------------------------------------------- preflight */

async function request(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    redirect: 'follow',
    signal: AbortSignal.timeout(20_000),
    ...options,
    headers: {
      accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
      ...(options.headers || {}),
    },
  })
  const text = await response.text()
  return { response, text }
}

function recordPreflight(name, details) {
  report.preflight.push({ name, passed: true, ...details })
  console.log('PASS preflight:', name)
}

function envelope(text, label) {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`${label} was not JSON; Cshell API forwarding is broken`)
  }
  assert.equal(typeof body.code, 'number', `${label} is not a Cshell API envelope`)
  assert.equal(body.code, 0, `${label} envelope code ${body.code}: ${redactText(body.message)}`)
  return body.data
}

/** Abort any destination that is not the Cshell loopback origin. */
async function guardExternal(context) {
  await context.route('**/*', async (route) => {
    let url
    try {
      url = new URL(route.request().url())
    } catch {
      await route.abort()
      return
    }
    if (url.protocol === 'data:' || url.protocol === 'blob:') {
      await route.continue()
      return
    }
    if (url.origin !== baseOrigin) {
      await route.abort()
      return
    }
    await route.continue()
  })
}

async function preflight() {
  let health
  try {
    health = await request('/_cshell/health', { headers: { accept: 'text/plain' } })
  } catch (error) {
    throw new Error(
      `Cshell at ${baseUrl} is unreachable (/_cshell/health: ${redactText(error?.message || error)}). ` +
        'This gate never skips: start Cshell against a reachable Sub2API, or set CSHELL_BASE_URL.',
    )
  }
  assert.equal(health.response.status, 200, `/_cshell/health returned ${health.response.status}`)
  assert.match(health.text, /ok/i, '/_cshell/health did not report ok')
  recordPreflight('cshell health', { status: 200 })

  const ready = await request('/_cshell/ready', { headers: { accept: 'text/plain' } })
  assert.equal(
    ready.response.status,
    200,
    `/_cshell/ready returned ${ready.response.status}; the Sub2API upstream is not ready`,
  )
  assert.match(ready.text, /ready/i, '/_cshell/ready did not report readiness')
  recordPreflight('sub2api upstream ready', { status: 200 })

  const index = await request('/', { headers: { accept: 'text/html' } })
  assert.equal(index.response.status, 200, `/ returned ${index.response.status}`)
  assert.ok(
    String(index.response.headers.get('content-type') || '').includes('text/html'),
    '/ was not served as HTML',
  )
  assert.match(index.text, /<div id="app"><\/div>/, '/ did not serve the production SPA shell')
  const assetRefs = [
    ...new Set(
      [...index.text.matchAll(/(?:src|href)="(\/_cshell\/[^"]+)"/g)].map((match) => match[1]),
    ),
  ]
  assert.ok(assetRefs.length > 0, 'production index.html does not reference /_cshell/ assets')
  assert.ok(
    assetRefs.some((ref) => ref.startsWith('/_cshell/assets/')),
    'production index.html does not reference /_cshell/assets/',
  )
  recordPreflight('production SPA HTML', { status: 200, assets: assetRefs.length })

  for (const ref of assetRefs) {
    const asset = await request(ref)
    assert.equal(asset.response.status, 200, `${ref} returned ${asset.response.status} (expected 200)`)
    assert.ok(asset.text.length > 0, `${ref} was empty`)
  }
  recordPreflight('production /_cshell/ assets', { assets: assetRefs })

  for (const route of ['/dashboard', '/login']) {
    const deep = await request(route, { headers: { accept: 'text/html' } })
    assert.equal(deep.response.status, 200, `${route} returned ${deep.response.status}`)
    assert.match(deep.text, /<div id="app"><\/div>/, `${route} did not serve the SPA shell`)
  }
  recordPreflight('SPA deep links', { routes: ['/dashboard', '/login'] })

  const settings = envelope(
    (await request('/api/v1/settings/public')).text,
    '/api/v1/settings/public',
  )
  assert.ok(settings && typeof settings === 'object', 'settings/public has no data object')
  report.settings = {
    site_name: settings.site_name ?? null,
    registration_enabled: settings.registration_enabled === true,
    email_verify_enabled: settings.email_verify_enabled === true,
    payment_enabled: settings.payment_enabled === true,
    subscription_enabled: settings.subscription_enabled === true,
    turnstile_enabled: settings.turnstile_enabled === true,
    tencent_captcha_enabled: settings.tencent_captcha_enabled === true,
    aliyun_captcha_enabled: settings.aliyun_captcha_enabled === true,
  }
  recordPreflight('API forwarding', { route: '/api/v1/settings/public', status: 200 })

  assert.equal(
    report.settings.registration_enabled,
    true,
    'real backend registration must be enabled for browser registration coverage',
  )
  assert.equal(
    report.settings.email_verify_enabled,
    false,
    'browser registration requires email verification to be disabled',
  )

  if (
    report.settings.turnstile_enabled ||
    report.settings.tencent_captcha_enabled ||
    report.settings.aliyun_captcha_enabled
  ) {
    throw new Error(
      'captcha is enabled on the real backend; this browser gate cannot solve interactive captchas. ' +
        'Configure the CI deployment with captcha disabled for the generated test accounts.',
    )
  }

  const anonymous = await request('/api/v1/user/profile')
  assert.ok(
    anonymous.response.status === 401 || anonymous.response.status === 403,
    `unauthenticated profile must be rejected, got ${anonymous.response.status}`,
  )
  report.unauthenticatedProfileStatus = anonymous.response.status
  recordPreflight('authenticated API is protected', { status: anonymous.response.status })

  // Learn the status a rejected login returns. A synthetic identity is used so the
  // real test account never consumes a lockout counter; the browser phase can then
  // declare a precise expected negative instead of guessing a status.
  const synthetic = `cshell-browser-negative-${randomUUID()}@example.invalid`
  const wrong = await request('/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: synthetic, password: `not-the-password-${Date.now()}` }),
  })
  const configuredNegativeStatus = process.env.SUB2API_NEGATIVE_LOGIN_STATUS
  const validAuthRejections = [400, 401, 403, 422]
  if (configuredNegativeStatus) {
    const expectedStatus = Number(configuredNegativeStatus)
    assert.ok(
      validAuthRejections.includes(expectedStatus),
      'SUB2API_NEGATIVE_LOGIN_STATUS must be one of 400, 401, 403 or 422',
    )
    assert.equal(
      wrong.response.status,
      expectedStatus,
      'synthetic login rejection did not match SUB2API_NEGATIVE_LOGIN_STATUS',
    )
    report.wrongPasswordStatus = expectedStatus
  } else {
    assert.ok(
      validAuthRejections.includes(wrong.response.status),
      `a rejected login must return 400/401/403/422, got ${wrong.response.status}; ` +
        'set SUB2API_NEGATIVE_LOGIN_STATUS only when the backend contract explicitly declares it.',
    )
    report.wrongPasswordStatus = wrong.response.status
  }
  report.wrongPasswordStatus = wrong.response.status
  recordPreflight('rejected login status is observable', { status: wrong.response.status })
}

/* ----------------------------------------------------------------- tracking */

const RESOURCE_FAILURE = /^Failed to load resource: the server responded with a status of (\d{3})/

function normalizerFor(tracker) {
  if (tracker.gating) {
    return {
      runtime: (entry) => report.runtimeErrors.push(entry),
      console: (entry) => report.consoleErrors.push(entry),
      request: (entry) => report.requestFailures.push(entry),
      http: (entry) => report.httpFailures.push(entry),
      external: (entry) => report.unexpectedExternalRequests.push(entry),
    }
  }
  return {
    runtime: (entry) => report.adminDiagnostics.push({ kind: 'pageerror', ...entry }),
    console: (entry) => report.adminDiagnostics.push({ kind: 'console', ...entry }),
    request: (entry) => report.adminDiagnostics.push({ kind: 'requestfailed', ...entry }),
    http: (entry) => report.adminDiagnostics.push({ kind: 'http', ...entry }),
    external: (entry) => report.adminDiagnostics.push({ kind: 'external', ...entry }),
  }
}

/**
 * Declare an expected negative HTTP response by exact method, path, status and
 * count. The returned handle asserts the declared count actually happened and
 * then stops tolerating the response, so an unrelated later failure still fails.
 */
function expectNegative(tracker, spec) {
  assert.ok(spec.method && spec.pathname, 'expectation needs a method and pathname')
  assert.ok(Number.isInteger(spec.status), 'expectation needs an integer status')
  const count = spec.count ?? 1
  assert.ok(count > 0, 'expectation count must be positive')
  const expectation = {
    method: spec.method,
    pathname: spec.pathname,
    status: spec.status,
    count,
    seen: 0,
    consoles: 0,
  }
  tracker.expected.push(expectation)
  const record = {
    phase: tracker.phase,
    method: expectation.method,
    pathname: expectation.pathname,
    status: expectation.status,
    count: expectation.count,
    observed: 0,
  }
  report.expectedNegatives.push(record)
  return {
    dispose() {
      const index = tracker.expected.indexOf(expectation)
      if (index >= 0) tracker.expected.splice(index, 1)
      record.observed = expectation.seen
      return { seen: expectation.seen, consoles: expectation.consoles, expected: count }
    },
  }
}

function track(page, phase, { gating = true, allowExternal = false } = {}) {
  const tracker = { phase, gating, allowExternal, expected: [] }
  const sink = normalizerFor(tracker)

  page.on('pageerror', (error) => {
    sink.runtime({
      phase,
      url: redactUrl(page.url()),
      error: redactText(error?.stack || error?.message || error),
    })
  })

  page.on('console', (message) => {
    if (message.type() !== 'error') return
    const text = message.text()
    const location = message.location()
    const resourceMatch = RESOURCE_FAILURE.exec(text)
    if (resourceMatch && location.url) {
      try {
        const url = new URL(location.url)
        const status = Number(resourceMatch[1])
        const expectation = tracker.expected.find(
          (candidate) =>
            url.origin === baseOrigin &&
            candidate.pathname === url.pathname &&
            candidate.status === status &&
            candidate.consoles < candidate.count,
        )
        if (expectation) {
          expectation.consoles += 1
          return
        }
      } catch {
        // fall through and record the console error strictly
      }
    }
    sink.console({
      phase,
      url: redactUrl(page.url()),
      location: location.url ? redactUrl(location.url) : null,
      text: redactText(text),
    })
  })

  page.on('requestfailed', (request) => {
    const error = request.failure()?.errorText || 'request failed'
    let url
    try {
      url = new URL(request.url())
    } catch {
      return
    }
    if (url.origin !== baseOrigin) {
      if (!allowExternal) {
        sink.external({
          phase,
          method: request.method(),
          url: redactUrl(request.url()),
          error: redactText(error),
        })
      }
      return
    }
    // The SPA deliberately aborts stale usage/trend fetches when filters or the
    // heatmap scale change. Only those same-origin GET aborts are tolerated;
    // every other request failure stays fatal.
    if (
      error === 'net::ERR_ABORTED' &&
      request.method() === 'GET' &&
      url.pathname.startsWith('/api/v1/usage')
    ) {
      report.toleratedStaleUsageAborts.push({
        phase,
        method: request.method(),
        pathname: url.pathname,
        error,
      })
      return
    }
    sink.request({
      phase,
      method: request.method(),
      url: redactUrl(request.url()),
      error: redactText(error),
    })
  })

  page.on('response', (response) => {
    if (response.status() < 400) return
    const request = response.request()
    let url
    try {
      url = new URL(response.url())
    } catch {
      return
    }
    if (url.origin !== baseOrigin) {
      if (!allowExternal) {
        sink.http({
          phase,
          method: request.method(),
          url: redactUrl(response.url()),
          status: response.status(),
        })
      }
      return
    }
    const expectation = tracker.expected.find(
      (candidate) =>
        candidate.method === request.method() &&
        candidate.pathname === url.pathname &&
        candidate.status === response.status() &&
        candidate.seen < candidate.count,
    )
    if (expectation) {
      expectation.seen += 1
      return
    }
    sink.http({
      phase,
      method: request.method(),
      url: redactUrl(response.url()),
      status: response.status(),
    })
  })

  return tracker
}

/* ------------------------------------------------------------------ helpers */

async function settle(page, extraMs = 150) {
  await page.waitForLoadState('networkidle', { timeout: 25_000 }).catch(() => {})
  if (extraMs > 0) await page.waitForTimeout(extraMs)
}

async function check(name, fn, page) {
  try {
    const details = await fn()
    report.checks.push({ name, passed: true, ...(details || {}) })
    console.log('PASS', name)
  } catch (error) {
    report.failures.push({ name, error: redactText(error?.stack || error) })
    report.checks.push({ name, passed: false })
    console.error('FAIL', name, redactText(error?.message || error))
    if (page) {
      const file = `failure-${name.replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 60)}.png`
      const saved = await page
        .screenshot({ path: path.join(artifactsDir, file), fullPage: true })
        .then(() => true)
        .catch(() => false)
      if (saved) report.screenshots.push(file)
    }
  } finally {
    await flush()
  }
}

async function screenshot(page, name) {
  const file = `${name}.png`
  await page.screenshot({ path: path.join(artifactsDir, file), fullPage: true })
  report.screenshots.push(file)
}

async function assertNoOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    path: location.pathname,
    width: window.innerWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }))
  assert.ok(
    metrics.scrollWidth <= metrics.width + 1,
    `${label}: horizontal overflow at ${metrics.path} (${metrics.scrollWidth} > ${metrics.width})`,
  )
  return metrics
}

async function gotoRoute(page, route) {
  await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await settle(page)
}

async function fillLogin(page, email, password) {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
  await page.locator('form input[type="email"]').waitFor()
  await page.locator('form input[type="email"]').fill(email)
  await page.locator('form input[type="password"]').fill(password)
  await page
    .waitForFunction(
      () => {
        const button = document.querySelector('form button[type="submit"]')
        return Boolean(button) && !button.disabled
      },
      null,
      { timeout: 30_000 },
    )
    .catch(() => {
      throw new Error(
        'login submit stayed disabled: public settings failed to load or a captcha is required',
      )
    })
}

async function waitForWorkspace(page) {
  // `.cshell-user-workspace` is also on the auth split, so the authenticated
  // shell is identified by the app shell plus its content landmark.
  await page.locator('.app-shell').waitFor({ timeout: 30_000 })
  await page.locator('main.shell-content').first().waitFor({ timeout: 30_000 })
}

function mailpitRecipients(message) {
  const values = Array.isArray(message?.To) ? message.To : typeof message?.To === 'string' ? [message.To] : []
  return values
    .map((recipient) => typeof recipient === 'string' ? recipient : recipient?.Address)
    .filter((recipient) => typeof recipient === 'string')
}

async function mailpitApi(pathname) {
  const authorization = `Basic ${Buffer.from(`${emailCatcher.username}:${emailCatcher.password}`).toString('base64')}`
  let response
  try {
    response = await fetch(new URL(pathname, `${emailCatcher.apiUrl}/`), {
      headers: { accept: 'application/json', authorization },
      signal: AbortSignal.timeout(8_000),
    })
  } catch {
    throw new Error('isolated Mailpit API was unavailable')
  }
  if (!response.ok) throw new Error(`isolated Mailpit API returned HTTP ${response.status}`)
  try {
    return await response.json()
  } catch {
    throw new Error('isolated Mailpit API returned malformed JSON')
  }
}

async function waitForEmailCode(recipient, sentAt, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const query = new URLSearchParams({ query: `to:"${recipient}"`, limit: '10' })
    const search = await mailpitApi(`/api/v1/search?${query}`)
    if (!Array.isArray(search?.messages)) throw new Error('Mailpit search response was malformed')
    const matches = search.messages.filter((message) => {
      const createdAt = Date.parse(message?.Created ?? '')
      return (
        Number.isFinite(createdAt) && createdAt >= sentAt - 1_000 &&
        mailpitRecipients(message).some((address) => address.toLowerCase() === recipient.toLowerCase())
      )
    })
    if (matches.length > 1) throw new Error('multiple fresh messages matched the unique OTP recipient')
    if (matches.length === 1) {
      const messageId = matches[0]?.ID
      if (typeof messageId !== 'string' || !messageId) throw new Error('Mailpit message identifier was missing')
      const message = await mailpitApi(`/api/v1/message/${encodeURIComponent(messageId)}`)
      if (!mailpitRecipients(message).some((address) => address.toLowerCase() === recipient.toLowerCase())) {
        throw new Error('Mailpit message recipient did not match the unique OTP recipient')
      }
      const text = typeof message?.Text === 'string' ? message.Text : ''
      const codes = [...new Set([...text.matchAll(/\b(\d{6})\b/g)].map((match) => match[1]))]
      if (codes.length !== 1) throw new Error('OTP email Text did not contain exactly one six-digit code')
      return codes[0]
    }
    await new Promise((resolve) => setTimeout(resolve, 750))
  }
  throw new Error('OTP email was not delivered before the deadline')
}

async function assertPublicEmailVerification(expected) {
  const settings = envelope(
    (await request('/api/v1/settings/public')).text,
    'public email verification settings',
  )
  assert.equal(settings.email_verify_enabled, expected, 'public email verification setting did not match')
}

async function realEmailRegistrationFlow() {
  const registrationEmail = `cshell-browser-${randomUUID()}@${emailCatcher.recipientDomain}`
  const registrationPassword = `CshellOtp-${randomUUID()}-aA1!`
  const transientSecrets = [registrationEmail, registrationPassword]
  for (const secret of transientSecrets) sensitiveDiagnosticValues.add(secret)
  let registrationContext = null
  let loginContext = null
  let stage = 'configure-on'
  let primaryError = null
  let restoreError = null
  let registeredProfile = null

  try {
    report.emailRegistration.stages.push(stage)
    let enabledSettings
    try {
      enabledSettings = await configureEmailVerification(emailCatcherManifest, true, process.env)
    } catch {
      throw new Error('Mailpit email verification could not be enabled and read back')
    }
    assert.equal(enabledSettings?.emailVerificationEnabled, true, 'provisioner did not read back email verification enabled')
    assert.equal(enabledSettings?.adminSettingsVerified, true, 'provisioner did not verify admin email settings')
    assert.equal(enabledSettings?.publicSettingsVerified, true, 'provisioner did not verify public email settings')
    await assertPublicEmailVerification(true)

    stage = 'send-verification-code'
    report.emailRegistration.stages.push(stage)
    registrationContext = await browser.newContext({ locale: 'en-US', timezoneId: 'UTC' })
    await guardExternal(registrationContext)
    const registrationPage = await registrationContext.newPage()
    registrationPage.setDefaultTimeout(30_000)
    registrationPage.setDefaultNavigationTimeout(60_000)
    track(registrationPage, 'real-email-registration')
    await registrationPage.goto(`${baseUrl}/register`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    const emailInput = registrationPage.locator('form input[type="email"]')
    const passwordInputs = registrationPage.locator('form input[type="password"]')
    const codeInput = registrationPage.locator('form input[autocomplete="one-time-code"]')
    const sendButton = registrationPage.locator('form .row button[type="button"]')
    const submitButton = registrationPage.locator('form button[type="submit"]')
    await emailInput.waitFor()
    assert.equal(await passwordInputs.count(), 2, 'registration should request password and confirmation')
    await emailInput.fill(registrationEmail)
    await passwordInputs.nth(0).fill(registrationPassword)
    await passwordInputs.nth(1).fill(registrationPassword)
    await codeInput.waitFor()
    assert.equal(await codeInput.evaluate((input) => input.required), true, 'verification code field was not required')
    assert.equal(await codeInput.evaluate((input) => input.validity.valueMissing), true, 'verification code field was not empty before delivery')
    assert.equal(await submitButton.isDisabled(), true, 'registration was enabled before code delivery')

    const sendResponse = registrationPage.waitForResponse(
      (candidate) =>
        new URL(candidate.url()).pathname === '/api/v1/auth/send-verify-code' &&
        candidate.request().method() === 'POST',
      { timeout: 30_000 },
    )
    const sentAt = Date.now()
    await sendButton.click()
    assert.equal((await sendResponse).status(), 200, 'send verification code endpoint did not return success')
    await registrationPage.waitForFunction(() => {
      const button = document.querySelector('form .row button[type="button"]')
      const text = button?.textContent?.trim() || ''
      return Boolean(button) && (/^\d+s$/.test(text) || text === 'Resend code')
    }, null, { timeout: 10_000 })

    stage = 'deliver-and-enter-code'
    report.emailRegistration.stages.push(stage)
    const code = await waitForEmailCode(registrationEmail, sentAt)
    transientSecrets.push(code)
    sensitiveDiagnosticValues.add(code)
    await codeInput.fill(code)
    await registrationPage.waitForFunction(() => {
      const button = document.querySelector('form button[type="submit"]')
      return Boolean(button) && !button.disabled
    }, null, { timeout: 30_000 })

    stage = 'register-and-authenticate'
    report.emailRegistration.stages.push(stage)
    const registerResponse = registrationPage.waitForResponse(
      (candidate) =>
        new URL(candidate.url()).pathname === '/api/v1/auth/register' &&
        candidate.request().method() === 'POST',
      { timeout: 30_000 },
    )
    await submitButton.click()
    assert.equal((await registerResponse).status(), 200, 'real register endpoint did not return success')
    await registrationPage.waitForURL((url) => url.pathname === '/dashboard', { timeout: 60_000 })
    await waitForWorkspace(registrationPage)
    const registrationToken = await storageValue(registrationPage, 'auth_token')
    assert.ok(registrationToken, 'registration did not persist an authenticated session')
    const registrationProfileResponse = await request('/api/v1/user/profile', {
      headers: { authorization: `Bearer ${registrationToken}` },
    })
    assert.equal(registrationProfileResponse.response.status, 200, 'registered profile endpoint did not return success')
    registeredProfile = envelope(registrationProfileResponse.text, 'registered user profile')
    assert.equal(registeredProfile.email, registrationEmail, 'registered profile identity did not match')
    assert.notEqual(registeredProfile.role, 'admin', 'real registration unexpectedly created an admin')

    stage = 'fresh-context-password-login'
    report.emailRegistration.stages.push(stage)
    loginContext = await browser.newContext({ locale: 'en-US', timezoneId: 'UTC' })
    await guardExternal(loginContext)
    const loginPage = await loginContext.newPage()
    loginPage.setDefaultTimeout(30_000)
    loginPage.setDefaultNavigationTimeout(60_000)
    track(loginPage, 'real-email-password-login')
    await fillLogin(loginPage, registrationEmail, registrationPassword)
    assert.equal(await storageValue(loginPage, 'auth_token'), null, 'fresh login context unexpectedly had an authenticated token')
    await loginPage.locator('form button[type="submit"]').click()
    await loginPage.waitForURL(
      (url) => url.pathname === '/dashboard' || url.pathname.startsWith('/admin'),
      { timeout: 60_000 },
    )
    assert.equal(new URL(loginPage.url()).pathname, '/dashboard', 'verified non-admin login did not reach the dashboard')
    await waitForWorkspace(loginPage)
    const loginToken = await storageValue(loginPage, 'auth_token')
    assert.ok(loginToken, 'password login did not persist an authenticated session')
    const loginProfileResponse = await request('/api/v1/user/profile', {
      headers: { authorization: `Bearer ${loginToken}` },
    })
    assert.equal(loginProfileResponse.response.status, 200, 'fresh-context profile endpoint did not return success')
    const loginProfile = envelope(loginProfileResponse.text, 'fresh-context login profile')
    assert.equal(loginProfile.email, registrationEmail, 'fresh-context login profile identity did not match')
    assert.equal(loginProfile.email, registeredProfile.email, 'password login did not authenticate the registered identity')
    assert.notEqual(loginProfile.role, 'admin', 'fresh-context login unexpectedly used an admin account')
  } catch (error) {
    report.emailRegistration.failureStage = stage
    primaryError = new Error(redactText(error?.stack || error?.message || error))
  } finally {
    report.emailRegistration.stages.push('restore-off')
    try {
      const restoredSettings = await configureEmailVerification(emailCatcherManifest, false, process.env)
      assert.equal(restoredSettings?.emailVerificationEnabled, false, 'provisioner did not read back email verification disabled')
      assert.equal(restoredSettings?.adminSettingsVerified, true, 'provisioner did not verify restored admin email settings')
      assert.equal(restoredSettings?.publicSettingsVerified, true, 'provisioner did not verify restored public email settings')
      await assertPublicEmailVerification(false)
      report.emailRegistration.restored = true
    } catch {
      report.emailRegistration.failureStage ||= 'restore-off'
      restoreError = new Error('Mailpit email verification could not be disabled and read back')
    }
    await loginContext?.close().catch(() => {})
    await registrationContext?.close().catch(() => {})
    for (const secret of transientSecrets) sensitiveDiagnosticValues.delete(secret)
  }

  if (primaryError && restoreError) {
    throw new Error(`${redactText(primaryError?.message || primaryError)}; ${restoreError.message}`)
  }
  if (restoreError) throw restoreError
  if (primaryError) throw primaryError
  return { delivered: true, registrationAuthenticated: true, passwordLoginVerified: true, restored: true }
}

/** Count of authenticated app shells; a guest/login page has none. */
async function appShellCount(page) {
  return page.locator('.app-shell').count()
}

async function loginAsUser(page) {
  await fillLogin(page, env.email, env.password)
  await page.locator('form button[type="submit"]').click()
  await page
    .waitForURL((url) => url.pathname === '/dashboard' || url.pathname.startsWith('/admin'), {
      timeout: 60_000,
    })
    .catch(() => {
      throw new Error(`login did not reach the workspace; still at ${redactUrl(page.url())}`)
    })
  assert.equal(
    new URL(page.url()).pathname,
    '/dashboard',
    'the non-admin test account was redirected to the upstream admin surface',
  )
  await waitForWorkspace(page)
  await settle(page)
}

async function keyRowNames(page) {
  return page
    .locator('li.key-row h2')
    .evaluateAll((nodes) => nodes.map((node) => (node.textContent || '').trim()))
}

/**
 * Locate a key row by exact name. The list reloads after a mutation, so this
 * first waits briefly for the name to appear on the current page and only then
 * paginates; a name that never appears returns null.
 */
async function findKeyRow(page, name) {
  const seen = async () => (await keyRowNames(page)).includes(name)
  try {
    await page.waitForFunction(
      (text) =>
        Array.from(document.querySelectorAll('li.key-row h2')).some(
          (node) => (node.textContent || '').trim() === text,
        ),
      name,
      { timeout: 10_000 },
    )
  } catch {
    // Not on this page; fall through to pagination.
  }
  for (let index = 0; index < 8; index += 1) {
    const position = (await keyRowNames(page)).indexOf(name)
    if (position >= 0) return page.locator('li.key-row').nth(position)
    const next = page.getByRole('button', { name: 'Next', exact: true })
    if ((await next.count()) === 0 || (await next.isDisabled())) return null
    await next.click()
    await settle(page)
    if (await seen()) return page.locator('li.key-row').nth((await keyRowNames(page)).indexOf(name))
  }
  return null
}

async function waitForKeyGone(page, name) {
  await page.waitForFunction(
    (text) =>
      !Array.from(document.querySelectorAll('li.key-row')).some((row) =>
        row.textContent.includes(text),
      ),
    name,
    { timeout: 20_000 },
  )
}

async function waitForSaved(page) {
  await page.getByText('Saved', { exact: true }).first().waitFor({ timeout: 20_000 })
}

async function storageValue(page, key) {
  return page.evaluate((name) => localStorage.getItem(name), key)
}

async function chooseLocale(page, scope, label) {
  await scope.locator('.cshell-select__trigger').click()
  const list = page.locator('body > .cshell-select__list')
  await list.waitFor()
  await list.locator('.cshell-select__option').filter({ hasText: label }).click()
  await list.waitFor({ state: 'hidden' }).catch(() => {})
}

const accessibleLabels = {
  en: {
    'usage.startDate': 'Start date', 'usage.endDate': 'End date', 'common.apply': 'Apply',
    'usage.viewLabel': 'View type', 'usage.scaleLabel': 'Heatmap time scale', 'usage.viewHeatmap': 'Heatmap', 'usage.viewLine': 'Line',
    'usage.scaleHour': 'Hour', 'usage.scaleMonth': 'Month', 'usage.scaleYear': 'Year', 'usage.scaleMultiYear': 'Multi-year',
    'usage.scaleHour': 'Hour', 'usage.scaleMonth': 'Month', 'usage.scaleYear': 'Year', 'usage.scaleMultiYear': 'Multi-year',
    'usage.empty': 'No usage data for this period', 'usage.metricTokens': 'Tokens',
    'purchase.empty': 'No plans available', 'keys.create': 'Create key',
  },
  ru: {
    'usage.startDate': 'Начальная дата', 'usage.endDate': 'Конечная дата', 'common.apply': 'Применить',
    'usage.viewLabel': 'Тип представления', 'usage.scaleLabel': 'Масштаб времени тепловой карты', 'usage.viewHeatmap': 'Тепловая карта', 'usage.viewLine': 'Линейный график',
    'usage.scaleHour': 'Час', 'usage.scaleMonth': 'Месяц', 'usage.scaleYear': 'Год', 'usage.scaleMultiYear': 'Несколько лет',
    'usage.empty': 'За этот период данных об использовании нет', 'usage.metricTokens': 'Токены',
    'purchase.empty': 'Доступных планов нет', 'keys.create': 'Создать ключ',
  },
  zh: {
    'usage.startDate': '开始日期', 'usage.endDate': '结束日期', 'common.apply': '应用',
    'usage.viewLabel': '视图类型', 'usage.scaleLabel': '热力图时间尺度', 'usage.viewHeatmap': '热力图', 'usage.viewLine': '折线图',
    'usage.scaleHour': '小时', 'usage.scaleMonth': '月', 'usage.scaleYear': '年', 'usage.scaleMultiYear': '多年',
    'usage.scaleHour': '小时', 'usage.scaleMonth': '月', 'usage.scaleYear': '年', 'usage.scaleMultiYear': '多年',
    'usage.empty': '该时段暂无用量数据', 'usage.metricTokens': 'Token',
    'purchase.empty': '暂无可用套餐', 'keys.create': '创建密钥',
  },
}

async function usageLabel(page, key) {
  const lang = await page.evaluate(() => document.documentElement.lang)
  const locale = Object.hasOwn(accessibleLabels, lang) ? lang : 'en'
  assert.ok(accessibleLabels[locale][key], `missing explicit accessible label ${key} for ${locale}`)
  return accessibleLabels[locale][key]
}

function billingEnabled() {
  return report.settings?.payment_enabled === true || report.settings?.subscription_enabled === true
}

async function assertNoPaidClaim(page, label) {
  assert.equal(
    await page.locator('.status--paid').count(),
    0,
    `${label}: rendered a paid order chip without any payment`,
  )
  assert.equal(
    await page.locator('.pending').count(),
    0,
    `${label}: opened a pending payment panel unexpectedly`,
  )
  assert.notEqual(
    new URL(page.url()).pathname,
    '/payment/result',
    `${label}: navigated to a payment result without a payment`,
  )
}

/* ------------------------------------------- ported acceptance matrix helpers */

// WCAG relative luminance in sRGB. Composite translucent ink over the
// measured opaque surface before computing its contrast.
function luminance(rgb) {
  const [r, g, b] = rgb.slice(0, 3).map((channel) => {
    const value = channel / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

function contrastRatio(ink, background) {
  const alpha = ink[3] / 255
  const paintedInk = ink.slice(0, 3).map((channel, i) => channel * alpha + background[i] * (1 - alpha))
  const a = luminance(paintedInk)
  const b = luminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

/** Measure actual element paint, not the values of the theme's design tokens. */
async function paintedSurface(locator, theme, label, { solid = false, markSelector = null } = {}) {
  assert.ok(theme === 'light' || theme === 'dark', `${label}: expected a known theme, got ${theme}`)
  await locator.waitFor({ state: 'visible' })
  const actual = await locator.evaluate((element, markSelector) => {
    // A detached pixel converts any computed CSS color syntax to sRGB/RGBA.
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 1
    const pixel = canvas.getContext('2d', { willReadFrequently: true })
    const rgba = (color) => {
      pixel.clearRect(0, 0, 1, 1)
      pixel.fillStyle = 'transparent'
      pixel.fillStyle = color
      pixel.fillRect(0, 0, 1, 1)
      return [...pixel.getImageData(0, 0, 1, 1).data]
    }

    const style = getComputedStyle(element)
    const rect = element.getBoundingClientRect()
    const mark = markSelector && element.querySelector(markSelector)
    let markInk = null
    if (mark) {
      const markStyle = getComputedStyle(mark)
      const stroke = mark.localName === 'path'
      const visible = markStyle.display !== 'none' && markStyle.visibility === 'visible'
      if (visible && (!stroke || parseFloat(markStyle.strokeWidth) > 0)) {
        markInk = rgba(stroke ? markStyle.stroke : markStyle.fill)
        markInk[3] *= Number(markStyle.opacity) * Number(stroke ? markStyle.strokeOpacity : markStyle.fillOpacity)
      }
    }
    return {
      background: style.backgroundColor,
      backgroundRgba: rgba(style.backgroundColor),
      backgroundImage: style.backgroundImage,
      opacity: Number(style.opacity),
      color: style.color,
      inkRgba: rgba(style.color),
      markInk,
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      viewportWidth: innerWidth,
      viewportHeight: innerHeight,
    }
  }, markSelector)
  assert.ok(actual.backgroundRgba[3] === 255 && actual.opacity === 1, `${label}: surface is not opaque`)
  const lightness = luminance(actual.backgroundRgba)
  assert.ok(theme === 'light' ? lightness > 0.5 : lightness < 0.15, `${label}: ${actual.background} does not read as ${theme}`)
  const contrast = contrastRatio(actual.inkRgba, actual.backgroundRgba)
  assert.ok(contrast >= 4.5, `${label}: text contrast is ${contrast.toFixed(2)}:1 (expected at least 4.5:1)`)
  assert.ok(actual.left >= -1 && actual.right <= actual.viewportWidth + 1, `${label}: surface exceeds the viewport`)
  if (solid) assert.equal(actual.backgroundImage, 'none', `${label}: sheet is not solid`)
  return actual
}

/** The authenticated dashboard has a textured workspace behind solid sheets. */
async function assertWorkspaceTheme(page, theme, label) {
  await page.waitForFunction(
    (expected) => document.documentElement.dataset.theme === expected,
    theme,
    { timeout: 20_000 },
  )
  const canvas = await paintedSurface(page.locator('.cshell-user-workspace.app-shell'), theme, `${label} canvas`)
  assert.notEqual(canvas.backgroundImage, 'none', `${label}: workspace canvas is missing its pattern`)
  const sheet = await paintedSurface(page.locator('section.dashboard-trend.panel'), theme, `${label} trend sheet`, { solid: true })
  assert.notDeepEqual(sheet.backgroundRgba, canvas.backgroundRgba, `${label}: trend sheet matches the canvas paint`)
  const metrics = await assertNoOverflow(page, label)
  return { ...metrics, ink: canvas.color, canvas: canvas.background, sheet: sheet.background }
}


/** Seed only UI preference keys; the real session is always created by a real login. */
async function seedPreferences(context, theme, { overwriteTheme = false } = {}) {
  await context.addInitScript((prefs) => {
    // Init scripts run on every document navigation: seed the matrix preference
    // once, then let the application own persistence across reloads.
    if (prefs.overwriteTheme || localStorage.getItem('cshell_theme') === null) {
      localStorage.setItem('cshell_theme', prefs.theme)
    }
    if (localStorage.getItem('cshell_locale') === null) localStorage.setItem('cshell_locale', 'en')
  }, { theme, overwriteTheme })
}

/**
 * A guest context. `system` is the emulated OS colour scheme: the app only stores
 * light/dark (there is no "system" theme mode in web/src/stores/theme.ts), so the
 * OS scheme is always the *opposite* of the stored preference to prove the
 * explicit preference wins, exactly as the retired mock matrix did.
 */
async function guestContext({ width, height, theme }) {
  const context = await browser.newContext({
    viewport: { width, height },
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: theme === 'light' ? 'dark' : 'light',
  })
  await seedPreferences(context, theme)
  await guardExternal(context)
  return context
}

/**
 * A context that reuses the session cookies captured from a real login. Only UI
 * preferences are seeded on top; no credential, token or API response is faked.
 */
async function sessionContext({ width, height, theme, storageState, mobile = false }) {
  assert.ok(storageState, 'the workspace matrix needs a session captured from a real login')
  const context = await browser.newContext({
    viewport: { width, height },
    locale: 'en-US',
    timezoneId: 'UTC',
    colorScheme: theme === 'light' ? 'dark' : 'light',
    storageState,
    isMobile: mobile,
    hasTouch: mobile,
  })
  await seedPreferences(context, theme, { overwriteTheme: true })
  await guardExternal(context)
  return context
}


/* --------------------------------------------------------------------- gate */

let browser = null
/**
 * Cookies + origins captured from the real login. Later matrix contexts reuse the
 * real session instead of fabricating tokens; only UI preferences are seeded.
 */
let sessionState = null

try {
  await preflight()

  const launchOptions = { headless: true, args: ['--no-sandbox'] }
  const chromePath = process.env.CHROME_PATH || process.env.WORKSPACE_CHROME
  if (chromePath) {
    try {
      await access(chromePath, fsConstants.X_OK)
      launchOptions.executablePath = chromePath
    } catch {
      console.warn('CHROME_PATH/WORKSPACE_CHROME is not executable; using Playwright Chromium')
    }
  }
  browser = await chromium.launch(launchOptions)
  report.browser = `chromium ${browser.version()}`

  /* ------------------------------------------------ desktop light user flow */

  {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(30_000)
    page.setDefaultNavigationTimeout(60_000)
    const tracker = track(page, 'desktop-light')
    await guardExternal(context)

    await check(
      'auth layout geometry across routes, locales and viewports',
      async () => {
        const routes = ['/login', '/register', '/email-verify']
        const viewports = [
          { width: 320, height: 900 },
          { width: 390, height: 900 },
          { width: 820, height: 900 },
          { width: 1440, height: 900 },
          { width: 844, height: 390 },
        ]
        const verified = []
        for (const route of routes) {
          for (const locale of ['en', 'zh', 'ru']) {
            await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
            await page.locator('.auth-content').waitFor()
            for (const viewport of viewports) {
              await page.setViewportSize(viewport)
              const prefs = page.locator('.auth-header__prefs')
              const trigger = prefs.locator('.cshell-select__trigger')
              const expectedLabel = { en: 'English', zh: '中文', ru: 'Русский' }[locale]
              if ((await trigger.innerText()).trim() !== expectedLabel) {
                await trigger.click()
                const options = page.locator('body > .cshell-select__list')
                await options.waitFor()
                await options.getByRole('option', { name: expectedLabel, exact: true }).click()
                await options.waitFor({ state: 'hidden' })
              }
              assert.equal((await trigger.innerText()).trim(), expectedLabel, `${route} locale selector`)
              const result = await page.evaluate(() => {
                const brand = document.querySelector('.auth-header__brand')
                const prefs = document.querySelector('.auth-header__prefs')
                const content = document.querySelector('.auth-content')
                if (!brand || !prefs || !content) return { missingLandmarks: true }
                const brandRect = brand.getBoundingClientRect()
                const prefsRect = prefs.getBoundingClientRect()
                const contentRect = content.getBoundingClientRect()
                const headingCount = [...document.querySelectorAll('h1')].filter((heading) => {
                  const style = getComputedStyle(heading)
                  const rect = heading.getBoundingClientRect()
                  return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
                }).length
                return {
                  brand: { left: brandRect.left, right: brandRect.right, top: brandRect.top, bottom: brandRect.bottom },
                  prefs: { left: prefsRect.left, right: prefsRect.right, top: prefsRect.top, bottom: prefsRect.bottom },
                  content: { left: contentRect.left, right: contentRect.right, width: contentRect.width },
                  headingCount,
                  viewport: document.documentElement.clientWidth,
                  scroll: document.documentElement.scrollWidth,
                }
              })
              const label = `${route} ${locale} at ${viewport.width}x${viewport.height}`
              assert.notEqual(result.missingLandmarks, true, `${label}: auth layout landmarks are missing`)
              assert.equal(result.headingCount, 1, `${label}: expected one visible h1`)
              assert.ok(result.content.width > 0 && result.content.width <= 380, `${label}: content width ${result.content.width}`)
              assert.ok(Math.abs((result.content.left + result.content.right) / 2 - result.viewport / 2) <= 1, `${label}: content is not centered`)
              assert.ok(result.prefs.left >= result.brand.right, `${label}: preferences overlap brand horizontally`)
              assert.ok(result.prefs.right <= result.viewport, `${label}: preferences exceed viewport`)
              const overlaps = result.brand.left < result.prefs.right && result.prefs.left < result.brand.right && result.brand.top < result.prefs.bottom && result.prefs.top < result.brand.bottom
              assert.equal(overlaps, false, `${label}: brand and preferences overlap`)
              assert.ok(result.scroll <= result.viewport + 1, `${label}: horizontal overflow ${result.scroll} > ${result.viewport}`)
              verified.push(label)
            }
          }
        }
        return { cases: verified.length, routes, locales: ['en', 'zh', 'ru'], viewports }
      },
      page,
    )
    // The geometry matrix ends in Chinese; subsequent acceptance steps use the
    // locale-derived labels but normalize this primary flow to English.
    await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
    const authLocale = page.locator('.auth-header__prefs .cshell-select__trigger')
    if ((await authLocale.innerText()).trim() !== 'English') {
      await chooseLocale(page, page.locator('.auth-header__prefs'), 'English')
    }

    await check(
      'guest home renders the production SPA built for /_cshell/',
      async () => {
        await page.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        await page.locator('.cshell-public').waitFor()
        await settle(page)
        assert.ok((await page.locator('h1').count()) > 0, 'guest home has no h1')
        assert.equal(
          await appShellCount(page),
          0,
          'guest sees the authenticated workspace shell',
        )
        assert.ok(
          await page.locator('.wordmark__logo').evaluate((el) => el.complete && el.naturalWidth > 0),
          'production brand asset did not load from /_cshell/',
        )
        const assets = await page.evaluate(() =>
          performance
            .getEntriesByType('resource')
            .map((entry) => entry.name)
            .filter((name) => /\.(js|css)$/.test(name)),
        )
        assert.ok(assets.length > 0, 'guest home loaded no JS/CSS resources')
        for (const asset of assets) {
          assert.ok(
            new URL(asset).pathname.startsWith('/_cshell/assets/'),
            `production asset is not served from /_cshell/assets/: ${redactUrl(asset)}`,
          )
        }
        const fonts = await page.evaluate(async () => {
          await document.fonts.ready
          return {
            families: [...new Set([...document.fonts]
              .filter((face) => face.status === 'loaded')
              .map((face) => face.family.replace(/^['"]|['"]$/g, '')))],
            resources: performance.getEntriesByType('resource')
              .map(({ name }) => name)
              .filter((name) => new URL(name).pathname.endsWith('.woff2')),
          }
        })
        for (const family of ['IBM Plex Sans', 'IBM Plex Mono', 'Newsreader']) {
          assert.ok(fonts.families.includes(family), `bundled font did not load: ${family}`)
        }
        assert.ok(fonts.resources.length > 0, 'guest home loaded no font resources')
        for (const asset of fonts.resources) {
          const url = new URL(asset)
          assert.ok(
            url.origin === baseOrigin && url.pathname.startsWith('/_cshell/assets/'),
            `font is not a same-origin production asset: ${redactUrl(asset)}`,
          )
        }
        const metrics = await assertNoOverflow(page, 'guest home')
        await screenshot(page, 'guest-home')
        await page.reload({ waitUntil: 'domcontentloaded' })
        await page.locator('.cshell-public').waitFor()
        await settle(page)
        assert.equal(
          await appShellCount(page),
          0,
          'guest reload entered the workspace',
        )
        return { assets: assets.length, fonts: { families: fonts.families, resources: fonts.resources.length }, metrics }
      },
      page,
    )

    /* --------------------------- ported public-home matrix (real backend) */

    await check(
      'public home theme and locale controls update the teleported menu',
      async () => {
        const guest = await guestContext({ width: 1440, height: 1000, theme: 'light' })
        const publicPage = await guest.newPage()
        track(publicPage, 'guest-home-prefs')
        try {
          await publicPage.goto(`${baseUrl}/`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
          await publicPage.locator('.cshell-public').waitFor()
          await settle(publicPage)

          assert.ok((await publicPage.locator('.grid-3 .card').count()) > 0, 'public feature summary is missing')

          const prefs = publicPage.locator('.site-header__prefs')
          const themeButton = prefs.locator('.theme-toggle__button')
          await themeButton.waitFor()
          assert.equal(await themeButton.getAttribute('aria-pressed'), 'false')
          await themeButton.click()
          await publicPage.waitForFunction(
            () => document.documentElement.dataset.theme === 'dark',
            null,
            { timeout: 15_000 },
          )
          assert.equal(await storageValue(publicPage, 'cshell_theme'), 'dark')
          const homePaint = await paintedSurface(publicPage.locator('.cshell-public'), 'dark', 'guest home')

          await chooseLocale(publicPage, prefs, '中文')
          await publicPage.waitForFunction(() => document.documentElement.lang === 'zh', null, {
            timeout: 15_000,
          })
          assert.equal(await storageValue(publicPage, 'cshell_locale'), 'zh')
          const heading = (await publicPage.locator('h1').first().innerText()).trim()
          assert.ok(heading.length > 0, 'the localized heading disappeared')

          // A body-level popup must paint its own readable sheet in the active theme.
          await prefs.locator('.cshell-select__trigger').click()
          const popup = publicPage.locator('body > .cshell-select__list')
          const popupPaint = await paintedSurface(popup, 'dark', 'public locale menu', { solid: true })
          assert.notDeepEqual(popupPaint.backgroundRgba, homePaint.backgroundRgba, 'the locale menu matches the page paint')
          await popup.getByRole('option', { name: 'English' }).click()
          await popup.waitFor({ state: 'hidden' })

          // Both preferences survive a hard reload on the real production bundle.
          await publicPage.reload({ waitUntil: 'domcontentloaded' })
          await publicPage.locator('.cshell-public').waitFor()
          await settle(publicPage)
          assert.equal(
            await publicPage.evaluate(() => document.documentElement.dataset.theme),
            'dark',
          )
          assert.equal(await publicPage.evaluate(() => document.documentElement.lang), 'en')
          const metrics = await assertNoOverflow(publicPage, 'guest home after reload')
          await screenshot(publicPage, 'public-prefs-dark')
          report.publicPrefs = { theme: 'dark', localeRoundTrip: true, metrics }
          return { metrics }
        } finally {
          await guest.close()
        }
      },
    )

    const guestDevices = [
      ['desktop', 1440, 1000],
      ['tablet', 820, 1180],
      ['phone', 390, 844],
    ]
    for (const [device, width, height] of guestDevices) {
      for (const theme of ['light', 'dark']) {
        await check(`guest home ${device} ${theme}`, async () => {
          const guest = await guestContext({ width, height, theme })
          const publicPage = await guest.newPage()
          track(publicPage, `guest-home-${device}-${theme}`)
          try {
            await publicPage.goto(`${baseUrl}/`, {
              waitUntil: 'domcontentloaded',
              timeout: 60_000,
            })
            await publicPage.locator('.cshell-public').waitFor()
            await settle(publicPage)
            assert.equal(new URL(publicPage.url()).pathname, '/')
            assert.equal(
              await publicPage.evaluate(() => document.documentElement.dataset.theme),
              theme,
              'the stored theme lost to the emulated OS colour scheme',
            )
            await paintedSurface(publicPage.locator('.cshell-public'), theme, `guest home ${device} ${theme}`)
            const metrics = await assertNoOverflow(publicPage, `guest home ${device} ${theme}`)
            const logo = publicPage.locator('.wordmark__logo')
            assert.ok(
              await logo.evaluate((element) => element.complete && element.naturalWidth > 0),
              'the wordmark did not load',
            )
            if (report.settings?.registration_enabled) {
              assert.ok(
                (await publicPage.locator('a[href="/register"]').count()) > 0,
                'open registration is configured but the public home hides the register link',
              )
            }
            await publicPage.reload({ waitUntil: 'domcontentloaded' })
            await publicPage.locator('.cshell-public').waitFor()
            await settle(publicPage)
            assert.equal(new URL(publicPage.url()).pathname, '/')
            await screenshot(publicPage, `guest-home-${device}-${theme}`)
            return { metrics }
          } finally {
            await guest.close()
          }
        })
      }
    }

    await check(
      'real registration creates a unique account and authenticates it',
      async () => {
        const registrationEmail = `cshell-browser-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}@example.invalid`
        const registrationPassword = `CshellBrowser-${randomUUID()}-aA1!`
        await page.goto(`${baseUrl}/register`, { waitUntil: 'domcontentloaded', timeout: 60_000 })
        await page.locator('form input[type="email"]').waitFor()
        const fields = page.locator('form input[type="password"]')
        assert.equal(await fields.count(), 2, 'registration should request password and confirmation')
        await page.locator('form input[type="email"]').fill(registrationEmail)
        await fields.nth(0).fill(registrationPassword)
        await fields.nth(1).fill(registrationPassword)
        const response = page.waitForResponse(
          candidate => new URL(candidate.url()).pathname === '/api/v1/auth/register' && candidate.request().method() === 'POST',
          { timeout: 30_000 },
        )
        await page.locator('form button[type="submit"]').click()
        assert.equal((await response).status(), 200, 'real register endpoint did not return success')
        await page.waitForURL(url => url.pathname === '/dashboard', { timeout: 60_000 })
        await waitForWorkspace(page)
        const profile = envelope(
          (await request('/api/v1/user/profile', {
            headers: { authorization: `Bearer ${await storageValue(page, 'auth_token')}` },
          })).text,
          'registered user profile',
        )
        assert.equal(profile.email, registrationEmail, 'registration did not authenticate the created identity')
        assert.notEqual(profile.role, 'admin')
        return { role: profile.role, authenticated: true }
      },
      page,
    )

    // Real registration authenticates by design. Log that disposable identity out
    // before the distinct configured test-account login check.
    await page.locator('.account-menu__trigger').click()
    await page.locator('.account-menu__logout').click()
    await page.waitForURL((url) => url.pathname === '/login', { timeout: 30_000 })
    if (emailCatcherRequired) {
      await check(EMAIL_REGISTRATION_CHECK, realEmailRegistrationFlow)
    }

    await check(
      'synthetic non-existent account is rejected with the exact declared status',
      async () => {
        // This check runs after the real registration flow, which authenticates
        // the primary context. A fresh context proves the guest login contract and
        // prevents the router from redirecting an already-authenticated tab.
        const loginContext = await browser.newContext({ locale: 'en-US', timezoneId: 'UTC' })
        await guardExternal(loginContext)
        const loginPage = await loginContext.newPage()
        const loginTracker = track(loginPage, 'negative-login')
        try {
          const synthetic = `cshell-browser-negative-${randomUUID()}@example.invalid`
          await fillLogin(loginPage, synthetic, `wrong-${Date.now()}`)
          const expectation = expectNegative(loginTracker, {
            method: 'POST',
            pathname: '/api/v1/auth/login',
            status: report.wrongPasswordStatus,
            count: 1,
          })
          try {
            const response = loginPage.waitForResponse(
              (candidate) =>
                new URL(candidate.url()).pathname === '/api/v1/auth/login' &&
                candidate.request().method() === 'POST',
              { timeout: 30_000 },
            )
            await loginPage.locator('form button[type="submit"]').click()
            assert.equal((await response).status(), report.wrongPasswordStatus)
            await loginPage.locator('form [role="alert"]').first().waitFor({ timeout: 20_000 })
            await settle(loginPage)
          } finally {
            const outcome = expectation.dispose()
            assert.equal(
              outcome.seen,
              outcome.expected,
              'the declared negative response did not occur exactly once',
            )
          }
          assert.equal(
            new URL(loginPage.url()).pathname,
            '/login',
            'a failed login left the login route',
          )
          assert.equal(
            await appShellCount(loginPage),
            0,
            'a failed login entered the workspace',
          )
          await screenshot(loginPage, 'login-rejected')
        } finally {
          await loginContext.close()
        }
      },
      page,
    )

    await check(
      'real test account signs in and lands on the dashboard',
      async () => {
        await loginAsUser(page)
        const user = await page.evaluate(() => {
          const raw = localStorage.getItem('auth_user')
          return raw ? JSON.parse(raw) : null
        })
        assert.ok(user, 'login did not persist an authenticated user')
        assert.notEqual(user.role, 'admin', 'the user flow must not sign in with an admin account')
        report.sessionObserved = {
          role: user.role,
          hasAccessToken: Boolean(await storageValue(page, 'auth_token')),
        }
        // Reuse this real session for the layout/theme matrix below. This captures
        // cookies + localStorage; nothing is fabricated and no credential is written.
        sessionState = await context.storageState()
        report.sessionCaptured = true
        await screenshot(page, 'dashboard')
        return { role: user.role }
      },
      page,
    )

    await check(
      'account menu: teleported locale popup, Escape hierarchy and focus restore',
      async () => {
        await gotoRoute(page, '/dashboard')
        await waitForWorkspace(page)
        const trigger = page.locator('.account-menu__trigger')
        await trigger.click()
        const menu = page.locator('.account-menu')
        await menu.waitFor()
        assert.equal(await menu.getAttribute('role'), 'menu')
        // Five rows: profile, back home, logout + the two preference controls' labels.
        const rows = menu.locator('.account-menu__item')
        assert.equal(await rows.count(), 3, 'the account menu must expose three menu items')
        const geometry = await menu.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            viewportWidth: innerWidth,
            viewportHeight: innerHeight,
          }
        })
        assert.ok(
          geometry.left >= -1 && geometry.right <= geometry.viewportWidth + 1 &&
            geometry.top >= -1 && geometry.bottom <= geometry.viewportHeight + 1,
          `account menu exceeds the viewport: ${JSON.stringify(geometry)}`,
        )
        const themeButton = menu.locator('.theme-toggle__button')
        await themeButton.waitFor()
        const before = await page.evaluate(() => document.documentElement.dataset.theme)
        await themeButton.click()
        await page.waitForFunction(
          (previous) => document.documentElement.dataset.theme !== previous,
          before,
          { timeout: 15_000 },
        )
        assert.ok(await menu.isVisible(), 'the theme switch closed the account menu')
        await themeButton.click()
        await page.waitForFunction(
          (expected) => document.documentElement.dataset.theme === expected,
          before,
          { timeout: 15_000 },
        )

        // Nested teleported select: opening it must not close the parent menu.
        await menu.locator('.cshell-select__trigger').click()
        const list = page.locator('body > .cshell-select__list')
        await list.waitFor()
        assert.ok(await menu.isVisible(), 'opening the locale list closed the account menu')
        await screenshot(page, 'account-menu-locale-open')
        await list.dispatchEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        await list.waitFor({ state: 'hidden' })
        assert.ok(
          await menu.isVisible(),
          'the first Escape closed the account menu instead of only the locale list',
        )
        await menu.dispatchEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        await menu.waitFor({ state: 'hidden' })
        assert.ok(
          await trigger.evaluate((element) => element === document.activeElement),
          'the account trigger did not regain focus after Escape',
        )
        const metrics = await assertNoOverflow(page, 'account menu closed')
        await screenshot(page, 'account-menu-escaping')
        return { metrics }
      },
      page,
    )

    await check(
      'production /dashboard deep link survives a reload',
      async () => {
        await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded' })
        await waitForWorkspace(page)
        await settle(page)
        await page.reload({ waitUntil: 'domcontentloaded' })
        await waitForWorkspace(page)
        await settle(page)
        assert.equal(new URL(page.url()).pathname, '/dashboard')
        return await assertNoOverflow(page, 'dashboard reload')
      },
      page,
    )

    await check(
      'dashboard loads real stats and trend without errors',
      async () => {
        await gotoRoute(page, '/dashboard')
        await waitForWorkspace(page)
        await page.locator('.metric-strip').waitFor({ timeout: 30_000 })
        assert.equal(
          await page.locator('.shell-content [role="alert"]').count(),
          0,
          'dashboard renders an error alert',
        )
        const trend = page.locator('section.dashboard-trend')
        await trend.waitFor()
        await trend.locator('[role="grid"]').first().waitFor({ timeout: 30_000 })
        const cells = await trend.locator('[role="gridcell"]').count()
        assert.ok(cells > 0, 'dashboard heatmap rendered no cells')
        const totals = await page.locator('.totals .total-card').count()
        assert.ok(totals > 0, 'dashboard totals did not render')
        const metrics = await assertWorkspaceTheme(page, 'light', 'dashboard')
        await screenshot(page, 'dashboard-stats')
        return { cells, totals, metrics }
      },
      page,
    )

    await check(
      'dashboard heatmap scale switch re-queries the real trend',
      async () => {
        const viewGroup = page.getByRole('group', { name: await usageLabel(page, 'usage.viewLabel'), exact: true })
        await viewGroup.getByRole('button', { name: await usageLabel(page, 'usage.viewHeatmap'), exact: true }).click()
        const group = page.getByRole('group', { name: await usageLabel(page, 'usage.scaleLabel'), exact: true })
        await group.waitFor()
        const buttons = group.locator('button')
        const count = await buttons.count()
        const expectedScales = ['Month', 'Year', 'Multi-year']
        assert.equal(count, expectedScales.length, `dashboard scale control has ${count} buttons, expected ${expectedScales.join(', ')}`)
        assert.deepEqual((await buttons.allInnerTexts()).map((label) => label.trim()), expectedScales)
        const scales = []
        let backendReturnedUsage = false
        let dashboardEmptyLabel = ''
        for (let index = 0; index < count; index += 1) {
          const response = page.waitForResponse(
            (candidate) =>
              new URL(candidate.url()).pathname === '/api/v1/usage/dashboard/trend' &&
              candidate.request().method() === 'GET',
            { timeout: 30_000 },
          )
          await buttons.nth(index).click()
          const trendResponse = await response
          assert.equal(trendResponse.status(), 200)
          const payload = await trendResponse.json()
          backendReturnedUsage ||= Array.isArray(payload?.trend) && payload.trend.length > 0
          await settle(page)
          assert.equal(await buttons.nth(index).getAttribute('aria-pressed'), 'true')
          const region = page.locator('section.dashboard-trend')
          const cells = await region.locator('[role=gridcell]').count()
          const status = region.locator('[role=status]').first()
          if (await status.isVisible().catch(() => false)) dashboardEmptyLabel = (await status.innerText()).trim()
          const empty = dashboardEmptyLabel.length > 0 && await status.isVisible().catch(() => false)
          assert.ok(cells > 0 || empty, `dashboard scale ${index} rendered neither cells nor its localized empty status`)
          scales.push({ label: (await buttons.nth(index).innerText()).trim(), cells, empty })
        }
        assert.ok(scales.some((entry) => entry.cells > 0) || (scales.every((entry) => entry.empty) && backendReturnedUsage), 'dashboard had neither rendered cells nor an evidenced valid all-empty backend response')
        return { scales }
      },
      page,
    )

    await check(
      'usage heatmap renders and all four scale switches work',
      async () => {
        await gotoRoute(page, '/usage')
        await waitForWorkspace(page)
        const region = page.locator('section[aria-labelledby="usage-calendar-title"]')
        await region.waitFor()
        const viewGroup = page.getByRole('group', { name: await usageLabel(page, 'usage.viewLabel'), exact: true })
        await viewGroup.getByRole('button', { name: await usageLabel(page, 'usage.viewHeatmap'), exact: true }).click()
        const scaleGroup = page.getByRole('group', { name: await usageLabel(page, 'usage.scaleLabel'), exact: true })
        await scaleGroup.waitFor()
        const buttons = scaleGroup.locator('button')
        assert.equal(await buttons.count(), 4, 'usage must expose four heatmap scales')
        assert.deepEqual((await buttons.allInnerTexts()).map((label) => label.trim()), ['Hour', 'Month', 'Year', 'Multi-year'])
        const scales = []
        let renderedAny = false
        for (let index = 0; index < 4; index += 1) {
          const trend = page.waitForResponse(
            (candidate) =>
              new URL(candidate.url()).pathname === '/api/v1/usage/dashboard/trend' &&
              candidate.request().method() === 'GET',
            { timeout: 30_000 },
          )
          const logs = page.waitForResponse(
            (candidate) =>
              new URL(candidate.url()).pathname === '/api/v1/usage' &&
              candidate.request().method() === 'GET',
            { timeout: 30_000 },
          )
          await buttons.nth(index).click()
          assert.equal((await trend).status(), 200)
          assert.equal((await logs).status(), 200)
          await settle(page)
          assert.equal(await buttons.nth(index).getAttribute('aria-pressed'), 'true')
          const cells = await region.locator('[role="gridcell"]').count()
          const emptyLabel = await region.locator('[role=status]').innerText().catch(() => '')
          const empty = emptyLabel.length > 0 && await region.locator('[role=status]').isVisible().catch(() => false)
          assert.ok(cells > 0 || empty, `usage scale ${index} rendered neither a grid nor its localized empty state`)
          if (cells > 0) renderedAny = true
          scales.push({ cells, empty })
        }
        report.usageHeatmapRendered = renderedAny
        report.usageHeatmapAllEmpty = !renderedAny
        assert.ok(
          (await page.locator('#usage-models-title').count()) > 0,
          'usage models section is missing',
        )
        assert.ok((await page.locator('#usage-logs-title').count()) > 0, 'usage logs section is missing')
        const models = await page
          .locator('section[aria-labelledby="usage-models-title"] tbody tr')
          .count()
        const logs = await page.locator('section[aria-labelledby="usage-logs-title"] tbody tr').count()
        assert.equal(
          await page.locator('.shell-content [role="alert"]').count(),
          0,
          'usage page renders an error alert',
        )
        const metrics = await assertNoOverflow(page, 'usage')
        await screenshot(page, 'usage')
        return { scales, models, logs, metrics, heatmapRendered: renderedAny }
      },
      page,
    )

    await check(
      'usage draft filters stay unapplied until Apply, then query exactly',
      async () => {
        await gotoRoute(page, '/usage')
        await waitForWorkspace(page)
        await settle(page)
        const observed = []
        const observe = (request) => {
          const url = new URL(request.url())
          if (
            url.pathname === '/api/v1/usage' ||
            url.pathname === '/api/v1/usage/dashboard/trend'
          ) {
            observed.push(url)
          }
        }
        page.on('request', observe)
        try {
          const start = page.getByLabel(await usageLabel(page, 'usage.startDate'), { exact: true })
          const end = page.getByLabel(await usageLabel(page, 'usage.endDate'), { exact: true })
          await start.waitFor()
          await end.waitFor()
          // Pick a range inside the default (month) scale cap of 62 days.
          const today = new Date()
          const iso = (offsetDays) => {
            const date = new Date(today.getTime() - offsetDays * 86_400_000)
            return date.toISOString().slice(0, 10)
          }
          const draftStart = iso(10)
          const draftEnd = iso(3)
          observed.length = 0
          await start.fill(draftStart)
          await end.fill(draftEnd)
          assert.equal(
            observed.length,
            0,
            'editing the draft dates fetched usage data before Apply',
          )
          const logs = page.waitForResponse(
            (candidate) =>
              new URL(candidate.url()).pathname === '/api/v1/usage' &&
              candidate.request().method() === 'GET',
            { timeout: 30_000 },
          )
          const trend = page.waitForResponse(
            (candidate) =>
              new URL(candidate.url()).pathname === '/api/v1/usage/dashboard/trend' &&
              candidate.request().method() === 'GET',
            { timeout: 30_000 },
          )
          await page.getByRole('button', { name: await usageLabel(page, 'common.apply'), exact: true }).click()
          assert.equal((await logs).status(), 200)
          assert.equal((await trend).status(), 200)
          await settle(page)
          assert.ok(observed.length >= 2, 'Apply did not issue both usage requests')
          for (const url of observed) {
            assert.equal(url.searchParams.get('start_date'), draftStart, `start_date: ${url.search}`)
            assert.equal(url.searchParams.get('end_date'), draftEnd, `end_date: ${url.search}`)
          }
          const appliedText = await page.locator('.applied').getByRole('status').innerText()
          assert.ok(
            appliedText.includes(draftStart) && appliedText.includes(draftEnd),
            `the applied range summary did not update: ${appliedText}`,
          )
          assert.equal(
            await page.getByRole('button', { name: await usageLabel(page, 'common.apply'), exact: true }).count(),
            1,
            'the Apply control disappeared',
          )
          const metrics = await assertNoOverflow(page, 'usage applied filters')
          await screenshot(page, 'usage-applied-filters')
          return { appliedText, requests: observed.length, metrics }
        } finally {
          page.off('request', observe)
        }
      },
      page,
    )

    await check(
      'usage line chart toggle renders dependency-free SVG in both themes',
      async () => {
        await gotoRoute(page, '/usage')
        await waitForWorkspace(page)
        const region = page.locator('section[aria-labelledby="usage-calendar-title"]')
        await region.waitFor()
        const viewLabel = await usageLabel(page, 'usage.viewLabel')
        const viewGroup = page.getByRole('group', { name: viewLabel, exact: true })
        await viewGroup.waitFor()
        assert.equal(await viewGroup.locator('button').count(), 2, 'the view control must expose two modes')
        const heatmapButton = viewGroup.getByRole('button', { name: await usageLabel(page, 'usage.viewHeatmap'), exact: true })
        const lineButton = viewGroup.getByRole('button', { name: await usageLabel(page, 'usage.viewLine'), exact: true })
        assert.equal(
          await heatmapButton.getAttribute('aria-pressed'),
          'true',
          'the heatmap must be the default view',
        )
        await lineButton.click()
        assert.equal(await lineButton.getAttribute('aria-pressed'), 'true')
        assert.equal(await heatmapButton.getAttribute('aria-pressed'), 'false')

        const svg = region.locator('svg[role="img"]')
        const empty = region.getByText(await usageLabel(page, 'usage.empty'), { exact: true })
        await svg.or(empty).waitFor({ timeout: 20_000 })
        if (await empty.isVisible()) {
          // Empty usage never mounts the chart; the visible page status is the evidence.
          report.lineChartRendered = false
          await screenshot(page, 'usage-line-empty')
          return { rendered: false, reason: 'no usage points; chart not mounted' }
        }

        const aria = await svg.getAttribute('aria-label')
        assert.match(
          aria,
          /requests from \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}; total \d/,
          `unexpected line chart aria-label: ${aria}`,
        )
        const geometry = await svg.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          return { width: rect.width, height: rect.height }
        })
        assert.ok(geometry.height >= 180, `the line chart is too short: ${JSON.stringify(geometry)}`)

        for (const theme of ['light', 'dark']) {
          const current = await page.evaluate(() => document.documentElement.dataset.theme)
          if (current !== theme) {
            await page.locator('.account-menu__trigger').click()
            const themeButton = page.locator('.account-menu__prefs .theme-toggle__button')
            await themeButton.waitFor()
            await themeButton.click()
            await page.waitForFunction(
              (expected) => document.documentElement.dataset.theme === expected,
              theme,
              { timeout: 15_000 },
            )
            await page.keyboard.press('Escape')
            await page.locator('.account-menu').waitFor({ state: 'hidden' })
          }
          const paint = await paintedSurface(region, theme, `usage trend sheet (${theme})`, {
            solid: true,
            // A real range can have only isolated points, in which case there is no line segment.
            markSelector: 'path.trend-chart__line, circle.trend-chart__dot',
          })
          assert.ok(paint.markInk, `the ${theme} trend chart has no painted data marks`)
          const contrast = contrastRatio(paint.markInk, paint.backgroundRgba)
          assert.ok(contrast >= 3, `the ${theme} trend series contrast is ${contrast.toFixed(2)}:1 (expected at least 3:1)`)
          await screenshot(page, `usage-line-${theme}`)
        }

        // Switching the metric re-derives in place: no new trend request.
        let trendFetches = 0
        const observe = (request) => {
          if (new URL(request.url()).pathname.includes('/usage/dashboard/trend')) trendFetches += 1
        }
        page.on('request', observe)
        try {
          const before = trendFetches
          const caption = region.locator('.trend-chart__max')
          const previous = (await caption.innerText()).trim()
          await page.getByRole('button', { name: await usageLabel(page, 'usage.metricTokens'), exact: true }).click()
          await page.waitForFunction(
            (prev) => {
              const element = document.querySelector(
                '[aria-labelledby="usage-calendar-title"] .trend-chart__max',
              )
              return element !== null && (element.textContent || '').trim() !== prev
            },
            previous,
            { timeout: 20_000 },
          )
          assert.equal(trendFetches, before, 'switching the metric triggered a new trend request')
        } finally {
          page.off('request', observe)
        }

        await heatmapButton.click()
        await region.locator('[role="grid"]').first().waitFor()
        assert.equal(await svg.count(), 0, 'the heatmap view still renders the line chart')
        report.lineChartRendered = true
        return { rendered: true }
      },
      page,
    )

    await check(
      'billing pages never claim a payment was made',
      async () => {
        if (!billingEnabled()) {
          await gotoRoute(page, '/purchase')
          await page
            .waitForURL((url) => url.pathname === '/dashboard', { timeout: 30_000 })
            .catch(() => {
              throw new Error(
                `/purchase did not redirect to /dashboard while billing is disabled; at ${redactUrl(page.url())}`,
              )
            })
          await waitForWorkspace(page)
          await assertNoPaidClaim(page, 'purchase (billing disabled)')
          await gotoRoute(page, '/orders')
          await page
            .waitForURL((url) => url.pathname === '/dashboard', { timeout: 30_000 })
            .catch(() => {
              throw new Error(
                `/orders did not redirect to /dashboard while billing is disabled; at ${redactUrl(page.url())}`,
              )
            })
          await waitForWorkspace(page)
          await assertNoPaidClaim(page, 'orders (billing disabled)')
          return { mode: 'disabled', purchase: 'redirected', orders: 'redirected' }
        }

        await gotoRoute(page, '/purchase')
        assert.equal(new URL(page.url()).pathname, '/purchase')
        await page.locator('h1').waitFor()
        await settle(page)
        const purchaseAlerts = await page.locator('.shell-content [role="alert"]').count()
        await assertNoPaidClaim(page, 'purchase')
        const purchaseMetrics = await assertNoOverflow(page, 'purchase')
        await screenshot(page, 'purchase')

        await gotoRoute(page, '/orders')
        assert.equal(new URL(page.url()).pathname, '/orders')
        await page.locator('h1').waitFor()
        await settle(page)
        const orderAlerts = await page.locator('.shell-content [role="alert"]').count()
        await assertNoPaidClaim(page, 'orders')
        const orderMetrics = await assertNoOverflow(page, 'orders')
        await screenshot(page, 'orders')
        return { mode: 'enabled', purchaseAlerts, orderAlerts, purchaseMetrics, orderMetrics }
      },
      page,
    )

    await check(
      'billing inline confirmation opens and cancels without creating an order',
      async () => {
        if (!billingEnabled()) {
          // With billing off the purchase view is unreachable by design; the
          // redirect is asserted by the previous check.
          return { mode: 'disabled' }
        }
        await gotoRoute(page, '/purchase')
        await waitForWorkspace(page)
        const planButton = page.getByRole('button', { name: /Subscribe Now/i }).first()
        const hasPlan = (await planButton.count()) > 0
        if (!hasPlan) {
          // A real backend with no for-sale plan legitimately renders a localized
          // empty state; assert it rather than inventing a plan.
          await page.getByText(await usageLabel(page, 'purchase.empty'), { exact: true }).first().waitFor({ timeout: 20_000 })
          return { mode: 'enabled-no-plans' }
        }

        // Count order POSTs so cancelling can be proven not to create one.
        let orderPosts = 0
        const observe = (request) => {
          if (
            new URL(request.url()).pathname === '/api/v1/payment/orders' &&
            request.method() === 'POST'
          ) {
            orderPosts += 1
          }
        }
        page.on('request', observe)
        try {
          await planButton.click()
          const confirm = page.locator('section.confirm')
          await confirm.waitFor()
          assert.equal(
            await confirm.getAttribute('aria-label'),
            'Confirm payment',
            'the inline confirmation lost its label',
          )
          const planName = (await confirm.locator('.confirm__plan').innerText()).trim()
          assert.ok(planName.length > 0, 'the confirmation does not name the selected plan')
          const confirmButton = confirm.getByRole('button', { name: /Confirm payment/i })
          const cancelButton = confirm.getByRole('button', { name: 'Cancel', exact: true })
          await confirmButton.waitFor()
          await cancelButton.waitFor()
          const metrics = await assertNoOverflow(page, 'purchase confirmation')
          await screenshot(page, 'purchase-confirm')

          await cancelButton.click()
          await confirm.waitFor({ state: 'hidden' })
          assert.equal(orderPosts, 0, 'cancelling created a payment order')
          assert.equal(
            new URL(page.url()).pathname,
            '/purchase',
            'cancelling left the purchase route',
          )
          return { mode: 'enabled', planName, orderPosts, metrics }
        } finally {
          page.off('request', observe)
        }
      },
      page,
    )

    const uniqueKey = `ci-key-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    const editedKey = `${uniqueKey}-edited`

    await check(
      'API key create, edit and delete persist against the real backend',
      async () => {
        await gotoRoute(page, '/keys')
        await waitForWorkspace(page)

        await page.getByRole('button', { name: await usageLabel(page, 'keys.create'), exact: true }).click()
        const createDialog = page.locator('[role="dialog"]')
        await createDialog.waitFor()
        await createDialog.locator('input').first().fill(uniqueKey)

        // Ported dialog depth: a long name must not overflow the panel, the nested
        // group select must open above the dialog and Escape must peel one layer at
        // a time (list, then dialog), never both.
        const theme = await page.evaluate(() => document.documentElement.dataset.theme)
        const panel = await paintedSurface(createDialog, theme, 'create key dialog', { solid: true })
        assert.ok(
          panel.top >= -1 && panel.bottom <= panel.viewportHeight + 1,
          `the dialog exceeds the viewport: ${JSON.stringify(panel)}`,
        )
        const groupSelect = createDialog.locator('.cshell-select__trigger')
        if ((await groupSelect.count()) > 0) {
          await groupSelect.click()
          const listbox = page.locator('body > .cshell-select__list')
          const listPaint = await paintedSurface(listbox, theme, 'key group menu', { solid: true })
          assert.ok(
            listPaint.top >= -1 && listPaint.bottom <= listPaint.viewportHeight + 1,
            `the nested list exceeds the viewport: ${JSON.stringify(listPaint)}`,
          )
          await page.keyboard.press('Escape')
          await listbox.waitFor({ state: 'hidden' })
          assert.ok(await createDialog.isVisible(), 'the first Escape closed the parent dialog')
        }

        const created = page.waitForResponse(
          (candidate) =>
            new URL(candidate.url()).pathname === '/api/v1/keys' &&
            candidate.request().method() === 'POST',
          { timeout: 30_000 },
        )
        await createDialog.getByRole('button', { name: 'Create', exact: true }).click()
        assert.equal((await created).status(), 200)
        // The one-time secret (when the backend returns one) is never screenshotted.
        await createDialog.getByRole('button', { name: 'Close', exact: true }).click()
        await createDialog.waitFor({ state: 'hidden' })

        const createdRow = await findKeyRow(page, uniqueKey)
        assert.ok(createdRow, 'the created key did not appear in the real key list')

        await createdRow.getByRole('button', { name: 'Edit', exact: true }).click()
        const editDialog = page.locator('[role="dialog"]')
        await editDialog.waitFor()
        await editDialog.locator('input').first().fill(editedKey)
        const updated = page.waitForResponse(
          (candidate) =>
            /\/api\/v1\/keys\/\d+$/.test(new URL(candidate.url()).pathname) &&
            candidate.request().method() === 'PUT',
          { timeout: 30_000 },
        )
        await editDialog.getByRole('button', { name: 'Save', exact: true }).click()
        assert.equal((await updated).status(), 200)
        await editDialog.waitFor({ state: 'hidden' })
        const editedRow = await findKeyRow(page, editedKey)
        assert.ok(editedRow, 'the edited key name did not persist')
        assert.ok(
          !(await keyRowNames(page)).includes(uniqueKey),
          'the pre-edit key name is still listed after a successful update',
        )

        await editedRow.getByRole('button', { name: 'Delete', exact: true }).click()
        const confirm = page.locator('[role="dialog"]')
        await confirm.waitFor()
        const deleted = page.waitForResponse(
          (candidate) =>
            /\/api\/v1\/keys\/\d+$/.test(new URL(candidate.url()).pathname) &&
            candidate.request().method() === 'DELETE',
          { timeout: 30_000 },
        )
        await confirm.getByRole('button', { name: 'Confirm', exact: true }).click()
        assert.equal((await deleted).status(), 200)
        await waitForKeyGone(page, editedKey)
        await screenshot(page, 'keys-after-delete')
        return { created: uniqueKey, edited: editedKey, deleted: true }
      },
      page,
    )

    await check(
      'profile username update persists and is reverted',
      async () => {
        await gotoRoute(page, '/profile')
        await waitForWorkspace(page)
        const form = page.locator('form.panel').first()
        await form.waitFor()
        const input = form.locator('input').first()
        const original = (await input.inputValue()).trim()
        // A backend that never stored a username still needs a deterministic
        // revert target; the generated CI email local part is unique per run.
        const revertTo = original || env.email.split('@')[0]
        const save = form.getByRole('button', { name: 'Save', exact: true })
        const unique = `cshell-${Date.now().toString(36)}`

        await input.fill(unique)
        let response = page.waitForResponse(
          (candidate) =>
            new URL(candidate.url()).pathname === '/api/v1/user' &&
            candidate.request().method() === 'PUT',
          { timeout: 30_000 },
        )
        await save.click()
        assert.equal((await response).status(), 200)
        await waitForSaved(page)
        assert.equal(await input.inputValue(), unique, 'the profile username was not applied')

        await input.fill(revertTo)
        response = page.waitForResponse(
          (candidate) =>
            new URL(candidate.url()).pathname === '/api/v1/user' &&
            candidate.request().method() === 'PUT',
          { timeout: 30_000 },
        )
        await save.click()
        assert.equal((await response).status(), 200)
        await waitForSaved(page)
        assert.equal(await input.inputValue(), revertTo, 'the profile username was not reverted')
        assert.equal(
          await page.locator('.shell-content [role="alert"]').count(),
          0,
          'profile page renders an error alert',
        )
        const metrics = await assertNoOverflow(page, 'profile')
        await screenshot(page, 'profile')
        return { updated: unique, revertedTo: revertTo, metrics }
      },
      page,
    )

    await check(
      'logout clears the session and protected routes redirect to login',
      async () => {
        await gotoRoute(page, '/dashboard')
        await waitForWorkspace(page)
        await page.locator('.account-menu__trigger').click()
        await page.locator('.account-menu').waitFor()
        await page.locator('.account-menu__logout').click()
        await page.waitForURL((url) => url.pathname === '/login', { timeout: 30_000 })
        await page.locator('form input[type="email"]').waitFor()
        assert.equal(
          await storageValue(page, 'auth_token'),
          null,
          'logout left an access token in storage',
        )
        assert.equal(await storageValue(page, 'auth_user'), null, 'logout left a user record in storage')

        await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded' })
        await page.waitForURL((url) => url.pathname === '/login', { timeout: 30_000 })
        assert.equal(new URL(page.url()).pathname, '/login')
        await settle(page)
        assert.equal(await appShellCount(page), 0, 'a protected route still rendered the app shell')
        await screenshot(page, 'login-after-redirect')
      },
      page,
    )

    assert.equal(
      tracker.expected.length,
      0,
      'the user-flow tracker still holds an undeclared negative expectation',
    )
    await context.close()
  }

  // Dedicated-context access-token-only rejection: the stored refresh token
  // remains valid, so the production frontend must refresh against the real
  // backend, retry, and stay authenticated. A fresh login here keeps token
  // rotation out of the serialized sessionState reused by the matrix below.
  // The single request-side rewrite forwards to the real backend, which
  // decides the 401; no response is fabricated and no credential is changed.
  {
    const refreshContext = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
    })
    await guardExternal(refreshContext)
    const refreshPage = await refreshContext.newPage()
    refreshPage.setDefaultTimeout(30_000)
    refreshPage.setDefaultNavigationTimeout(60_000)
    const refreshTracker = track(refreshPage, 'token-only-refresh')
    try {
      await check(
        'access-token-only rejection refreshes via the real backend and stays authenticated',
        async () => {
          await loginAsUser(refreshPage)
          const initialRefreshToken = await storageValue(refreshPage, 'refresh_token')
          const initialUser = await storageValue(refreshPage, 'auth_user')
          assert.ok(initialRefreshToken, 'real login did not persist a refresh token')
          assert.ok(initialUser, 'real login did not persist an authenticated user')

          let armed = true
          const corruptProfileAuthorization = async (route) => {
            const request = route.request()
            let url
            try { url = new URL(request.url()) } catch { await route.fallback(); return }
            if (!armed || request.method() !== 'GET' || url.origin !== baseOrigin || url.pathname !== '/api/v1/user/profile') { await route.fallback(); return }
            armed = false
            await route.continue({ headers: { ...request.headers(), authorization: 'Bearer invalid' } })
          }
          const isProfile = (candidate) => {
            try {
              const url = new URL(candidate.url())
              return url.origin === baseOrigin && url.pathname === '/api/v1/user/profile' && candidate.request().method() === 'GET'
            } catch { return false }
          }
          const isRefresh = (candidate) => {
            try {
              const url = new URL(candidate.url())
              return url.origin === baseOrigin && url.pathname === '/api/v1/auth/refresh' && candidate.request().method() === 'POST'
            } catch { return false }
          }
          // Attach handlers immediately so an early navigation failure cannot
          // leave these waiting promises unhandled.
          const profile401Promise = refreshPage.waitForResponse((c) => isProfile(c) && c.status() === 401, { timeout: 30_000 })
          const profileRetryPromise = refreshPage.waitForResponse((c) => isProfile(c) && c.status() === 200, { timeout: 30_000 })
          const refreshResponsePromise = refreshPage.waitForResponse(isRefresh, { timeout: 30_000 })
          const allResponses = Promise.all([profile401Promise, profileRetryPromise, refreshResponsePromise])
          allResponses.catch(() => {})
          await refreshContext.route('**/api/v1/user/profile', corruptProfileAuthorization)
          const expectation = expectNegative(refreshTracker, {
            method: 'GET',
            pathname: '/api/v1/user/profile',
            status: 401,
            count: 1,
          })
          try {
            await gotoRoute(refreshPage, '/profile')
            const [profile401, profileRetry, refreshResponse] = await allResponses
            assert.equal(profile401.status(), 401, 'corrupted bearer was not rejected by the real backend')
            assert.equal(refreshResponse.status(), 200, 'real refresh endpoint did not succeed')
            assert.equal(profileRetry.status(), 200, 'retried profile request did not succeed')
            await waitForWorkspace(refreshPage)
            await settle(refreshPage)
          } finally {
            armed = false
            await refreshContext.unroute('**/api/v1/user/profile', corruptProfileAuthorization).catch(() => {})
            const outcome = expectation.dispose()
            assert.equal(outcome.seen, outcome.expected, 'the declared 401 did not occur exactly once')
          }
          const rotatedRefreshToken = await storageValue(refreshPage, 'refresh_token')
          const rotatedUser = await storageValue(refreshPage, 'auth_user')
          assert.ok(rotatedRefreshToken, 'refresh did not persist a rotated refresh token')
          assert.ok(rotatedRefreshToken !== initialRefreshToken, 'refresh token was not rotated by the real backend')
          assert.ok(rotatedUser === initialUser, 'authenticated user changed across access-token refresh')
          assert.equal(new URL(refreshPage.url()).pathname, '/profile')
          assert.equal(await appShellCount(refreshPage), 1, 'refreshed page left the authenticated workspace')
          await refreshPage.reload({ waitUntil: 'domcontentloaded', timeout: 60_000 })
          await waitForWorkspace(refreshPage)
          await settle(refreshPage)
          assert.equal(new URL(refreshPage.url()).pathname, '/profile')
          assert.equal(await appShellCount(refreshPage), 1, 'reloaded protected route left the authenticated workspace')
          await screenshot(refreshPage, 'token-only-refresh-profile')
          return {
            profile401: true,
            refreshSucceeded: true,
            profileRetried: true,
            refreshTokenRotated: rotatedRefreshToken !== initialRefreshToken,
            authenticatedUserUnchanged: rotatedUser === initialUser,
            protectedReloadAuthenticated: true,
          }
        },
        refreshPage,
      )
      assert.equal(
        refreshTracker.expected.length,
        0,
        'the token-refresh tracker still holds an undeclared negative expectation',
      )
    } finally {
      await refreshContext.close().catch(() => {})
    }
  }

  /* ------------------------------------- desktop dark + tablet dark matrix */

  // The workspace paint, section navigation and overflow checks reuse the
  // captured real session at desktop and tablet widths.
  for (const [device, width, height, theme] of [
    ['desktop', 1440, 1000, 'dark'],
    ['tablet', 820, 1180, 'dark'],
  ]) {
    const context = await sessionContext({ width, height, theme, storageState: sessionState })
    const page = await context.newPage()
    page.setDefaultTimeout(30_000)
    page.setDefaultNavigationTimeout(60_000)
    track(page, `${device}-${theme}`)

    await check(
      `${device} ${theme}: workspace paint, locale persist and overflow`,
      async () => {
        await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded' })
        await waitForWorkspace(page)
        await settle(page)
        const painted = await assertWorkspaceTheme(page, theme, `${device} ${theme} dashboard`)
        assert.equal(
          await page.evaluate(() => localStorage.getItem('cshell_locale')),
          'en',
          'the seeded locale was not applied',
        )
        await page.locator('.account-menu__trigger').click()
        await page.locator('.account-menu').waitFor()
        await chooseLocale(
          page,
          page.locator('.account-menu__prefs'),
          '中文',
        )
        await page.waitForFunction(() => document.documentElement.lang === 'zh', null, {
          timeout: 15_000,
        })
        assert.equal(await storageValue(page, 'cshell_locale'), 'zh')
        await page.reload({ waitUntil: 'domcontentloaded' })
        await waitForWorkspace(page)
        await settle(page)
        assert.equal(await page.evaluate(() => document.documentElement.lang), 'zh')
        assert.equal(
          await page.evaluate(() => document.documentElement.dataset.theme),
          theme,
          'the theme preference did not survive a reload',
        )
        await screenshot(page, `${device}-${theme}-dashboard-zh`)
        return { ...painted }
      },
      page,
    )

    await check(
      `${device} ${theme}: section navigation and non-destructive routes`,
      async () => {
        await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded' })
        await waitForWorkspace(page)
        await settle(page)
        const nav = page.locator('.section-nav')
        await nav.waitFor()
        const expected = ['/dashboard', '/usage', '/keys']
        for (const routePath of expected) {
          assert.equal(
            await nav.locator(`a[href="${routePath}"]`).count(),
            1,
            `the section nav is missing ${routePath}`,
          )
        }
        const geometry = await nav.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          return {
            left: rect.left,
            right: rect.right,
            width: rect.width,
            overflow: element.scrollWidth > element.clientWidth + 1,
            viewport: innerWidth,
          }
        })
        assert.ok(
          geometry.width <= geometry.viewport + 1,
          `the section nav is wider than the viewport: ${JSON.stringify(geometry)}`,
        )
        assert.ok(
          geometry.right <= geometry.viewport + 1,
          `the section nav overflows on the right: ${JSON.stringify(geometry)}`,
        )

        await nav.locator('a[href="/usage"]').click()
        await page.waitForURL((url) => url.pathname === '/usage', { timeout: 30_000 })
        await settle(page)
        assert.equal(
          await nav.locator('a[href="/usage"]').getAttribute('aria-current'),
          'page',
          'the active section is not marked current',
        )
        const metrics = [await assertNoOverflow(page, `${device} ${theme} usage`)]
        for (const route of ['/keys', '/profile', '/dashboard']) {
          await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' })
          await waitForWorkspace(page)
          await settle(page)
          assert.equal(new URL(page.url()).pathname, route)
          metrics.push(await assertNoOverflow(page, `${device} ${theme} ${route}`))
        }
        assert.equal(
          await page.locator('.shell-content [role="alert"]').count(),
          0,
          `the ${device} ${theme} flow renders an error alert`,
        )
        await screenshot(page, `${device}-${theme}-keys`)
        return { metrics, geometry }
      },
      page,
    )

    await context.close()
  }

  /* ------------------------------------------------------- mobile light flow */

  {
    const context = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: 'en-US',
      timezoneId: 'UTC',
      colorScheme: 'light',
      isMobile: true,
      hasTouch: true,
    })
    const page = await context.newPage()
    page.setDefaultTimeout(30_000)
    page.setDefaultNavigationTimeout(60_000)
    track(page, 'mobile-light')
    await guardExternal(context)

    await check(
      'mobile light: drawer navigation, theme and locale work',
      async () => {
        await loginAsUser(page)
        await page.getByRole('button', { name: 'Open navigation' }).click()
        const drawer = page.locator('aside.drawer')
        await drawer.waitFor()
        // The mobile flow must stay on the light theme, so prove the switch
        // persists in both directions and end where it started.
        await drawer.locator('.theme-toggle__button').click()
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark', null, {
          timeout: 15_000,
        })
        assert.equal(await storageValue(page, 'cshell_theme'), 'dark')
        await drawer.locator('.theme-toggle__button').click()
        await page.waitForFunction(() => document.documentElement.dataset.theme === 'light', null, {
          timeout: 15_000,
        })
        assert.equal(await storageValue(page, 'cshell_theme'), 'light')
        await chooseLocale(page, drawer, '中文')
        await page.waitForFunction(() => document.documentElement.lang === 'zh')
        assert.equal(await storageValue(page, 'cshell_locale'), 'zh')
        await drawer.locator('a[href="/usage"]').click()
        await page.waitForURL((url) => url.pathname === '/usage', { timeout: 30_000 })
        await drawer.waitFor({ state: 'hidden' })
        await settle(page)
        const metrics = [await assertNoOverflow(page, 'mobile usage')]
        await screenshot(page, 'mobile-usage-zh-light')

        for (const route of ['/keys', '/profile', '/dashboard']) {
          await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded' })
          await waitForWorkspace(page)
          await settle(page)
          assert.equal(new URL(page.url()).pathname, route)
          metrics.push(await assertNoOverflow(page, `mobile ${route}`))
        }
        assert.equal(
          await page.locator('.shell-content [role="alert"]').count(),
          0,
          'the mobile flow renders an error alert',
        )
        // The route loop ends on /dashboard; reload that page directly instead
        // of navigating there a second time and triggering another trend fetch.
        await page.reload({ waitUntil: 'domcontentloaded' })
        await waitForWorkspace(page)
        await settle(page)
        assert.equal(
          await page.evaluate(() => document.documentElement.dataset.theme),
          'light',
          'the mobile light theme did not persist across a reload',
        )
        assert.equal(
          await page.evaluate(() => document.documentElement.lang),
          'zh',
          'the mobile locale did not persist across a reload',
        )
        const dashboard = await assertWorkspaceTheme(page, 'light', 'mobile dashboard after reload')
        await screenshot(page, 'mobile-dashboard-zh-light')
        return { metrics, dashboard }
      },
      page,
    )

    await context.close()
  }

  /* -------------------------------------------------------- admin redirect */

  // The upstream admin UI is a separate application behind the same proxy. This
  // phase proves the redirect target and the absence of the user workspace only;
  // its own console/network noise is recorded in `adminDiagnostics`, not gated.
  {
    const context = await browser.newContext({
      viewport: { width: 1440, height: 1000 },
      locale: 'en-US',
      timezoneId: 'UTC',
    })
    const page = await context.newPage()
    page.setDefaultTimeout(30_000)
    page.setDefaultNavigationTimeout(60_000)
    track(page, 'admin', { gating: false, allowExternal: true })

    await check(
      'admin login redirects to the upstream /admin surface',
      async () => {
        await fillLogin(page, env.adminEmail, env.adminPassword)
        await page.locator('form button[type="submit"]').click()
        await page
          .waitForURL((url) => url.pathname === '/admin' || url.pathname.startsWith('/admin/'), {
            timeout: 60_000,
          })
          .catch(() => {
            throw new Error(
              `admin login did not redirect to the upstream /admin surface; at ${redactUrl(page.url())}`,
            )
          })
        await page.waitForLoadState('domcontentloaded').catch(() => {})
        await settle(page, 400)
        // Contract: confirm the redirect target and the absence of the user
        // workspace. The upstream admin UI itself is intentionally not crawled.
        assert.equal(
          await page.locator('.cshell-user-workspace').count(),
          0,
          'the admin session received the user workspace shell',
        )
        assert.equal(
          await page.locator('.cshell-public').count(),
          0,
          'the admin session received the public Cshell SPA',
        )
        const title = await page.title()
        await screenshot(page, 'admin-redirect')
        return { path: new URL(page.url()).pathname, title }
      },
      page,
    )

    await context.close()
  }
} catch (error) {
  report.failures.push({ name: 'runner', error: redactText(error?.stack || error) })
  console.error('GATE ERROR', redactText(error?.message || error))
} finally {
  await browser?.close().catch(() => {})
  await unlink(lockPath).catch(() => {})
  report.finishedAt = new Date().toISOString()
  if (emailCatcherRequired) {
    const emailCheck = report.checks.find((entry) => entry.name === EMAIL_REGISTRATION_CHECK)
    if (!emailCheck?.passed || report.emailRegistration.restored !== true) {
      report.failures.push({
        name: 'email-registration-required',
        error: 'required real email registration check did not pass or settings were not restored',
      })
    }
  }
  report.passed =
    report.failures.length === 0 &&
    report.runtimeErrors.length === 0 &&
    report.consoleErrors.length === 0 &&
    report.requestFailures.length === 0 &&
    report.httpFailures.length === 0 &&
    report.unexpectedExternalRequests.length === 0 &&
    report.checks.length > 0 &&
    report.checks.every((entry) => entry.passed)

  await writeFile(resultsPath, JSON.stringify(report, null, 2))

  const summary = [
    '# Sub2API real-backend browser gate',
    '',
    `- base: ${report.base}`,
    `- upstream: ${report.upstream}`,
    `- browser: ${report.browser ?? 'not launched'}`,
    `- scope: ${report.scope}`,
    `- started: ${report.startedAt}`,
    `- finished: ${report.finishedAt}`,
    `- passed: ${report.passed}`,
    `- checks: ${report.checks.filter((entry) => entry.passed).length}/${report.checks.length}`,
    `- runtime errors: ${report.runtimeErrors.length}`,
    `- console errors: ${report.consoleErrors.length}`,
    `- failed requests: ${report.requestFailures.length}`,
    `- HTTP >= 400: ${report.httpFailures.length}`,
    `- unexpected external requests: ${report.unexpectedExternalRequests.length}`,
    `- tolerated stale usage aborts: ${report.toleratedStaleUsageAborts.length}`,
    `- expected negatives: ${report.expectedNegatives.length}`,
    `- admin UI diagnostics (not gated): ${report.adminDiagnostics.length}`,
    `- screenshots: ${report.screenshots.length}`,
    '',
    'Backend capabilities: ' +
      `registration_enabled=${report.settings?.registration_enabled}, ` +
      `payment_enabled=${report.settings?.payment_enabled}, ` +
      `subscription_enabled=${report.settings?.subscription_enabled}`,
    '',
    '## Checks',
    '',
    ...report.checks.map((entry) => `- ${entry.passed ? 'PASS' : 'FAIL'} ${entry.name}`),
    '',
    '## Failures',
    '',
    ...(report.failures.length
      ? report.failures.map((entry) => `- ${entry.name}: ${String(entry.error).split('\n')[0]}`)
      : ['- none']),
    '',
    '## Boundaries',
    '',
    '- No API route mocking, no fixtures, no mocked business responses.',
    '- Diagnostics track pageerror, console errors, failed requests and HTTP >= 400. Only',
    '  same-origin stale usage/trend GET aborts are tolerated, and expected negatives require an',
    '  exact method/path/status/count declared before they happen.',
    '- Passwords, access/refresh tokens, Authorization headers and token query parameters are',
    '  redacted and never written to the report, the summary or the logs. Session storage is',
    '  reported only as booleans.',
    '- The upstream admin UI is not crawled; its own diagnostics are recorded but out of scope.',
    '- No payment is attempted; billing assertions only prove that unconfigured pages never',
    '  claim a paid order.',
    '',
  ].join('\n')
  await writeFile(path.join(artifactsDir, 'summary.md'), summary)

  console.log(
    JSON.stringify({
      passed: report.passed,
      checks: report.checks.length,
      failures: report.failures.length,
      runtimeErrors: report.runtimeErrors.length,
      consoleErrors: report.consoleErrors.length,
      requestFailures: report.requestFailures.length,
      httpFailures: report.httpFailures.length,
      unexpectedExternalRequests: report.unexpectedExternalRequests.length,
      screenshots: report.screenshots.length,
      report: resultsPath,
      summary: path.join(artifactsDir, 'summary.md'),
    }),
  )
  if (!report.passed) process.exitCode = 1
}
