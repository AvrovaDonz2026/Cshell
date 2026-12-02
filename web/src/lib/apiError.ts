import { ApiError } from '@/api/types'

type Translate = (key: string, params?: Record<string, unknown>) => string

const KNOWN_MESSAGES: Record<string, string> = {
  'Invalid API response': 'common.invalidResponse',
  'Invalid API envelope': 'common.invalidResponse',
  'Invalid JSON response': 'common.invalidResponse',
  Unauthorized: 'common.sessionExpired',
  'Request failed': 'common.error',
  'invalid email or password': 'auth.invalidCredentials',
  'user is not active': 'auth.accountInactive',
  'registration is currently disabled': 'auth.registrationDisabled',
  'invalid or used invitation code': 'auth.invitationInvalid',
}

/** Translate Cshell-owned API/client failures; never expose raw English unknown details. */
export function apiErrorMessage(t: Translate, err: unknown, fallbackKey = 'common.error'): string {
  if (err instanceof Error) {
    const known = KNOWN_MESSAGES[err.message]
    if (known) return t(known)
  }
  return t(fallbackKey)
}

const TELEGRAM_BINDING_ERRORS: Record<number, string> = {
  400: 'profile.telegramErrorInvalid',
  401: 'profile.telegramErrorAuth',
  403: 'profile.telegramErrorRejected',
  409: 'profile.telegramErrorConflict',
  413: 'profile.telegramErrorInvalid',
  429: 'profile.telegramErrorRateLimited',
  500: 'profile.telegramErrorUnavailable',
  502: 'profile.telegramErrorUnavailable',
  503: 'profile.telegramErrorUnavailable',
  504: 'profile.telegramErrorUnavailable',
}

/** The Cshell relay returns status codes rather than localised user text. */
export function telegramBindingErrorMessage(t: Translate, err: unknown): string {
  if (err instanceof ApiError) {
    const key = TELEGRAM_BINDING_ERRORS[err.status]
    if (key) return t(key)
  }
  return apiErrorMessage(t, err, 'profile.telegramErrorUnavailable')
}
