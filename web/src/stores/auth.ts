import { computed, onScopeDispose, ref } from 'vue'
import { defineStore } from 'pinia'
import { apiRequest, configureApiClient, isDefinitiveRefreshError, refreshTokens } from '@/api/client'
import type { RefreshOutcome } from '@/api/client'
import { ApiError } from '@/api/types'
import type { AuthPayload, RefreshTokenPayload, User } from '@/api/types'
import {
  clearSessionStorage,
  newSessionId,
  readSession,
  readStoredSessionId,
  subscribeSessionStorage,
  writeSession,
  writeSessionId,
} from '@/lib/storage'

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
  /** Logical session identity: rotates with tokens, changes on login/logout. */
  const sessionId = ref<string | null>(null)

  const isAuthenticated = computed(() => Boolean(accessToken.value && user.value))
  const isAdmin = computed(() => user.value?.role === 'admin')

  // Bumped whenever the local session is replaced or cleared (applyPayload,
  // clearLocal, logout). A refresh captures the epoch when it starts; if it
  // changed while the request was in flight, the result is stale and must
  // not rewrite refs or storage.
  let sessionEpoch = 0

  /** Login/register payload: new logical session, fresh identity. */
  function applyPayload(payload: AuthPayload): void {
    sessionEpoch += 1
    const minted = newSessionId()
    sessionId.value = minted
    accessToken.value = payload.access_token
    refreshToken.value = payload.refresh_token
    user.value = payload.user
    expiresAt.value = Date.now() + (payload.expires_in || 86_400) * 1000
    writeSession({
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      user: payload.user,
      expiresIn: payload.expires_in,
      sessionId: minted,
    })
  }

  /**
   * Same-session token rotation. `/auth/refresh` returns tokens only (no
   * `user`), so the authenticated user is preserved from the live session or
   * from storage. A malformed successful response (missing/empty tokens) is
   * rejected before any state or storage write: the session stays intact and
   * the failure surfaces as transient.
   */
  function applyTokens(payload: RefreshTokenPayload, expectedSessionId: string | null): void {
    if (!payload.access_token || !payload.refresh_token) {
      throw new ApiError('Malformed refresh response', -1, 200)
    }
    const rotate = (): void => {
      sessionEpoch += 1
      accessToken.value = payload.access_token
      refreshToken.value = payload.refresh_token
      expiresAt.value = Date.now() + (payload.expires_in || 86_400) * 1000
      writeSession({
        accessToken: payload.access_token,
        refreshToken: payload.refresh_token,
        user: user.value,
        expiresIn: payload.expires_in,
        sessionId: expectedSessionId ?? sessionId.value ?? undefined,
      })
    }
    if (user.value) {
      rotate()
      return
    }
    // No live user (e.g. hydration failed to parse one): adopt the stored
    // user for this same session instead of demoting it to null.
    const stored = readSession()
    if (stored.user && (expectedSessionId == null || stored.sessionId === expectedSessionId)) {
      user.value = stored.user
    }
    rotate()
  }

  function clearLocal(): void {
    sessionEpoch += 1
    clearRefs()
    clearSessionStorage()
  }

  function hydrate(): void {
    const session = readSession()
    // Legacy corruption could hold the literal string "undefined" in the
    // refresh slot; it is not a usable credential and is normalized away.
    const refreshTokenValue =
      typeof session.refreshToken === 'string' &&
      session.refreshToken.length > 0 &&
      // A legacy refresh once wrote the literal "undefined"; it is not a
      // usable credential and is normalized away.
      session.refreshToken !== 'undefined'
        ? session.refreshToken
        : null
    accessToken.value = session.accessToken
    refreshToken.value = refreshTokenValue
    user.value = session.user
    expiresAt.value = session.expiresAt
    sessionId.value = session.sessionId
    // Legacy stored session without an identity (refresh- or access-only):
    // mint one now so requests are bound from the first navigation.
    // Concurrent tabs converge on the last write via the storage event.
    if ((refreshTokenValue || session.accessToken) && !session.sessionId) {
      const minted = newSessionId()
      sessionId.value = minted
      writeSessionId(minted)
    }
    hydrated.value = true
  }

  function clearRefs(): void {
    accessToken.value = null
    refreshToken.value = null
    user.value = null
    expiresAt.value = null
    sessionId.value = null
  }

  /** Adopts whatever is stored (rotation, relogin, logout in another tab).
   * Never bumps the epoch: an in-flight same-session refresh must still be
   * able to finish through the storage compares in refreshLocked. */
  function adoptStoredSession(): string | null {
    const session = readSession()
    accessToken.value = session.accessToken
    // Hydration normalization applies here too: the legacy "undefined"
    // literal is not a credential.
    refreshToken.value =
      session.refreshToken === 'undefined' ? null : session.refreshToken
    user.value = session.user
    expiresAt.value = session.expiresAt
    sessionId.value = session.sessionId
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
    const logoutSessionId = sessionId.value || stored.sessionId || null
    const currentAccess = accessToken.value || stored.accessToken
    const currentRefresh = refreshToken.value || stored.refreshToken
    // If persisted state is already newer than the local refs (another tab
    // relogged before the storage event arrived), the session being removed
    // by this tab is not the persisted owner: adopt it and abort instead of
    // clearing a live session or revoking the wrong refresh token.
    if (logoutSessionId != null && stored.sessionId != null && stored.sessionId !== logoutSessionId) {
      adoptStoredSession()
      return
    }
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
          // auth:false: the captured old Bearer below is the only credential
          // this call may carry; never the token of a newer session.
          auth: false,
          body: { refresh_token: currentRefresh },
          headers: currentAccess ? { Authorization: `Bearer ${currentAccess}` } : undefined,
          skipRefresh: true,
        })
      }
    } catch {
      // Local session is already gone; the upstream call is best-effort.
    }
    // A refresh in another tab may still hold the shared lock and write a
    // rotated session after the clear above. Queue a final clear behind that
    // refresh under the same lock and await it, but only when the store
    // still holds the session being removed: a login that lands meanwhile
    // (this tab or another) must never be wiped.
    await runWithRefreshLock(() => {
      const later = readSession()
      // A different non-null session id can only come from a later login:
      // same-session rotations preserve the id, legacy writes leave it null.
      // A rotation by the removed session rewrites tokens but keeps the id;
      // only its own tokens (or a legacy same-token write) may be wiped.
      if (logoutSessionId != null) {
        if (later.sessionId != null && later.sessionId !== logoutSessionId) return
      } else if (later.sessionId != null) {
        return
      }
      // Legacy writes carry no session id, so a token-only comparison is the
      // only signal: a different token there is a login that predates
      // identities — never clear it.
      if (logoutSessionId == null && later.refreshToken && later.refreshToken !== currentRefresh) {
        return
      }
      clearRefs()
      clearSessionStorage()
    })
  }

  async function refreshLocked(
    sentToken: string,
    sentSessionId: string | null,
    startEpoch: number,
  ): Promise<RefreshOutcome> {
    // Another tab may have rotated, relogged, or removed the session while
    // this tab was waiting: adopt what is stored instead of spending a
    // rotated token or refreshing across a logical-session boundary.
    const stored = readSession()
    if (sentSessionId != null && stored.sessionId != null && stored.sessionId !== sentSessionId) {
      adoptStoredSession()
      return { status: 'none' }
    }
    // The legacy "undefined" literal is not a credential: it can never match
    // a sent token, so it takes the cleared/legacy branch, not the spend.
    const storedRefreshToken =
      stored.refreshToken === 'undefined' ? null : stored.refreshToken
    if (storedRefreshToken !== sentToken) {
      if (!storedRefreshToken) {
        if (sessionEpoch === startEpoch) adoptStoredSession()
        return { status: 'none' }
      }
      adoptStoredSession()
      return { status: 'refreshed', accessToken: stored.accessToken ?? '' }
    }
    try {
      const payload = await refreshTokens(sentToken)
      // Tokens must be non-empty strings before any state or storage change:
      // a malformed success response leaves the session untouched (the
      // failure surfaces as transient, never as corrupted state).
      if (
        typeof payload.access_token !== 'string' ||
        payload.access_token.length === 0 ||
        typeof payload.refresh_token !== 'string' ||
        payload.refresh_token.length === 0
      ) {
        return { status: 'transient' }
      }
      if (sessionEpoch !== startEpoch) return { status: 'none' }
      const current = readSession()
      if (sentSessionId != null && current.sessionId != null && current.sessionId !== sentSessionId) {
        // A newer login claimed the store while the refresh was in flight;
        // its session is newer state and must not be replaced.
        adoptStoredSession()
        return { status: 'none' }
      }
      if (current.refreshToken !== sentToken) {
        if (!current.refreshToken) return { status: 'none' }
        adoptStoredSession()
        return { status: 'refreshed', accessToken: current.accessToken ?? '' }
      }
      applyTokens(payload, sentSessionId)
      return { status: 'refreshed', accessToken: payload.access_token }
    } catch (err) {
      if (!isDefinitiveRefreshError(err)) return { status: 'transient' }
      if (sessionEpoch !== startEpoch) return { status: 'none' }
      const current = readSession()
      if (sentSessionId != null && current.sessionId != null && current.sessionId !== sentSessionId) {
        // Our token lost the race against a newer session: keep the winner.
        adoptStoredSession()
        return { status: 'none' }
      }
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
    if (!locks || typeof locks.request !== 'function') {
      // No Web Locks: run unlocked. In-tab single-flight (client) plus the
      // session/epoch/storage compares in refreshLocked still guard the
      // refresh path.
      return operation()
    }
    // Distinguish "the lock manager rejected before the operation ran" from
    // "the operation itself threw": only the former may retry, never both.
    let ran = false
    let opResult: T | undefined
    let opError: { value: unknown } | undefined
    try {
      return await locks.request('cshell-auth-refresh', async () => {
        ran = true
        try {
          opResult = await operation()
          return opResult as T
        } catch (err) {
          opError = { value: err }
          throw err
        }
      })
    } catch {
      if (!ran) return operation()
      if (opError) throw opError.value
      return opResult as T
    }
  }

  async function runRefreshLocked(
    sentToken: string,
    sentSessionId: string | null,
    startEpoch: number,
  ): Promise<RefreshOutcome> {
    return runWithRefreshLock(() => refreshLocked(sentToken, sentSessionId, startEpoch))
  }

  /**
   * Refreshes a logical session. With `expectedSessionId` (request-bound
   * path) the store is re-read first: if it already belongs to another
   * session — a newer login or relogin, before the storage event arrives —
   * that state is adopted and the refresh is refused for the stale request.
   */
  async function refreshWithOutcome(expectedSessionId?: string | null): Promise<RefreshOutcome> {
    const startEpoch = sessionEpoch
    const stored = readSession()
    // Strict entry compare against persisted state, covering the
    // store.refresh() form too: a logout (no id, no tokens) is not confused
    // with a legacy session that has no id yet.
    const expectedOwner = expectedSessionId === undefined ? sessionId.value : expectedSessionId
    if ((stored.sessionId ?? null) !== (expectedOwner ?? null)) {
      adoptStoredSession()
      return { status: 'none' }
    }
    const sentSessionId = expectedSessionId ?? sessionId.value ?? stored.sessionId ?? null
    const sentToken =
      (typeof stored.refreshToken === 'string' &&
        stored.refreshToken.length > 0 &&
        stored.refreshToken !== 'undefined'
        ? stored.refreshToken
        : null) || (typeof refreshToken.value === 'string' ? refreshToken.value : null)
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
    return runRefreshLocked(sentToken, sentSessionId, startEpoch)
  }

  async function refresh(): Promise<string | null> {
    const outcome = await refreshWithOutcome()
    return outcome.status === 'refreshed' ? outcome.accessToken || null : null
  }

  // Cross-tab sync: a rotation or logout in another tab re-reads storage
  // here. Our own writes never fire this event, so it cannot loop.
  onScopeDispose(
    subscribeSessionStorage(() => {
      adoptStoredSession()
    }),
  )

  configureApiClient({
    // The request-side capture uses this tab's live refs; the persisted
    // owner (readStoredSessionId) is the authority every check compares
    // against, so refs that lag a cross-tab change cannot mask it.
    getAccessToken: () => accessToken.value,
    getRequestSessionId: () => sessionId.value,
    getSessionId: () => readStoredSessionId(),
    refreshSession: (expectedSessionId) => refreshWithOutcome(expectedSessionId),
    clearSession: () => clearLocal(),
  })

  return {
    accessToken,
    refreshToken,
    user,
    expiresAt,
    sessionId,
    hydrated,
    refreshWithOutcome,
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
