import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiRequest, configureApiClient, isDefinitiveRefreshError, rootApiRequest, unwrapEnvelope } from '@/api/client'
import { ApiError, NetworkError } from '@/api/types'
import { apiErrorMessage } from '@/lib/apiError'

describe('unwrapEnvelope', () => {
  it('returns data when code is 0', () => {
    const data = unwrapEnvelope<{ ok: boolean }>({
      code: 0,
      message: 'ok',
      data: { ok: true },
    })
    expect(data).toEqual({ ok: true })
  })

  it('throws ApiError for non-zero code', () => {
    expect(() =>
      unwrapEnvelope({ code: 401, message: 'denied', data: null }),
    ).toThrow(ApiError)
  })

  it('throws on malformed payloads', () => {
    expect(() => unwrapEnvelope(null)).toThrow(ApiError)
    expect(() => unwrapEnvelope({ message: 'missing code' })).toThrow(ApiError)
  })

  it('preserves the optional envelope reason', () => {
    let caught: unknown
    try {
      unwrapEnvelope({ code: 400, message: 'Wrong password', reason: 'PASSWORD_INCORRECT', data: null })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ApiError)
    expect(caught).toMatchObject({ code: 400, status: 0, reason: 'PASSWORD_INCORRECT' })
  })
})

describe('JSON request transports', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('preserves the upstream prefix and envelope while accepting raw root JSON', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => 'access-token',
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 0, data: { id: 7 } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ code: 'binding-code', expires_in: 600 }), { status: 201 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(apiRequest('/user/profile')).resolves.toEqual({ id: 7 })
    await expect(rootApiRequest('/bot/v1/bindings/code')).resolves.toEqual({
      code: 'binding-code', expires_in: 600,
    })
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
      '/api/v1/user/profile', '/bot/v1/bindings/code',
    ])
  })

  it('shares one session refresh across upstream and root requests', async () => {
    let accessToken = 'expired-token'
    const sessionAtStart = 'session-a'
    const refreshSession = vi.fn(async () => {
      accessToken = 'fresh-token'
      return accessToken
    })
    const clearSession = vi.fn()
    configureApiClient({
      getSessionId: () => sessionAtStart, getAccessToken: () => accessToken, refreshSession, clearSession })
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get('Authorization') === 'Bearer expired-token') {
        return new Response(JSON.stringify({ message: 'Expired' }), { status: 401 })
      }
      const body = String(input) === '/bot/v1/bindings/code'
        ? { code: 'fresh-code', expires_in: 600 }
        : { code: 0, data: { id: 7 } }
      return new Response(JSON.stringify(body))
    })
    vi.stubGlobal('fetch', fetchMock)

    const [profile, binding] = await Promise.all([
      apiRequest('/user/profile'),
      rootApiRequest('/bot/v1/bindings/code', { method: 'POST', body: { telegram_chat_id: '123' } }),
    ])
    expect(profile).toEqual({ id: 7 })
    expect(binding).toEqual({ code: 'fresh-code', expires_in: 600 })
    expect(refreshSession).toHaveBeenCalledTimes(1)
    expect(clearSession).not.toHaveBeenCalled()
    expect(fetchMock).toHaveBeenCalledTimes(4)
    const rootCalls = fetchMock.mock.calls.filter(([url]) => url === '/bot/v1/bindings/code')
    expect(rootCalls.map(([, init]) => new Headers(init?.headers).get('Authorization')))
      .toEqual(['Bearer expired-token', 'Bearer fresh-token'])
    expect(rootCalls.map(([, init]) => JSON.parse(String(init?.body))))
      .toEqual([{ telegram_chat_id: '123' }, { telegram_chat_id: '123' }])
  })

  it('uses the same API errors for raw root responses', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => 'access-token',
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ message: 'Chat ID rejected' }), { status: 403 },
    )))
    await expect(rootApiRequest('/bot/v1/bindings/code')).rejects.toThrow('Chat ID rejected')
  })

  it('does not clear the session when refresh is transient (null result)', async () => {
    const clearSession = vi.fn()
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => 'expired-token',
      refreshSession: async () => null,
      clearSession,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })))
    await expect(rootApiRequest('/bot/v1/bindings/code')).rejects.toThrow('Unauthorized')
    expect(clearSession).not.toHaveBeenCalled()
  })

  it('clears the session when the refresh handler throws a definitive error', async () => {
    const clearSession = vi.fn()
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => 'expired-token',
      refreshSession: async () => { throw new ApiError('bad grant', 401, 401) },
      clearSession,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })))
    await expect(rootApiRequest('/bot/v1/bindings/code')).rejects.toThrow('Unauthorized')
    expect(clearSession).toHaveBeenCalledTimes(1)
  })

  it('preserves the session when the refresh handler throws a transient error', async () => {
    const clearSession = vi.fn()
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => 'expired-token',
      refreshSession: async () => { throw new ApiError('boom', 502, 502) },
      clearSession,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })))
    await expect(rootApiRequest('/bot/v1/bindings/code')).rejects.toThrow('Unauthorized')
    expect(clearSession).not.toHaveBeenCalled()
  })

  it.each([
    ['http 401', new ApiError('x', 401, 401)],
    ['envelope code 401', new ApiError('x', 401, 0)],
    ['invalid_grant reason', new ApiError('x', 400, 400, 'invalid_grant')],
    ['REFRESH_TOKEN_INVALID relayError', new ApiError('x', 400, 400, undefined, 'REFRESH_TOKEN_INVALID')],
  ])('classifies %s as definitive', (_label, err) => {
    expect(isDefinitiveRefreshError(err)).toBe(true)
  })

  it.each([
    ['429', new ApiError('x', 429, 429)],
    ['502', new ApiError('x', 502, 502)],
    ['network', new NetworkError()],
    ['abort', new DOMException('Aborted', 'AbortError')],
    ['invalid json', new ApiError('Invalid JSON response', -1, 502)],
    ['plain', new Error('x')],
  ])('classifies %s as transient', (_label, err) => {
    expect(isDefinitiveRefreshError(err)).toBe(false)
  })
})

