import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { readSession } from '@/lib/storage'

const user = { id: 7, email: 'fixture@example.invalid', role: 'user' }

function seedSession(access = 'access-1', refresh = 'refresh-1'): void {
  localStorage.setItem('auth_token', access)
  localStorage.setItem('refresh_token', refresh)
  localStorage.setItem('auth_user', JSON.stringify(user))
  localStorage.setItem('token_expires_at', String(Date.now() + 60_000))
}

function refreshedPayload(access = 'access-2', refresh = 'refresh-2') {
  return {
    code: 0,
    message: 'ok',
    data: { access_token: access, refresh_token: refresh, expires_in: 3600, user },
  }
}

function deferred<T>() {
  return Promise.withResolvers<T>()
}

describe('auth store session hydrate', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  it('hydrates tokens and user from localStorage', () => {
    seedSession('access-mock', 'refresh-mock')
    const auth = useAuthStore()
    auth.hydrate()
    expect(auth.accessToken).toBe('access-mock')
    expect(auth.refreshToken).toBe('refresh-mock')
    expect(auth.user).toEqual(user)
    expect(auth.isAuthenticated).toBe(true)
    expect(auth.isAdmin).toBe(false)
    expect(auth.hydrated).toBe(true)
  })

  it('marks admin role from stored user', () => {
    seedSession('admin-token', 'refresh-mock')
    localStorage.setItem('auth_user', JSON.stringify({ id: 1, email: 'admin@example.invalid', role: 'admin' }))
    const auth = useAuthStore()
    auth.hydrate()
    expect(auth.isAdmin).toBe(true)
    expect(auth.isAuthenticated).toBe(true)
  })
})

describe('auth store refresh error classification', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { ...window.navigator, locks: undefined })
    seedSession()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('clears the session on a definitive 401 rejection', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ code: 401, message: 'invalid grant', data: null }), { status: 401 },
    )))
    const auth = useAuthStore()
    auth.hydrate()
    await expect(auth.refresh()).resolves.toBeNull()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.accessToken).toBeNull()
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null, sessionId: null })
  })

  it.each([429, 502])('preserves the session on transient %i and allows a retry', async (status) => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: 'later' }), { status }))
      .mockResolvedValueOnce(new Response(JSON.stringify(refreshedPayload())))
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    await expect(auth.refresh()).resolves.toBeNull()
    expect(auth.accessToken).toBe('access-1')
    expect(readSession().refreshToken).toBe('refresh-1')
    await expect(auth.refresh()).resolves.toBe('access-2')
    expect(readSession().refreshToken).toBe('refresh-2')
  })

  it('preserves the session on a network failure and allows a retry', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify(refreshedPayload())))
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    await expect(auth.refresh()).resolves.toBeNull()
    expect(auth.accessToken).toBe('access-1')
    expect(readSession().refreshToken).toBe('refresh-1')
    await expect(auth.refresh()).resolves.toBe('access-2')
  })
})

describe('auth store stale session without refresh token', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { ...window.navigator, locks: undefined })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('clears stale access/user state when no refresh token exists', async () => {
    localStorage.setItem('auth_token', 'stale-access')
    localStorage.setItem('auth_user', JSON.stringify(user))
    localStorage.setItem('token_expires_at', String(Date.now() + 60_000))
    const auth = useAuthStore()
    auth.hydrate()
    expect(auth.isAuthenticated).toBe(true)
    await expect(auth.refresh()).resolves.toBeNull()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.accessToken).toBeNull()
    expect(auth.user).toBeNull()
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null, sessionId: null })
  })

  it('is a no-op for genuinely anonymous state without a refresh token', async () => {
    const auth = useAuthStore()
    auth.hydrate()
    await expect(auth.refresh()).resolves.toBeNull()
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.accessToken).toBeNull()
    expect(auth.user).toBeNull()
    expect(auth.expiresAt).toBeNull()
  })
})

