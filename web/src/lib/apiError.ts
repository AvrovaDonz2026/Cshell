import { ApiError, NetworkError } from '@/api/types'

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

/** Pinned Sub2API rejection reasons, mapped to the closest existing copy. */
const REASON_MESSAGES: Record<string, string> = {
  PASSWORD_INCORRECT: 'profile.passwordIncorrect',
  INVALID_CREDENTIALS: 'auth.invalidCredentials',
  USER_NOT_ACTIVE: 'auth.accountInactive',
  EMAIL_EXISTS: 'auth.signupFailure.emailExists',
  REGISTRATION_DISABLED: 'auth.registrationDisabled',
  INVITATION_CODE_INVALID: 'auth.invitationInvalid',
}

/** Transport-level HTTP failures win over raw upstream text, including malformed bodies. */
const STATUS_MESSAGES: Record<number, string> = {
  429: 'common.rateLimited',
  500: 'common.serviceUnavailable',
  502: 'common.serviceUnavailable',
  503: 'common.serviceUnavailable',
  504: 'common.serviceUnavailable',
}

/** Machine-readable errors from the Cshell Bot relay (`{ error: "..." }`). */
const RELAY_ERRORS: Record<string, string> = {
  invalid_credentials: 'profile.telegramErrorInvalidCredentials',
  login_rejected: 'profile.telegramErrorLoginRejected',
  two_factor_required: 'profile.telegramErrorTwoFactorRequired',
  captcha_required: 'profile.telegramErrorCaptchaRequired',
  already_bound: 'profile.telegramErrorConflict',
  invalid_request: 'profile.telegramErrorInvalid',
  account_mismatch: 'profile.telegramErrorRejected',
  rate_limited: 'profile.telegramErrorRateLimited',
  internal_error: 'profile.telegramErrorUnavailable',
}

/** Translate Cshell-owned API/client failures; never expose raw English unknown details. */
export function apiErrorMessage(t: Translate, err: unknown, fallbackKey = 'common.error'): string {
  if (err instanceof NetworkError) return t('common.networkError')
  if (err instanceof ApiError) {
    if (err.relayError) {
      const relayKey = RELAY_ERRORS[err.relayError]
      if (relayKey) return t(relayKey)
    }
    if (err.reason) {
      const reasonKey = REASON_MESSAGES[err.reason]
      if (reasonKey) return t(reasonKey)
    }
    const statusKey = STATUS_MESSAGES[err.status]
    if (statusKey) return t(statusKey)
  }
  if (err instanceof Error) {
    const known = KNOWN_MESSAGES[err.message]
    if (known) return t(known)
  }
  if (err instanceof ApiError && err.status === 401) return t('common.sessionExpired')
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
    if (err.relayError && RELAY_ERRORS[err.relayError]) { return t(RELAY_ERRORS[err.relayError]) }
    const key = TELEGRAM_BINDING_ERRORS[err.status]
    if (key) return t(key)
  }
  return apiErrorMessage(t, err, 'profile.telegramErrorUnavailable')
}
