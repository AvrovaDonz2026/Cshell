import { describe, expect, it } from 'vitest'
import { createI18n } from 'vue-i18n'
import { formatValidity } from '@/lib/format'
import en from '@/i18n/locales/en'
import ru from '@/i18n/locales/ru'
import zh from '@/i18n/locales/zh'

function makeT(locale: 'en' | 'ru' | 'zh') {
  const i18n = createI18n({ legacy: false, locale, messages: { en, ru, zh } })
  return (key: string, params?: Record<string, unknown>): string =>
    i18n.global.t(key, params ?? {})
}

describe('formatValidity', () => {
  it('uses exact week units with Russian 1/2/5 plural forms', () => {
    const t = makeT('ru')
    expect(formatValidity('ru', 1, 'week', t)).toBe('1 неделя')
    expect(formatValidity('ru', 2, 'weeks', t)).toBe('2 недели')
    expect(formatValidity('ru', 5, 'week', t)).toBe('5 недель')
    expect(formatValidity('ru', 11, 'weeks', t)).toBe('11 недель')
    expect(formatValidity('ru', 21, 'week', t)).toBe('21 неделя')
  })

  it('uses exact month units and day fallback for everything else', () => {
    const t = makeT('ru')
    expect(formatValidity('ru', 1, 'month', t)).toBe('1 месяц')
    expect(formatValidity('ru', 2, 'months', t)).toBe('2 месяца')
    expect(formatValidity('ru', 5, 'months', t)).toBe('5 месяцев')
    for (const unit of [undefined, 'day', 'days', 'year', 'years', 'Week', 'WEEK', ' week ', 'month ']) {
      expect(formatValidity('ru', 2, unit, t)).toBe('2 дня')
    }
  })

  it('keeps localized week forms in English and Chinese', () => {
    expect(formatValidity('en', 1, 'week', makeT('en'))).toBe('1 week')
    expect(formatValidity('en', 5, 'weeks', makeT('en'))).toBe('5 weeks')
    expect(formatValidity('zh', 2, 'week', makeT('zh'))).toBe('2 周')
    expect(formatValidity('zh', 2, 'year', makeT('zh'))).toBe('2 天')
  })
})
