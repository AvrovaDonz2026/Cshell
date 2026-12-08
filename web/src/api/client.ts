import type { ApiEnvelope, AuthPayload } from './types'
import { ApiError, NetworkError } from './types'

const API_PREFIX = '/api/v1'

export type TokenReader = () => string | null
export type RefreshOutcome =
  | { status: 'refreshed'; accessToken: string }
  | { status: 'transient' }
  | { status: 'definitive' }
  | { status: 'none' }
export type RefreshHandler = () => Promise<RefreshOutcome | string | null>
export type SessionClearer = () => void

let getAccessToken: TokenReader = () =>
  typeof localStorage !== 'undefined' ? localStorage.getItem('auth_token') : null

let refreshSession: RefreshHandler = async () => null
let clearSession: SessionClearer = () => undefined

let refreshInFlight: Promise<RefreshOutcome> | null = null

export function configureApiClient(options: {
  getAccessToken: TokenReader
  refreshSession: RefreshHandler
  clearSession: SessionClearer
}): void {
  getAccessToken = options.getAccessToken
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

async function tryRefresh(): Promise<RefreshOutcome> {
  if (!refreshInFlight) {
    refreshInFlight = (async (): Promise<RefreshOutcome> => {
      try {
        const result = await refreshSession()
        if (result && typeof result === 'object') return result
        return result
          ? { status: 'refreshed', accessToken: result }
          : { status: 'transient' }
      } catch (err) {
        if (isDefinitiveRefreshError(err)) {
          clearSession()
          return { status: 'definitive' }
        }
        return { status: 'transient' }
      }
    })().finally(() => {
      refreshInFlight = null
    })
  }
  return refreshInFlight
}

export interface RequestOptions extends Omit<RequestInit, 'body'> {
  body?: unknown
  auth?: boolean
  skipRefresh?: boolean
}

async function requestJson(
  url: string,
  options: RequestOptions = {},
): Promise<unknown> {
  const { body, auth = true, skipRefresh = false, headers, ...init } = options

  const requestHeaders = new Headers(headers)
  if (!requestHeaders.has('Accept')) {
    requestHeaders.set('Accept', 'application/json')
  }
  if (body !== undefined && !requestHeaders.has('Content-Type')) {
    requestHeaders.set('Content-Type', 'application/json')
  }
  if (auth) {
    const token = getAccessToken()
    if (token) requestHeaders.set('Authorization', `Bearer ${token}`)
  }

  // Serialize before the transport boundary so local stringify bugs are not reported as network failures.
  const serializedBody = body === undefined ? undefined : JSON.stringify(body)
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

  if (response.status === 401 && auth && !skipRefresh) {
    const outcome = await tryRefresh()
    if (outcome.status === 'refreshed') {
      return requestJson(url, { ...options, skipRefresh: true })
    }
    // Transient failures and "no session" must not clear the stored session:
    // the next request retries the refresh. Definitive rejections already
    // cleared it in the refresh handler / tryRefresh above.
    throw new ApiError('Unauthorized', 401, 401)
  }

  const payload = await parseJson(response)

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

export async function refreshTokens(refreshToken: string): Promise<AuthPayload> {
  return apiRequest<AuthPayload>('/auth/refresh', {
    method: 'POST',
    body: { refresh_token: refreshToken },
    auth: false,
    skipRefresh: true,
  })
}