describe('auth store cross-tab and logout races', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { ...window.navigator, locks: undefined })
    seedSession()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('adopts a token rotated by another tab instead of spending the stale one', async () => {
    // Another tab rotates while this tab waits for the lock/refresh.
    const fetchMock = vi.fn(async () => {
      seedSession('winner-access', 'winner-refresh')
      return new Response(JSON.stringify({ code: 401, message: 'invalid grant', data: null }), { status: 401 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    await expect(auth.refresh()).resolves.toBe('winner-access')
    expect(auth.accessToken).toBe('winner-access')
    expect(readSession().refreshToken).toBe('winner-refresh')
  })

  it('adopts a rotated token delivered by a storage event', async () => {
    const auth = useAuthStore()
    auth.hydrate()
    seedSession('access-9', 'refresh-9')
    window.dispatchEvent(new StorageEvent('storage', { key: 'refresh_token', newValue: 'refresh-9' }))
    expect(auth.accessToken).toBe('access-9')
    expect(auth.refreshToken).toBe('refresh-9')
    expect(auth.isAuthenticated).toBe(true)
  })

  it('drops the local session when another tab logs out (storage event)', async () => {
    const auth = useAuthStore()
    auth.hydrate()
    expect(auth.isAuthenticated).toBe(true)
    localStorage.removeItem('auth_token')
    localStorage.removeItem('refresh_token')
    localStorage.removeItem('auth_user')
    localStorage.removeItem('token_expires_at')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: null }))
    expect(auth.isAuthenticated).toBe(false)
    expect(auth.accessToken).toBeNull()
  })

  it('does not resurrect the session when an in-flight refresh completes after logout', async () => {
    const pending = deferred<Response>()
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).includes('/auth/logout')) return new Response(JSON.stringify({ code: 0, data: {} }))
      return pending.promise
    })
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    const refreshing = auth.refresh()
    await auth.logout()
    expect(auth.isAuthenticated).toBe(false)
    pending.resolve(new Response(JSON.stringify(refreshedPayload('ghost-access', 'ghost-refresh'))))
    await expect(refreshing).resolves.toBeNull()
    expect(auth.accessToken).toBeNull()
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null, sessionId: null })
  })

  it('preserves the previous Bearer token on the in-flight logout request', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: {} })))
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    await auth.logout()
    const logoutCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/auth/logout'))
    expect(logoutCall).toBeDefined()
    const headers = new Headers(logoutCall?.[1]?.headers)
    expect(headers.get('Authorization')).toBe('Bearer access-1')
    expect(JSON.parse(String(logoutCall?.[1]?.body))).toEqual({ refresh_token: 'refresh-1' })
    expect(auth.isAuthenticated).toBe(false)
    expect(readSession().accessToken).toBeNull()
  })

  it('returns the stored token without a refresh POST when Web Locks serializes past a rotation', async () => {
    const locks = {
      request: async (_name: string, cb: () => Promise<unknown>) => {
        seedSession('lock-access', 'lock-refresh')
        return cb()
      },
    }
    vi.stubGlobal('navigator', { ...window.navigator, locks })
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(refreshedPayload())))
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    await expect(auth.refresh()).resolves.toBe('lock-access')
    expect(auth.accessToken).toBe('lock-access')
    expect(fetchMock).not.toHaveBeenCalled()
  })
  it('keeps shared storage empty when logout queues behind a refresh holding the lock', async () => {
    // Deterministic fake Web Locks: FIFO, one holder at a time, no timers.
    interface QueuedLock {
      callback: () => Promise<unknown> | unknown
      resolve: (value: unknown) => void
      reject: (err: unknown) => void
    }
    const lockNames: string[] = []
    const lockQueue: QueuedLock[] = []
    let lockHeld = false
    let notifyQueued: () => void = () => undefined
    const lockQueued = new Promise<void>((resolve) => {
      notifyQueued = resolve
    })
    const grantNextLock = (): void => {
      const next = lockQueue.shift()
      if (!next) {
        lockHeld = false
        return
      }
      lockHeld = true
      Promise.resolve()
        .then(next.callback)
        .then(next.resolve, next.reject)
        .finally(grantNextLock)
    }
    const locks = {
      request: (name: string, callback: () => Promise<unknown> | unknown) => {
        lockNames.push(name)
        if (!lockHeld) {
          lockHeld = true
          return Promise.resolve().then(callback).finally(grantNextLock)
        }
        notifyQueued()
        return new Promise<unknown>((resolve, reject) => {
          lockQueue.push({ callback, resolve, reject })
        })
      },
    }
    vi.stubGlobal('navigator', { ...window.navigator, locks })

    const pendingRefresh = deferred<boolean>()
    // Another tab's refresh holds the lock; when its POST resolves it writes
    // the rotated session to shared storage before releasing the lock.
    const foreignRefresh = locks.request('cshell-auth-refresh', async () => {
      await pendingRefresh.promise
      seedSession('ghost-access', 'ghost-refresh')
    })

    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ code: 0, data: {} })))
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()

    let logoutResolved = false
    const loggingOut = auth.logout().then(() => {
      logoutResolved = true
    })
    // Logout must queue its final clear behind the in-flight refresh instead
    // of resolving while that refresh can still repopulate storage.
    await Promise.race([lockQueued, loggingOut])
    expect(logoutResolved).toBe(false)
    expect(auth.isAuthenticated).toBe(false)

    pendingRefresh.resolve(true)
    await foreignRefresh
    await loggingOut

    expect(logoutResolved).toBe(true)
    expect(lockNames).toEqual(['cshell-auth-refresh', 'cshell-auth-refresh'])
    expect(auth.accessToken).toBeNull()
    expect(auth.refreshToken).toBeNull()
    expect(auth.user).toBeNull()
    expect(auth.isAuthenticated).toBe(false)
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null, sessionId: null })

    const logoutCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/auth/logout'))
    expect(logoutCall).toBeDefined()
    const headers = new Headers(logoutCall?.[1]?.headers)
    expect(headers.get('Authorization')).toBe('Bearer access-1')
    expect(JSON.parse(String(logoutCall?.[1]?.body))).toEqual({ refresh_token: 'refresh-1' })
  })
})

