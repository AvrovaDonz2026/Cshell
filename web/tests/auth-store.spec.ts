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
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null })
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
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null })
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
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null })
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
    expect(readSession()).toEqual({ accessToken: null, refreshToken: null, user: null, expiresAt: null })

    const logoutCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/auth/logout'))
    expect(logoutCall).toBeDefined()
    const headers = new Headers(logoutCall?.[1]?.headers)
    expect(headers.get('Authorization')).toBe('Bearer access-1')
    expect(JSON.parse(String(logoutCall?.[1]?.body))).toEqual({ refresh_token: 'refresh-1' })
  })
})
