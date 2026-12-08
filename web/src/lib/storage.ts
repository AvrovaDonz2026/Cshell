import type { User } from '@/api/types'

const KEYS = {
  token: 'auth_token',
  refresh: 'refresh_token',
  user: 'auth_user',
  expires: 'token_expires_at',
  session: 'auth_session_id',
} as const

export interface StoredSession {
  accessToken: string | null
  refreshToken: string | null
  user: User | null
  expiresAt: number | null
  sessionId: string | null
}

export function emptyStoredSession(): StoredSession {
  return { accessToken: null, refreshToken: null, user: null, expiresAt: null, sessionId: null }
}

let sessionIdCounter = 0

/**
 * Persisted logical-session identity: stable across token rotations and
 * across tabs, minted per login (and lazily for legacy sessions), removed on
 * logout. It is not a credential.
 */
export function newSessionId(): string {
  sessionIdCounter += 1
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`
  return `${Date.now().toString(36)}-${sessionIdCounter}-${random}`
}

export function readSession(): StoredSession {
  if (typeof localStorage === 'undefined') {
    return emptyStoredSession()
  }

  let user: User | null = null
  const rawUser = localStorage.getItem(KEYS.user)
  if (rawUser) {
    try {
      const parsed = JSON.parse(rawUser) as User
      // A legacy refresh once stored the literal "undefined"; anything that
      // is not a plain object with a numeric id is not a usable user.
      user =
        parsed !== null && typeof parsed === 'object' && typeof parsed.id === 'number'
          ? parsed
          : null
    } catch {
      user = null
    }
  }

  const expiresRaw = localStorage.getItem(KEYS.expires)
  const expiresAt = expiresRaw ? Number(expiresRaw) : null

  return {
    accessToken: localStorage.getItem(KEYS.token),
    refreshToken: localStorage.getItem(KEYS.refresh),
    user,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null,
    sessionId: localStorage.getItem(KEYS.session),
  }
}

export interface WriteSessionInput {
  accessToken: string
  refreshToken: string
  user: User | null
  expiresIn?: number
  sessionId?: string | null
}

/**
 * Writes the rotated/new credentials. `sessionId` is only replaced when a
 * new value is supplied; `null` keeps whatever session id is already stored
 * so same-session rotations never break the persisted identity.
 */
/** Persisted logical-session id, read on its own. This is the authority an
 * in-tab identity check compares against; it never involves local refs. */
export function readStoredSessionId(): string | null {
  if (typeof localStorage === 'undefined') return null
  return localStorage.getItem(KEYS.session)
}

export function writeSession(input: WriteSessionInput): void {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(KEYS.token, input.accessToken)
  localStorage.setItem(KEYS.refresh, input.refreshToken)
  localStorage.setItem(KEYS.user, JSON.stringify(input.user))
  const expiresAt =
    Date.now() + (input.expiresIn && input.expiresIn > 0 ? input.expiresIn * 1000 : 86_400_000)
  localStorage.setItem(KEYS.expires, String(expiresAt))
  if (input.sessionId !== undefined && input.sessionId !== null) {
    localStorage.setItem(KEYS.session, input.sessionId)
  }
}

/** Writes only the session identity for legacy stored sessions. */
export function writeSessionId(sessionId: string): void {
  if (typeof localStorage === 'undefined') return
  localStorage.setItem(KEYS.session, sessionId)
}

export function clearSessionStorage(): void {
  if (typeof localStorage === 'undefined') return
  localStorage.removeItem(KEYS.token)
  localStorage.removeItem(KEYS.refresh)
  localStorage.removeItem(KEYS.user)
  localStorage.removeItem(KEYS.expires)
  localStorage.removeItem(KEYS.session)
}

/**
 * Fires when another tab changes any session key (the `storage` event never
 * fires in the tab that made the change). A null key means storage was
 * cleared wholesale. Returns an unsubscribe function; safe no-op without a
 * DOM window.
 */
export function subscribeSessionStorage(onChange: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
    return () => undefined
  }
  const sessionKeys = Object.values(KEYS) as string[]
  const handler = (event: StorageEvent): void => {
    if (event.key == null || sessionKeys.includes(event.key)) onChange()
  }
  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}
