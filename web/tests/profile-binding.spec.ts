import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import ProfileView from '@/views/ProfileView.vue'
import { useAuthStore } from '@/stores/auth'
import en from '@/i18n/locales/en'
import zh from '@/i18n/locales/zh'
import ru from '@/i18n/locales/ru'

const bindingPath = '/bot/v1/bindings/code'
const chatId = '9007199254740993'
const profile = { id: 7, email: 'person@example.test', username: 'person', role: 'user' }

function stubFetch(bindingResponses: { status: number; body: unknown }[]) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url === '/api/v1/user/profile' && !init?.method) {
      return new Response(JSON.stringify({ code: 0, data: profile }))
    }
    if (url === bindingPath && init?.method === 'POST') {
      const response = bindingResponses.shift()
      if (!response) throw new Error('Unexpected binding attempt')
      return new Response(JSON.stringify(response.body), { status: response.status })
    }
    throw new Error(`Unexpected request: ${init?.method || 'GET'} ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function mountProfileState(locale: 'en' | 'zh' | 'ru' = 'en') {
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  auth.applyPayload({
    access_token: 'browser-access-token',
    refresh_token: 'browser-refresh-token',
    expires_in: 86_400,
    user: profile,
  })
  const i18n = createI18n({ legacy: false, locale, messages: { en, zh, ru } })
  const wrapper = mount(ProfileView, { global: { plugins: [i18n, pinia] } })
  await flushPromises()
  return { wrapper, auth }
}

async function mountProfile(locale: 'en' | 'zh' | 'ru' = 'en') {
  return (await mountProfileState(locale)).wrapper
}

enableAutoUnmount(afterEach)

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  localStorage.clear()
})

describe('Profile Telegram binding consumer', () => {
  it.each(['en', 'zh', 'ru'] as const)('uses the authenticated raw relay and allows another attempt (%s)', async locale => {
    const fetchMock = stubFetch([
      { status: 201, body: { code: 'first-code', expires_in: 600 } },
      { status: 201, body: { code: 'second-code', expires_in: 300 } },
    ])
    const wrapper = await mountProfile(locale)
    const form = wrapper.get('form[aria-labelledby="telegram-binding-title"]')
    expect(form.text()).toContain('/start')
    expect(form.findAll('input[type="password"]')).toHaveLength(1)
    expect(form.get('#telegram-chat-id').attributes('pattern')).toBe('[1-9][0-9]{0,15}')
    expect(form.get('button[type="submit"]').attributes('disabled')).toBeDefined()

    await form.get('#telegram-chat-id').setValue(chatId)
    await form.get('#telegram-password').setValue('first-password')
    await form.trigger('submit')
    await flushPromises()

    expect(form.get('.telegram-code').text()).toBe('first-code')
    expect(form.get('.telegram-code').attributes('role')).toBe('status')
    expect(form.text()).toContain('600')
    expect(form.get<HTMLInputElement>('#telegram-password').element.value).toBe('')
    expect(form.get('button[type="submit"]').attributes('disabled')).toBeDefined()

    await form.get('#telegram-password').setValue('second-password')
    await form.trigger('submit')
    await flushPromises()
    expect(form.get('.telegram-code').text()).toBe('second-code')
    expect(form.text()).not.toContain('first-code')
    expect(form.text()).toContain('300')

    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/user/profile')
    const bindingCalls = fetchMock.mock.calls.filter(([url]) => url === bindingPath)
    expect(bindingCalls).toHaveLength(2)
    for (const [index, [, init]] of bindingCalls.entries()) {
      expect(init?.method).toBe('POST')
      const headers = new Headers(init?.headers)
      expect(headers.get('Authorization')).toBe('Bearer browser-access-token')
      expect(headers.get('Content-Type')).toBe('application/json')
      expect(JSON.parse(String(init?.body))).toEqual({
        telegram_chat_id: chatId,
        email: profile.email,
        password: index === 0 ? 'first-password' : 'second-password',
      })
    }
  })

  it('renders a real relay error and recovers on a subsequent submission', async () => {
    stubFetch([
      { status: 403, body: { message: 'Binding authorization rejected' } },
      { status: 201, body: { code: 'retry-code', expires_in: 600 } },
    ])
    const wrapper = await mountProfile()
    const form = wrapper.get('form[aria-labelledby="telegram-binding-title"]')
    expect(form.text()).not.toContain('No Telegram chat is linked')
    await form.get('#telegram-chat-id').setValue(chatId)
    await form.get('#telegram-password').setValue('wrong-password')
    await form.trigger('submit')
    await flushPromises()
    expect(form.get('[role="alert"]').text()).toBe(en.profile.telegramErrorRejected)
    expect(form.find('.telegram-code').exists()).toBe(false)
    expect(form.get<HTMLInputElement>('#telegram-password').element.value).toBe('')

    await form.get('#telegram-password').setValue('correct-password')
    await form.trigger('submit')
    await flushPromises()
    expect(form.find('[role="alert"]').exists()).toBe(false)
    expect(form.get('.telegram-code').text()).toBe('retry-code')
  })

  it('rejects noncanonical private chat IDs without making a relay request', async () => {
    const fetchMock = stubFetch([])
    const wrapper = await mountProfile()
    const form = wrapper.get('form[aria-labelledby="telegram-binding-title"]')
    await form.get('#telegram-password').setValue('password')
    for (const invalid of ['0', '0123', '-123', '1.5', '1e3', '12345678901234567', ' 123', '123 ']) {
      await form.get('#telegram-chat-id').setValue(invalid)
      expect(form.get('button[type="submit"]').attributes('disabled')).toBeDefined()
      await form.trigger('submit')
    }
    expect(fetchMock.mock.calls.filter(([url]) => url === bindingPath)).toHaveLength(0)
    expect(form.find('.telegram-code').exists()).toBe(false)
  })

  it.each(['en', 'zh', 'ru'] as const)(
    'shows distinct localized relay login errors without refreshing or clearing the session (%s)',
    async locale => {
      const messages = { en, zh, ru }[locale]
      const fetchMock = stubFetch([
        { status: 422, body: { error: 'invalid_credentials' } },
        { status: 422, body: { error: 'login_rejected' } },
        { status: 422, body: { error: 'two_factor_required' } },
        { status: 422, body: { error: 'captcha_required' } },
        { status: 201, body: { code: 'recovered-code', expires_in: 600 } },
      ])
      const { wrapper, auth } = await mountProfileState(locale)
      const form = wrapper.get('form[aria-labelledby="telegram-binding-title"]')
      await form.get('#telegram-chat-id').setValue(chatId)

      await form.get('#telegram-password').setValue('wrong-password')
      await form.trigger('submit')
      await flushPromises()
      expect(form.get('[role="alert"]').text()).toBe(messages.profile.telegramErrorInvalidCredentials)
      expect(fetchMock.mock.calls.some(([url]) => url === '/api/v1/auth/refresh')).toBe(false)
      expect(auth.accessToken).toBe('browser-access-token')
      expect(auth.isAuthenticated).toBe(true)
      expect(localStorage.getItem('auth_token')).toBe('browser-access-token')
      expect(form.find('.telegram-code').exists()).toBe(false)

      await form.get('#telegram-password').setValue('restricted-password')
      await form.trigger('submit')
      await flushPromises()
      expect(form.get('[role="alert"]').text()).toBe(messages.profile.telegramErrorLoginRejected)
      expect(auth.accessToken).toBe('browser-access-token')
      expect(form.find('.telegram-code').exists()).toBe(false)

      await form.get('#telegram-password').setValue('two-factor-password')
      await form.trigger('submit')
      await flushPromises()
      expect(form.get('[role="alert"]').text()).toBe(messages.profile.telegramErrorTwoFactorRequired)
      expect(fetchMock.mock.calls.some(([url]) => url === '/api/v1/auth/refresh')).toBe(false)
      expect(auth.accessToken).toBe('browser-access-token')
      expect(auth.isAuthenticated).toBe(true)
      expect(localStorage.getItem('auth_token')).toBe('browser-access-token')
      expect(form.find('.telegram-code').exists()).toBe(false)
      expect(messages.profile.telegramErrorTwoFactorRequired).toMatch(
        locale === 'en' ? /administrator/i : locale === 'ru' ? /администратор/i : /管理员/,
      )
      expect(messages.profile.telegramErrorTwoFactorRequired).not.toMatch(/disable|turn off|OTP|one-time code/i)

      await form.get('#telegram-password').setValue('captcha-password')
      await form.trigger('submit')
      await flushPromises()
      expect(form.get('[role="alert"]').text()).toBe(messages.profile.telegramErrorCaptchaRequired)
      expect(fetchMock.mock.calls.some(([url]) => url === '/api/v1/auth/refresh')).toBe(false)
      expect(auth.accessToken).toBe('browser-access-token')
      expect(auth.isAuthenticated).toBe(true)
      expect(localStorage.getItem('auth_token')).toBe('browser-access-token')
      expect(form.find('.telegram-code').exists()).toBe(false)
      expect(messages.profile.telegramErrorCaptchaRequired).not.toMatch(/disable|bypass|turn off|отключ|关闭/i)

      await form.get('#telegram-password').setValue('correct-password')
      await form.trigger('submit')
      await flushPromises()
      expect(form.find('[role="alert"]').exists()).toBe(false)
      expect(form.get('.telegram-code').text()).toBe('recovered-code')
      expect(auth.isAuthenticated).toBe(true)
    },
  )

  it('preserves the relay profile-mismatch 403 message', async () => {
    stubFetch([{ status: 403, body: {} }, { status: 429, body: { error: 'rate_limited' } }])
    const wrapper = await mountProfile()
    const form = wrapper.get('form[aria-labelledby="telegram-binding-title"]')
    await form.get('#telegram-chat-id').setValue(chatId)
    await form.get('#telegram-password').setValue('correct-password')
    await form.trigger('submit')
    await flushPromises()
    expect(form.get('[role="alert"]').text()).toBe(en.profile.telegramErrorRejected)

    await form.get('#telegram-password').setValue('another-password')
    await form.trigger('submit')
    await flushPromises()
    expect(form.get('[role="alert"]').text()).toBe(en.profile.telegramErrorRateLimited)
  })

  it('keeps browser-auth 401 refresh and session clearing for binding requests', async () => {
    let bindingAttempts = 0
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/v1/user/profile' && !init?.method) {
        return new Response(JSON.stringify({ code: 0, data: profile }))
      }
      if (url === '/api/v1/auth/refresh' && init?.method === 'POST') {
        return new Response(null, { status: 401 })
      }
      if (url === bindingPath && init?.method === 'POST') {
        bindingAttempts += 1
        return new Response(null, { status: 401 })
      }
      throw new Error(`Unexpected request: ${init?.method || 'GET'} ${url}`)
    }))
    const { wrapper, auth } = await mountProfileState()
    const form = wrapper.get('form[aria-labelledby="telegram-binding-title"]')
    await form.get('#telegram-chat-id').setValue(chatId)
    await form.get('#telegram-password').setValue('password')
    await form.trigger('submit')
    await flushPromises()

    expect(form.get('[role="alert"]').text()).toBe(en.profile.telegramErrorAuth)
    expect(bindingAttempts).toBe(1)
    expect(auth.accessToken).toBeNull()
    expect(auth.refreshToken).toBeNull()
    expect(auth.isAuthenticated).toBe(false)
    expect(localStorage.getItem('auth_token')).toBeNull()
  })

  it('renders the localized PASSWORD_INCORRECT reason for a password change', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url === '/api/v1/user/profile' && !init?.method) {
        return new Response(JSON.stringify({ code: 0, data: profile }))
      }
      if (url === '/api/v1/user/password' && init?.method === 'PUT') {
        return new Response(JSON.stringify({
          code: 400,
          message: 'raw upstream password text',
          reason: 'PASSWORD_INCORRECT',
        }), { status: 400 })
      }
      throw new Error(`Unexpected request: ${init?.method || 'GET'} ${url}`)
    }))
    const { wrapper } = await mountProfileState('ru')
    const passwordForm = wrapper
      .findAll('form')
      .find((form) => form.find('input[autocomplete="new-password"]').exists())
    expect(passwordForm).toBeDefined()
    await passwordForm!.find('input[autocomplete="current-password"]').setValue('old-password')
    await passwordForm!.find('input[autocomplete="new-password"]').setValue('new-password')
    await passwordForm!.trigger('submit')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toBe(ru.profile.passwordIncorrect)
    expect(wrapper.text()).not.toContain('raw upstream password text')
  })
})
