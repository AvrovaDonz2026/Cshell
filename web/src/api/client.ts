import type { ApiEnvelope, RefreshTokenPayload } from './types'
import { ApiError, NetworkError } from './types'

const API_PREFIX = '/api/v1'

export type TokenReader = () => string | null
export type SessionReader = () => string | null
export type RefreshOutcome =
  | { status: 'refreshed'; accessToken: string }
  | { status: 'transient' }
  | { status: 'definitive' }
  | { status: 'none' }
export type RefreshHandler = (expectedSessionId: string | null) => Promise<RefreshOutcome | string | null>
export type SessionClearer = () => void

let getAccessToken: TokenReader = () =>
  typeof localStorage !== 'undefined' ? localStorage.getItem('auth_token') : null
let getSessionId: SessionReader = () =>
  typeof localStorage !== 'undefined' ? localStorage.getItem('auth_session_id') : null
let getRequestSessionId: SessionReader = () =>
  typeof localStorage !== 'undefined' ? localStorage.getItem('auth_session_id') : null

let refreshSession: RefreshHandler = async () => null
let clearSession: SessionClearer = () => undefined

interface RefreshInFlight {
  sessionId: string | null
  promise: Promise<RefreshOutcome>
}

let refreshInFlight: RefreshInFlight | null = null

export function configureApiClient(options: {
  getAccessToken: TokenReader
  getSessionId: SessionReader
  // Optional: identity of the in-process caller whose request is starting
  // (defaults to the persisted owner for non-store clients and tests).
  getRequestSessionId?: SessionReader
  refreshSession: RefreshHandler
  clearSession: SessionClearer
}): void {
  getAccessToken = options.getAccessToken
  getSessionId = options.getSessionId
  getRequestSessionId = options.getRequestSessionId ?? options.getSessionId
  refreshSession = options.refreshSession
  clearSession = options.clearSession
}

export function unwrapEnvelope<T>(body: unknown): T {
  if (body == null || typeof body !== 'object') {
    throw new ApiError('Invalid API response', -1, 0)
  }
  const envelope = body as Partial<ApiEnvelope<T>>
  if (typeof envelope.code !== 'number') {
    throw new ApiError('Invalid API envelope', -1, 0)
  }
  if (envelope.code !== 0) {
    throw new ApiError(
      envelope.message || 'Request failed',
      envelope.code,
      0,
      typeof envelope.reason === 'string' ? envelope.reason : undefined,
    )
  }
  return envelope.data as T
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError'
}

async function parseJson(response: Response): Promise<unknown> {
  let text: string
  try {
    text = await response.text()
  } catch (err) {
    if (isAbortError(err)) throw err
    throw new NetworkError()
  }
  if (!text) return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new ApiError('Invalid JSON response', -1, response.status)
  }
}

const DEFINITIVE_REFRESH_REASONS: Record<string, true> = {
  invalid_grant: true,
  INVALID_GRANT: true,
  refresh_token_invalid: true,
  REFRESH_TOKEN_INVALID: true,
  invalid_refresh_token: true,
  INVALID_REFRESH_TOKEN: true,
}

/**
 * A refresh failure is definitive only when the server rejected the refresh
 * token itself (HTTP/envelope 401 or a pinned invalid-grant reason). Network
 * failures, aborts, malformed bodies, 429 and 5xx stay transient so the
 * stored session is preserved for a later retry.
 */
export function isDefinitiveRefreshError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false
  if (err.status === 401 || err.code === 401) return true
  const reason = err.reason ?? err.relayError
  return reason !== undefined && DEFINITIVE_REFRESH_REASONS[reason] === true
}

/**
 * Identity-verified single-flight refresh for one logical session. A
 * definitive failure only clears storage when the persisted owner is still
 * the session that began the refresh: a replacement session that lands
 * meanwhile (logout/login in another tab) is never wiped by old state.
 */
async function tryRefresh(expectedSessionId: string | null): Promise<RefreshOutcome> {
  if (!refreshInFlight || refreshInFlight.sessionId !== expectedSessionId) {
    const sessionId = expectedSessionId
    const promise = (async (): Promise<RefreshOutcome> => {
      try {
        const result = await refreshSession(sessionId)
        if (result && typeof result === 'object') return result
        return result
          ? { status: 'refreshed', accessToken: result }
          : { status: 'transient' }
      } catch (err) {
        if (isDefinitiveRefreshError(err) && getSessionId() === sessionId) {
          clearSession()
          return { status: 'definitive' }
        }
        return { status: 'transient' }
      }
    })()
    refreshInFlight = { sessionId, promise }
    void promise.finally(() => {
      if (refreshInFlight && refreshInFlight.promise === promise) {
        refreshInFlight = null
      }
    })
  }
  return refreshInFlight.promise
}

export interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown
  auth?: boolean
  skipRefresh?: boolean
}

/** Auth snapshot taken once per public request; a retry reuses it verbatim
 * so a session switch between reads can never recapture a newer identity. */
interface RequestIdentity {
  sessionId: string | null
  accessToken: string | null
}

function captureRequestIdentity(): RequestIdentity {
  return { sessionId: getRequestSessionId() ?? null, accessToken: getAccessToken() }
}

/** Strict identity comparison including null → new transitions: the
 * persisted owner is the authority, not local refs that may lag the storage
 * event. */
function identityChanged(expected: string | null): boolean {
  return (getSessionId() ?? null) !== (expected ?? null)
}

async function requestJson(
  url: string,
  options: RequestOptions = {},
  providedIdentity?: RequestIdentity,
): Promise<unknown> {
  const { body, auth = true, skipRefresh = false, headers, ...init } = options
  const identity = auth
    ? (providedIdentity ?? captureRequestIdentity())
    : undefined
  const startedSessionId = identity?.sessionId ?? null

  const requestHeaders = new Headers(headers)
  if (!requestHeaders.has('Accept')) {
    requestHeaders.set('Accept', 'application/json')
  }
  if (body !== undefined && !requestHeaders.has('Content-Type')) {
    requestHeaders.set('Content-Type', 'application/json')
  }
  if (identity) {
    // The Bearer comes from the captured snapshot: a stale view's request
    // must not start with a newer session's token.
    const token = identity.accessToken
    if (token) requestHeaders.set('Authorization', `Bearer ${token}`)
  }

  // Serialize before the transport boundary so local stringify bugs are not reported as network failures.
  const serializedBody = body === undefined ? undefined : JSON.stringify(body)
  // Immediately before the transport call, outside the try: if the persisted
  // owner moved on since this request was captured (a same-tab or cross-tab
  // relogin whose storage event has not fired here yet), the request must
  // not go out at all — its Bearer is the old session's.
  if (identity && identityChanged(startedSessionId)) {
    throw new ApiError('Unauthorized', 401, 401)
  }
  let response: Response
  try {
    response = await fetch(url, {
      ...init,
      headers: requestHeaders,
      body: serializedBody,
    })
  } catch (err) {
    if (isAbortError(err)) throw err
    throw new NetworkError()
  }

  if (identity && identityChanged(startedSessionId)) {
    throw new ApiError('Unauthorized', 401, 401)
  }

  if (response.status === 401 && auth && !skipRefresh) {
    // The store re-verifies the persisted owner at refresh entry, so a
    // duplicated client-side pre-refresh check here would only race it.
    const outcome = await tryRefresh(startedSessionId)
    if (outcome.status === 'refreshed') {
      // Replay only with the originally bound identity and the verified
      // same-session token from the refresh outcome; the retry cannot
      // recapture a session that landed meanwhile.
      if (identity && identityChanged(startedSessionId)) {
        throw new ApiError('Unauthorized', 401, 401)
      }
      return requestJson(
        url,
        { ...options, skipRefresh: true },
        identity
          ? { sessionId: startedSessionId, accessToken: outcome.accessToken || identity.accessToken }
          : undefined,
      )
    }
    // Transient failures and "no session" must not clear the stored session:
    // the next request retries the refresh. Definitive rejections already
    // cleared it in the refresh handler / tryRefresh above.
    throw new ApiError('Unauthorized', 401, 401)
  }

  const payload = await parseJson(response)

  // A success may still be stale: drop it (as an error) if the store now
  // belongs to another logical session.
  if (identity && identityChanged(startedSessionId)) {
    throw new ApiError('Unauthorized', 401, 401)
  }

  if (!response.ok) {
    const record =
      payload && typeof payload === 'object' && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : undefined
    const message =
      typeof record?.message === 'string' && record.message
        ? record.message
        : response.statusText || 'Request failed'
    const rawCode = record?.code
    const numericCode = Number(rawCode)
    const code =
      rawCode !== undefined && Number.isFinite(numericCode) ? numericCode : response.status
    const reason = typeof record?.reason === 'string' ? record.reason : undefined
    const relayError = typeof record?.error === 'string' ? record.error : undefined
    throw new ApiError(message, code, response.status, reason, relayError)
  }

  return payload
}

export async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const url = path.startsWith('http') ? path : `${API_PREFIX}${path}`
  return unwrapEnvelope<T>(await requestJson(url, options))
}

export async function rootApiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  return (await requestJson(path, options)) as T
}

export async function refreshTokens(refreshToken: string): Promise<RefreshTokenPayload> {
  return apiRequest<RefreshTokenPayload>('/auth/refresh', {
    method: 'POST',
    body: { refresh_token: refreshToken },
    auth: false,
    skipRefresh: true,
  })
}
