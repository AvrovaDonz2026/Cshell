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

async function mountProfile(locale: 'en' | 'zh' | 'ru' = 'en') {
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  auth.accessToken = 'browser-access-token'
  const i18n = createI18n({ legacy: false, locale, messages: { en, zh, ru } })
  const wrapper = mount(ProfileView, { global: { plugins: [i18n, pinia] } })
  await flushPromises()
  return wrapper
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
    expect(form.get('[role="alert"]').text()).toBe('Binding authorization rejected')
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
})
