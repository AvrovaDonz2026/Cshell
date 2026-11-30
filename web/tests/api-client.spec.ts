import { afterEach, describe, expect, it, vi } from 'vitest'
import { apiRequest, configureApiClient, rootApiRequest, unwrapEnvelope } from '@/api/client'
import { ApiError } from '@/api/types'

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
})

describe('JSON request transports', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('preserves the upstream prefix and envelope while accepting raw root JSON', async () => {
    configureApiClient({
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
    const refreshSession = vi.fn(async () => {
      accessToken = 'fresh-token'
      return accessToken
    })
    const clearSession = vi.fn()
    configureApiClient({ getAccessToken: () => accessToken, refreshSession, clearSession })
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
      getAccessToken: () => 'access-token',
      refreshSession: async () => null,
      clearSession: () => undefined,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ message: 'Chat ID rejected' }), { status: 403 },
    )))
    await expect(rootApiRequest('/bot/v1/bindings/code')).rejects.toThrow('Chat ID rejected')
  })

  it('clears the session when a root request cannot refresh', async () => {
    const clearSession = vi.fn()
    configureApiClient({
      getAccessToken: () => 'expired-token',
      refreshSession: async () => null,
      clearSession,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 401 })))
    await expect(rootApiRequest('/bot/v1/bindings/code')).rejects.toThrow('Unauthorized')
    expect(clearSession).toHaveBeenCalledTimes(1)
  })
})