describe('auth store token-only refresh contract', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { ...window.navigator, locks: undefined })
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('preserves the live user, role and storage across a token-only refresh response', async () => {
    seedSession('access-1', 'refresh-1')
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ code: 0, data: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 } }),
    ))
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    // Legacy sessions are minted an identity on hydrate.
    expect(auth.sessionId).toEqual(expect.any(String))
    await expect(auth.refresh()).resolves.toBe('access-2')
    expect(auth.accessToken).toBe('access-2')
    expect(auth.refreshToken).toBe('refresh-2')
    expect(auth.user).toEqual(user)
    expect(auth.isAuthenticated).toBe(true)
    expect(readSession().user).toEqual(user)
    // Legacy session was lazily minted and kept across the rotation.
    expect(auth.sessionId).toEqual(expect.any(String))
    expect(readSession().sessionId).toEqual(expect.any(String))
  })

  it('rejects a malformed token-only response without corrupting refs or storage', async () => {
    seedSession('access-1', 'refresh-1')
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ code: 0, data: { expires_in: 3600 } }),
    ))
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    await expect(auth.refresh()).resolves.toBeNull()
    expect(auth.accessToken).toBe('access-1')
    expect(auth.refreshToken).toBe('refresh-1')
    expect(readSession().accessToken).toBe('access-1')
    expect(readSession().refreshToken).toBe('refresh-1')
  })

  it('normalizes a legacy literal-undefined refresh token instead of spending it', async () => {
    localStorage.setItem('auth_token', 'stale-access')
    localStorage.setItem('refresh_token', 'undefined')
    localStorage.setItem('auth_user', JSON.stringify(user))
    localStorage.setItem('token_expires_at', String(Date.now() + 60_000))
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    // Hydration normalizes the legacy literal away in the live refs.
    expect(auth.refreshToken).toBeNull()
    await expect(auth.refresh()).resolves.toBeNull()
    // No refresh POST was made: the normalized state is cleaned up instead.
    expect(fetchMock).not.toHaveBeenCalled()
    expect(auth.accessToken).toBeNull()
    expect(readSession().refreshToken).toBeNull()
  })
})

describe('auth store logical session identity', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { ...window.navigator, locks: undefined })
    seedSession()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('mints a new session id on login and keeps it across rotations', async () => {
    const auth = useAuthStore()
    auth.hydrate()
    const legacyId = auth.sessionId
    expect(legacyId).toEqual(expect.any(String))
    const fetchMock = vi.fn(async () => new Response(
      JSON.stringify({ code: 0, data: { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 } }),
    ))
    vi.stubGlobal('fetch', fetchMock)
    await expect(auth.refresh()).resolves.toBe('access-2')
    expect(auth.sessionId).toBe(legacyId)
    expect(readSession().sessionId).toBe(legacyId)
  })

  it('never clears a later login in the queued logout cleanup (same tab)', async () => {
    const locks = {
      request: (_name: string, cb: () => Promise<unknown>) => Promise.resolve().then(cb),
    }
    vi.stubGlobal('navigator', { ...window.navigator, locks })
    const auth = useAuthStore()
    auth.hydrate()
    const capturedRefresh = auth.refreshToken
    const loggingOut = auth.logout()
    // A login lands while logout is still awaiting its queued cleanup.
    auth.applyPayload({
      access_token: 'new-access',
      refresh_token: 'new-refresh',
      expires_in: 3600,
      user,
    })
    await loggingOut
    expect(auth.accessToken).toBe('new-access')
    expect(readSession().accessToken).toBe('new-access')
    expect(readSession().refreshToken).toBe('new-refresh')
    expect(readSession().sessionId).toEqual(expect.any(String))
    expect(readSession().sessionId).not.toBe(capturedRefresh)
  })

  it('does not clear a different session id that lands before the queued cleanup', async () => {
    const auth = useAuthStore()
    auth.hydrate()
    const oldSessionId = auth.sessionId
    // Another tab relogged (new session id) before this tab's cleanup ran.
    seedSession('other-access', 'other-refresh')
    localStorage.setItem('auth_session_id', 'other-session-id')
    await auth.logout()
    expect(readSession().accessToken).toBe('other-access')
    expect(readSession().refreshToken).toBe('other-refresh')
    expect(readSession().sessionId).toBe('other-session-id')
    expect(oldSessionId).not.toBe('other-session-id')
  })
})

