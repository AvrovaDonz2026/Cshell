import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, disposePinia, setActivePinia, type Pinia } from 'pinia'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import { defineComponent, h, onBeforeUnmount, ref } from 'vue'
import App from '@/App.vue'
import { useAuthStore } from '@/stores/auth'

/**
 * Fixture protected view with observable local state and a mount counter, so
 * remount vs. preserved-state is distinguishable without a backend.
 */
const mountLog: Array<{ instance: number; unmounted: boolean }> = []
let nextInstance = 0

const ProtectedFixture = defineComponent({
  name: 'ProtectedFixture',
  setup() {
    const instance = ++nextInstance
    const draft = ref('')
    onBeforeUnmount(() => {
      mountLog.push({ instance, unmounted: true })
    })
    return () =>
      h('section', { class: 'protected-fixture', 'data-instance': String(instance) }, [
        h(
          'button',
          {
            class: 'type-action',
            onClick: () => {
              draft.value = `draft-on-instance-${instance}`
            },
          },
          'type',
        ),
        h('span', { class: 'draft' }, draft.value),
      ])
  },
})

const LoginFixture = {
  name: 'LoginFixture',
  setup: () => () => h('div', { class: 'login-fixture' }, 'login-page'),
}

function okEnvelope(data: unknown) {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ code: 0, message: 'ok', data }),
  }
}

const USER_A = { id: 7, email: 'a@example.invalid', role: 'user' }
const USER_B = { id: 8, email: 'b@example.invalid', role: 'user' }

type FixtureUser = { id: number; email: string; role: string }

/** Write-only: what another tab persists. Never touches this tab's store. */
function writeStoredSession(
  sessionId: string,
  user: FixtureUser,
  tokens: { access: string; refresh: string },
) {
  localStorage.setItem('auth_token', tokens.access)
  localStorage.setItem('refresh_token', tokens.refresh)
  localStorage.setItem('auth_user', JSON.stringify(user))
  localStorage.setItem('token_expires_at', String(Date.now() + 60_000))
  localStorage.setItem('auth_session_id', sessionId)
}

/** Initial tab only: persist, then hydrate the real store from storage. */
function seedSession(
  pinia: Pinia,
  sessionId: string,
  user: FixtureUser,
  tokens: { access: string; refresh: string },
) {
  writeStoredSession(sessionId, user, tokens)
  const auth = useAuthStore(pinia)
  auth.hydrate()
  return auth
}

function buildRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/dashboard',
        name: 'dashboard',
        component: ProtectedFixture,
        meta: { requiresAuth: true },
      },
      { path: '/login', name: 'login', component: LoginFixture, meta: { guest: true } },
    ],
  })
}

async function mountApp(pinia: Pinia, router: Router, initialPath = '/dashboard') {
  setActivePinia(pinia)
  await router.push(initialPath)
  await router.isReady()
  const wrapper = mount(App, {
    attachTo: document.body,
    global: { plugins: [pinia, router] },
  })
  await flushPromises()
  return wrapper
}

function fireStorage(key: string | null = 'auth_token') {
  window.dispatchEvent(new StorageEvent('storage', { key, newValue: null }))
}

