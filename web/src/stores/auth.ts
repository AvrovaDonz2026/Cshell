import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { apiRequest, configureApiClient, isDefinitiveRefreshError, refreshTokens } from '@/api/client'
import type { RefreshOutcome } from '@/api/client'
import type { AuthPayload, User } from '@/api/types'
import { clearSessionStorage, readSession, subscribeSessionStorage, writeSession } from '@/lib/storage'

export interface RegisterInput {
  email: string
  password: string
  verify_code?: string
  turnstile_token?: string
  invitation_code?: string
  promo_code?: string
}

export const useAuthStore = defineStore('auth', () => {
  const accessToken = ref<string | null>(null)
  const refreshToken = ref<string | null>(null)
  const user = ref<User | null>(null)
  const expiresAt = ref<number | null>(null)
  const hydrated = ref(false)

  const isAuthenticated = computed(() => Boolean(accessToken.value && user.value))
  const isAdmin = computed(() => user.value?.role === 'admin')

  // Bumped whenever the local session is replaced or cleared (applyPayload,
  // clearLocal, logout). A refresh captures the epoch when it starts; if it
  // changed while the request was in flight, the result is stale and must
  // not rewrite refs or storage.
  let sessionEpoch = 0

  function applyPayload(payload: AuthPayload): void {
    sessionEpoch += 1
    accessToken.value = payload.access_token
    refreshToken.value = payload.refresh_token
    user.value = payload.user
    expiresAt.value = Date.now() + (payload.expires_in || 86_400) * 1000
    writeSession({
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      user: payload.user,
      expiresIn: payload.expires_in,
    })
  }

  function clearLocal(): void {
    sessionEpoch += 1
    clearRefs()
    clearSessionStorage()
  }

  function hydrate(): void {
    const session = readSession()
    accessToken.value = session.accessToken
    refreshToken.value = session.refreshToken
    user.value = session.user
    expiresAt.value = session.expiresAt
    hydrated.value = true
  }

  function clearRefs(): void {
    accessToken.value = null
    refreshToken.value = null
    user.value = null
    expiresAt.value = null
  }

  function adoptStoredSession(): string | null {
    const session = readSession()
    accessToken.value = session.accessToken
    refreshToken.value = session.refreshToken
    user.value = session.user
    expiresAt.value = session.expiresAt
    return session.accessToken
  }

  async function login(email: string, password: string, turnstileToken?: string): Promise<void> {
    const payload = await apiRequest<AuthPayload>('/auth/login', {
      method: 'POST',
      body: { email, password, turnstile_token: turnstileToken },
      auth: false,
      skipRefresh: true,
    })
    applyPayload(payload)
  }

  async function register(input: RegisterInput): Promise<void> {
    const payload = await apiRequest<AuthPayload>('/auth/register', {
      method: 'POST',
      body: input,
      auth: false,
      skipRefresh: true,
    })
    applyPayload(payload)
  }

  async function sendVerifyCode(email: string, turnstileToken?: string): Promise<{ message: string; countdown: number }> {
    return apiRequest('/auth/send-verify-code', {
      method: 'POST',
      body: { email, turnstile_token: turnstileToken },
      auth: false,
      skipRefresh: true,
    })
  }

  async function logout(): Promise<void> {
    const stored = readSession()
    const currentAccess = accessToken.value || stored.accessToken
    const currentRefresh = refreshToken.value || stored.refreshToken
    // Invalidate any in-flight refresh (this tab and, via cleared storage,
    // other tabs) up front so a late refresh response cannot resurrect the
    // session being removed.
    sessionEpoch += 1
    clearRefs()
    clearSessionStorage()
    try {
      if (currentRefresh) {
        await apiRequest('/auth/logout', {
          method: 'POST',
          body: { refresh_token: currentRefresh },
          headers: currentAccess ? { Authorization: `Bearer ${currentAccess}` } : undefined,
          skipRefresh: true,
        })
      }
    } catch {
      // Local session is already gone; the upstream call is best-effort.
    }
    // A refresh in another tab may still hold the shared lock and write a
    // rotated session after the clear above. Queue a final clear behind
    // that refresh under the same lock and await it, so the shared session
    // storage is empty by the time logout() resolves.
    await runWithRefreshLock(() => {
      clearRefs()
      clearSessionStorage()
    })
  }

  async function refreshLocked(sentToken: string, startEpoch: number): Promise<RefreshOutcome> {
    // Another tab may have rotated or removed the session while this tab was
    // waiting: adopt what is stored instead of spending a rotated token.
    const stored = readSession()
    if (stored.refreshToken !== sentToken) {
      if (!stored.refreshToken) {
        if (sessionEpoch === startEpoch) adoptStoredSession()
        return { status: 'none' }
      }
      adoptStoredSession()
      return { status: 'refreshed', accessToken: stored.accessToken ?? '' }
    }
    try {
      const payload = await refreshTokens(sentToken)
      if (sessionEpoch !== startEpoch) return { status: 'none' }
      const current = readSession()
      if (current.refreshToken !== sentToken) {
        if (!current.refreshToken) return { status: 'none' }
        adoptStoredSession()
        return { status: 'refreshed', accessToken: current.accessToken ?? '' }
      }
      applyPayload(payload)
      return { status: 'refreshed', accessToken: payload.access_token }
    } catch (err) {
      if (!isDefinitiveRefreshError(err)) return { status: 'transient' }
      if (sessionEpoch !== startEpoch) return { status: 'none' }
      const current = readSession()
      if (current.refreshToken && current.refreshToken !== sentToken) {
        // Another tab rotated first and our token lost the race: keep the
        // winner's session instead of clearing it.
        adoptStoredSession()
        return { status: 'refreshed', accessToken: current.accessToken ?? '' }
      }
      if (!current.refreshToken) return { status: 'none' }
      clearLocal()
      return { status: 'definitive' }
    }
  }

  async function runWithRefreshLock<T>(operation: () => Promise<T> | T): Promise<T> {
    const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined
    if (locks && typeof locks.request === 'function') {
      try {
        return await locks.request('cshell-auth-refresh', operation)
      } catch {
        return operation()
      }
    }
    // No Web Locks: run unlocked. In-tab single-flight (client) plus the
    // storage/epoch compares in refreshLocked still guard the refresh path.
    return operation()
  }

  async function runRefreshLocked(sentToken: string, startEpoch: number): Promise<RefreshOutcome> {
    return runWithRefreshLock(() => refreshLocked(sentToken, startEpoch))
  }

  async function refreshWithOutcome(): Promise<RefreshOutcome> {
    const startEpoch = sessionEpoch
    const stored = readSession()
    const sentToken = refreshToken.value || stored.refreshToken
    if (!sentToken) {
      if (sessionEpoch === startEpoch) {
        const staleAccess = accessToken.value || stored.accessToken
        const staleUser = user.value || stored.user
        if (staleAccess || staleUser || expiresAt.value || stored.expiresAt) {
          clearLocal()
        } else {
          adoptStoredSession()
        }
      }
      return { status: 'none' }
    }
    return runRefreshLocked(sentToken, startEpoch)
  }

  async function refresh(): Promise<string | null> {
    const outcome = await refreshWithOutcome()
    return outcome.status === 'refreshed' ? outcome.accessToken || null : null
  }

  // Cross-tab sync: a rotation or logout in another tab re-reads storage
  // here. Our own writes never fire this event, so it cannot loop.
  subscribeSessionStorage(() => {
    adoptStoredSession()
  })

  configureApiClient({
    getAccessToken: () => accessToken.value || readSession().accessToken,
    refreshSession: () => refreshWithOutcome(),
    clearSession: () => clearLocal(),
  })

  return {
    accessToken,
    refreshToken,
    user,
    expiresAt,
    hydrated,
    isAuthenticated,
    isAdmin,
    hydrate,
    login,
    register,
    sendVerifyCode,
    logout,
    refresh,
    clearLocal,
    applyPayload,
  }
})