describe('auth store cross-tab logout before storage event', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { ...window.navigator, locks: undefined })
    seedSession()
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('refuses to refresh a stale request bound to a session the store no longer owns', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    const staleSessionId = auth.sessionId
    // Another tab logged out and a NEW login claimed storage; the storage
    // event has not fired in this tab yet, so refs still hold the old refs.
    localStorage.setItem('auth_session_id', 'new-session-id')
    localStorage.setItem('auth_token', 'new-access')
    localStorage.setItem('refresh_token', 'new-refresh')
    const outcome = await auth.refreshWithOutcome(staleSessionId)
    expect(outcome).toEqual({ status: 'none' })
    expect(fetchMock).not.toHaveBeenCalled()
    // The newer state is adopted, not overwritten.
    expect(auth.accessToken).toBe('new-access')
    expect(auth.sessionId).toBe('new-session-id')
  })
})

describe('auth store persisted-owner authority without storage event', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('navigator', { ...window.navigator, locks: undefined })
    seedSession('token-old', 'refresh-old', 'old-session-id')
  })
  afterEach(() => { vi.unstubAllGlobals() })

  function seedSession(access: string, refresh: string, sessionId: string): void {
    localStorage.setItem('auth_token', access)
    localStorage.setItem('refresh_token', refresh)
    localStorage.setItem('auth_user', JSON.stringify({
      id: 9,
      email: 'second@example.invalid',
      role: 'user',
    }))
    localStorage.setItem('token_expires_at', String(Date.now() + 60_000))
    localStorage.setItem('auth_session_id', sessionId)
  }

  it('never sends with the new Bearer from a stale view, and adopts the persisted owner', async () => {
    const secondUser = { id: 9, email: 'second@example.invalid', role: 'user' }
    const profile = { ...secondUser, username: 'second' }
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/v1/user/profile' && !init?.method) {
        return new Response(JSON.stringify({ code: 0, data: profile }))
      }
      if (url === '/api/v1/auth/refresh' && init?.method === 'POST') {
        return new Response(JSON.stringify({ code: 0, data: { access_token: 'x2', refresh_token: 'y2', expires_in: 3600 } }))
      }
      throw new Error(`Unexpected request: ${init?.method || 'GET'} ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    const auth = useAuthStore()
    auth.hydrate()
    expect(auth.sessionId).toBe('old-session-id')
    expect(auth.accessToken).toBe('token-old')

    // Another tab relogs in before the storage event fires here: refs keep
    // the OLD session, storage now belongs to a NEW one.
    seedSession('token-new', 'refresh-new', 'new-session-id')

    const { rootApiRequest } = await import('@/api/client')
    await expect(rootApiRequest('/user/profile')).rejects.toThrow('Unauthorized')
    // The request never reached the transport with any Bearer.
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps old refs proving the stale view is healed by adoption only', async () => {
    const auth = useAuthStore()
    auth.hydrate()
    // Another tab relogs in; no storage event fires in this tab yet.
    localStorage.setItem('auth_session_id', 'new-session-id')
    localStorage.setItem('auth_token', 'token-new')
    localStorage.setItem('refresh_token', 'refresh-new')
    const outcome = await auth.refreshWithOutcome('old-session-id')
    expect(outcome).toEqual({ status: 'none' })
    expect(auth.accessToken).toBe('token-new')
    expect(auth.sessionId).toBe('new-session-id')
    expect(auth.user?.id).toBe(9)
  })
})
