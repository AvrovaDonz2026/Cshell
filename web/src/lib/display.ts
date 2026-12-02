type Translate = (key: string, params?: Record<string, unknown>) => string

export function knownLabel(
  t: Translate,
  value: string | undefined,
  keys: Record<string, string>,
  fallback = '—',
): string {
  if (!value) return fallback
  const key = keys[value.toLowerCase()]
  return key ? t(key) : value
}

export const PROFILE_ROLE_KEYS: Record<string, string> = {
  user: 'profile.roleUser',
  admin: 'profile.roleAdmin',
}

export const PROFILE_STATUS_KEYS: Record<string, string> = {
  active: 'profile.statusActive',
  inactive: 'profile.statusInactive',
  disabled: 'profile.statusDisabled',
}

export const KEY_STATUS_KEYS: Record<string, string> = {
  active: 'keys.statusActive',
  inactive: 'keys.statusInactive',
}

export const SUBSCRIPTION_STATUS_KEYS: Record<string, string> = {
  active: 'subscriptions.statusActive',
  inactive: 'subscriptions.statusInactive',
  expired: 'subscriptions.statusExpired',
  pending: 'subscriptions.statusPending',
  cancelled: 'subscriptions.statusCancelled',
  canceled: 'subscriptions.statusCancelled',
  disabled: 'subscriptions.statusDisabled',
}

export const PAYMENT_METHOD_KEYS: Record<string, string> = {
  alipay: 'orders.methodAlipay',
  wxpay: 'orders.methodWechat',
  wechat: 'orders.methodWechat',
  stripe: 'orders.methodStripe',
  airwallex: 'orders.methodAirwallex',
  easypay: 'orders.methodEasypay',
}

export function paymentMethodLabel(t: Translate, value: string | undefined): string {
  return knownLabel(t, value, PAYMENT_METHOD_KEYS)
}
