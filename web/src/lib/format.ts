type Translate = (key: string, params?: Record<string, unknown>) => string

const VALIDITY_BASES: Record<string, string> = {
  day: 'purchase.units.day',
  days: 'purchase.units.day',
  month: 'purchase.units.month',
  months: 'purchase.units.month',
  year: 'purchase.units.year',
  years: 'purchase.units.year',
}

export function formatNumber(
  value: number | undefined | null,
  locale: string,
  maximumFractionDigits = 2,
): string {
  if (value == null || Number.isNaN(value)) return '—'
  return new Intl.NumberFormat(locale, { maximumFractionDigits }).format(value)
}

export function formatMoney(
  value: number | undefined | null,
  currency: string | undefined,
  locale: string,
  maximumFractionDigits = 2,
): string {
  const text = formatNumber(value, locale, maximumFractionDigits)
  return currency ? `${text} ${currency}` : text
}

function pluralCategory(locale: string, count: number): string {
  try {
    return new Intl.PluralRules(locale).select(count)
  } catch {
    return 'other'
  }
}

export function formatPluralUnit(
  locale: string,
  count: number,
  baseKey: string,
  t: Translate,
  maximumFractionDigits = 0,
): string {
  const category = pluralCategory(locale, count)
  const number = formatNumber(count, locale, maximumFractionDigits)
  return `${number} ${t(`${baseKey}.${category}`)}`
}

export function formatRequestCount(locale: string, count: number, t: Translate): string {
  return formatPluralUnit(locale, count, 'usage.requestsUnit', t, 0)
}

export function formatValidity(
  locale: string,
  count: number,
  unit: string | undefined,
  t: Translate,
): string {
  const baseKey = unit ? VALIDITY_BASES[unit.toLowerCase()] : undefined
  if (!baseKey) return `${formatNumber(count, locale, 0)} ${unit || '—'}`
  return formatPluralUnit(locale, count, baseKey, t, 0)
}
export function formatDateTime(value: string | null | undefined, locale: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}
