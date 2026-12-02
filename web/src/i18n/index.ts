import { createI18n } from 'vue-i18n'
import en from './locales/en'
import zh from './locales/zh'
import ru from './locales/ru'

export const availableLocales = ['en', 'zh', 'ru'] as const
export type AppLocale = (typeof availableLocales)[number]

const STORAGE_KEY = 'cshell_locale'

/**
 * Explicit saved choice wins. A first visit (no saved choice) follows the
 * browser's primary language subtag, then falls back to English.
 */
export function preferredLocale(
  stored: string | null,
  languages: readonly string[] = [],
): AppLocale {
  if (availableLocales.includes(stored as AppLocale)) return stored as AppLocale
  for (const language of languages) {
    const primary = language.trim().toLowerCase().split(/[-_]/, 1)[0]
    if (availableLocales.includes(primary as AppLocale)) return primary as AppLocale
  }
  return 'en'
}

function initialLocale(): AppLocale {
  let stored: string | null = null
  if (typeof localStorage !== 'undefined') stored = localStorage.getItem(STORAGE_KEY)
  const languages =
    typeof navigator !== 'undefined'
      ? navigator.languages?.length
        ? navigator.languages
        : navigator.language
          ? [navigator.language]
          : []
      : []
  return preferredLocale(stored, languages)
}

const locale = initialLocale()
if (typeof document !== 'undefined') document.documentElement.lang = locale

export const i18n = createI18n({
  legacy: false,
  locale,
  fallbackLocale: 'en',
  messages: { en, zh, ru },
})

export function setLocale(locale: AppLocale): void {
  i18n.global.locale.value = locale
  if (typeof document !== 'undefined') document.documentElement.lang = locale
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(STORAGE_KEY, locale)
  }
}