describe('App cross-tab session handling', () => {
  let pinia: Pinia
  let router: Router
  let wrapper: VueWrapper | undefined

  beforeEach(() => {
    localStorage.clear()
    document.body.innerHTML = ''
    mountLog.length = 0
    nextInstance = 0
    pinia = createPinia()
    setActivePinia(pinia)
    vi.stubGlobal('fetch', vi.fn(async () => okEnvelope({ registration_enabled: true })))
    router = buildRouter()
  })

  afterEach(async () => {
    wrapper?.unmount()
    wrapper = undefined
    disposePinia(pinia)
    vi.unstubAllGlobals()
    await flushPromises()
  })

  it('leaves an already-mounted protected page for login when another tab logs out', async () => {
    seedSession(pinia, 'session-a', USER_A, { access: 'access-a1', refresh: 'refresh-a1' })
    wrapper = await mountApp(pinia, router, '/dashboard')
    const fixture = wrapper.find('.protected-fixture')
    expect(fixture.exists()).toBe(true)
    await fixture.find('.type-action').trigger('click')
    expect(fixture.find('.draft').text()).toContain('draft-on-instance-')
    const firstInstance = fixture.attributes('data-instance')

    // Another tab logs out: storage is cleared there, event lands here.
    for (const key of ['auth_token', 'refresh_token', 'auth_user', 'token_expires_at', 'auth_session_id']) {
      localStorage.removeItem(key)
    }
    fireStorage('auth_token')
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('login')
    expect(wrapper.find('.protected-fixture').exists()).toBe(false)
    expect(wrapper.find('.login-fixture').exists()).toBe(true)
    expect(mountLog).toContainEqual({ instance: Number(firstInstance), unmounted: true })
  })

  it('mounts fresh on same-route relogin, never retaining previous child state (incl. same account)', async () => {
    seedSession(pinia, 'session-a', USER_A, { access: 'access-a1', refresh: 'refresh-a1' })
    wrapper = await mountApp(pinia, router, '/dashboard')
    const first = wrapper.find('.protected-fixture')
    const firstInstance = first.attributes('data-instance')
    await first.find('.type-action').trigger('click')
    expect(first.find('.draft').text()).toBe(`draft-on-instance-${firstInstance}`)

    // Another tab logs in as a different account: storage write only, then
    // the storage event through the real listener — no hydrate shortcut.
    writeStoredSession('session-b', USER_B, { access: 'access-b1', refresh: 'refresh-b1' })
    fireStorage('auth_session_id')
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('dashboard')
    const second = wrapper.find('.protected-fixture')
    expect(second.exists()).toBe(true)
    expect(second.attributes('data-instance')).not.toBe(firstInstance)
    expect(second.find('.draft').text()).toBe('')
    expect(mountLog).toContainEqual({ instance: Number(firstInstance), unmounted: true })

    // Same account, brand-new login (new session id) — still fresh.
    const secondInstance = second.attributes('data-instance')
    await second.find('.type-action').trigger('click')
    expect(second.find('.draft').text()).toBe(`draft-on-instance-${secondInstance}`)
    writeStoredSession('session-b2', USER_B, { access: 'access-b2', refresh: 'refresh-b2' })
    fireStorage('auth_session_id')
    await flushPromises()

    expect(router.currentRoute.value.name).toBe('dashboard')
    const third = wrapper.find('.protected-fixture')
    expect(third.attributes('data-instance')).not.toBe(secondInstance)
    expect(third.find('.draft').text()).toBe('')
    expect(mountLog).toContainEqual({ instance: Number(secondInstance), unmounted: true })
  })

  it('preserves the mounted protected view across a same-session token rotation', async () => {
    seedSession(pinia, 'session-a', USER_A, { access: 'access-a1', refresh: 'refresh-a1' })
    wrapper = await mountApp(pinia, router, '/dashboard')
    const fixture = wrapper.find('.protected-fixture')
    const instance = fixture.attributes('data-instance')
    await fixture.find('.type-action').trigger('click')
    const draftBefore = fixture.find('.draft').text()
    expect(draftBefore).toBe(`draft-on-instance-${instance}`)

    // Another tab rotates tokens under the SAME logical session id.
    writeStoredSession('session-a', USER_A, { access: 'access-a2', refresh: 'refresh-a2' })
    fireStorage('refresh_token')
    await flushPromises()

    const after = wrapper.find('.protected-fixture')
    expect(after.exists()).toBe(true)
    expect(after.attributes('data-instance')).toBe(instance)
    expect(after.find('.draft').text()).toBe(draftBefore)
    expect(mountLog.filter((e) => e.unmounted)).toHaveLength(0)
    expect(router.currentRoute.value.name).toBe('dashboard')
  })
})