describe('API error details and transport boundaries', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('preserves Sub2API reason, code and HTTP status on rejected responses', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => 'access-token',
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      code: 400,
      message: 'Wrong password',
      reason: 'PASSWORD_INCORRECT',
    }), { status: 400 })))

    const error = await rootApiRequest('/user/password', {
      method: 'PUT',
      body: { old_password: 'bad' },
    }).then(
      () => { throw new Error('expected rejection') },
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(ApiError)
    if (!(error instanceof ApiError)) throw new Error('expected an ApiError')
    expect(error).toMatchObject({ code: 400, status: 400, reason: 'PASSWORD_INCORRECT' })
    expect(error.relayError).toBeUndefined()
  })

  it('keeps the relay machine error separate from the raw HTTP message', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => 'access-token',
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: 'invalid_credentials' }),
      { status: 422 },
    )))

    const error = await rootApiRequest('/bot/v1/bindings/code', { method: 'POST' }).then(
      () => { throw new Error('expected rejection') },
      (cause: unknown) => cause,
    )
    expect(error).toBeInstanceOf(ApiError)
    if (!(error instanceof ApiError)) throw new Error('expected an ApiError')
    expect(error).toMatchObject({ status: 422, relayError: 'invalid_credentials' })
    expect(error.reason).toBeUndefined()
  })

  it.each([429, 502])('retains the HTTP status of a malformed %i response', async status => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => null,
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>bad gateway</html>', { status })))
    await expect(rootApiRequest('/x')).rejects.toMatchObject({
      status,
      message: 'Invalid JSON response',
    })
  })

  it('keeps success malformed JSON handling distinct from transport failures', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => null,
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>not json</html>')))
    await expect(rootApiRequest('/x')).rejects.toMatchObject({
      status: 200,
      message: 'Invalid JSON response',
    })
  })

  it('wraps fetch failures as network errors but leaves AbortError untouched', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => null,
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    const fetchMock = vi.fn(async () => { throw new TypeError('Failed to fetch') })
    vi.stubGlobal('fetch', fetchMock)
    await expect(rootApiRequest('/x')).rejects.toBeInstanceOf(NetworkError)

    const abort = new DOMException('Aborted', 'AbortError')
    vi.stubGlobal('fetch', vi.fn(async () => { throw abort }))
    await expect(rootApiRequest('/x')).rejects.toBe(abort)
  })

  it('wraps response read failures as network errors', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => null,
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => { throw new TypeError('read failed') },
    })))
    await expect(rootApiRequest('/x')).rejects.toBeInstanceOf(NetworkError)
  })

  it('does not swallow local JSON serialization failures', async () => {
    configureApiClient({
      getSessionId: () => 'session-a',
      getAccessToken: () => null,
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    await expect(apiRequest('/x', { method: 'POST', body: circular })).rejects.toBeInstanceOf(TypeError)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})

describe('apiErrorMessage', () => {
  const t = (key: string): string => key

  it('maps pinned reasons, status fallbacks and transport errors without raw upstream text', () => {
    expect(apiErrorMessage(t, new ApiError('<b>raw</b>', 400, 400, 'PASSWORD_INCORRECT')))
      .toBe('profile.passwordIncorrect')
    expect(apiErrorMessage(t, new ApiError('raw', 401, 401, 'INVALID_CREDENTIALS')))
      .toBe('auth.invalidCredentials')
    expect(apiErrorMessage(t, new ApiError('raw', 403, 403, 'USER_NOT_ACTIVE')))
      .toBe('auth.accountInactive')
    expect(apiErrorMessage(t, new ApiError('<b>raw</b>', -1, 429)))
      .toBe('common.rateLimited')
    expect(apiErrorMessage(t, new ApiError('<b>raw</b>', -1, 503)))
      .toBe('common.serviceUnavailable')
    expect(apiErrorMessage(t, new NetworkError()))
      .toBe('common.networkError')
    expect(apiErrorMessage(t, new ApiError('<b>raw</b>', 999, 0)))
      .toBe('common.error')
  })

  it('keeps exact known message compatibility', () => {
    expect(apiErrorMessage(t, new ApiError('invalid email or password', 401, 401)))
      .toBe('auth.invalidCredentials')
    expect(apiErrorMessage(t, new ApiError('Invalid JSON response', -1, 200)))
      .toBe('common.invalidResponse')
  })
})

describe('request identity binding', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('never recaptures a newer session between the 401 and the replay', async () => {
    let persistedSessionId = 'session-a'
    let persistedToken = 'token-a'
    configureApiClient({
      getSessionId: () => persistedSessionId,
      getAccessToken: () => persistedToken,
      refreshSession: async () => ({ status: 'refreshed', accessToken: 'token-a2' }),
      clearSession: () => undefined,
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get('Authorization') === 'Bearer token-a') {
        // A newer session lands between the first send and the replay.
        persistedSessionId = 'session-b'
        persistedToken = 'token-b'
        return new Response(null, { status: 401 })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(apiRequest('/user/profile')).rejects.toThrow('Unauthorized')
    // The replay never fired with the new session's Bearer.
    const authz = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization'))
    expect(authz).toEqual(['Bearer token-a'])
  })

  it('does not spend a refresh for a session that is no longer the persisted owner', async () => {
    let persistedSessionId = 'session-a'
    configureApiClient({
      getSessionId: () => persistedSessionId,
      getAccessToken: () => 'token-a',
      refreshSession: async () => ({ status: 'refreshed', accessToken: 'fresh' }),
      clearSession: () => undefined,
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get('Authorization') === 'Bearer token-a') {
        persistedSessionId = 'session-b'
        return new Response(null, { status: 401 })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }))
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(apiRequest('/user/profile')).rejects.toThrow('Unauthorized')
    const refreshCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/auth/refresh'))
    expect(refreshCalls).toHaveLength(0)
  })

  it('drops a parsed success body when the session changed after the fetch', async () => {
    let persistedSessionId = 'session-a'
    configureApiClient({
      getSessionId: () => persistedSessionId,
      getAccessToken: () => 'token-a',
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    const fetchMock = vi.fn(async () => {
      // Resolve the body after a switch: identity is re-checked post-parse.
      persistedSessionId = 'session-b'
      return new Response(JSON.stringify({ code: 0, data: { secret: true } }))
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(apiRequest('/user/profile')).rejects.toThrow('Unauthorized')
  })

  it('retries with the same-session refreshed token when the identity holds', async () => {
    const persistedSessionId = 'session-a'
    let persistedToken = 'expired'
    configureApiClient({
      getSessionId: () => persistedSessionId,
      getAccessToken: () => persistedToken,
      refreshSession: async () => {
        persistedToken = 'fresh'
        return { status: 'refreshed', accessToken: 'fresh' }
      },
      clearSession: () => undefined,
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (new Headers(init?.headers).get('Authorization') === 'Bearer expired') {
        return new Response(null, { status: 401 })
      }
      return new Response(JSON.stringify({ code: 0, data: { ok: true } }))
    })
    vi.stubGlobal('fetch', fetchMock)
    await expect(apiRequest('/user/profile')).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const authz = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('Authorization'))
    expect(authz).toEqual(['Bearer expired', 'Bearer fresh'])
  })
})
