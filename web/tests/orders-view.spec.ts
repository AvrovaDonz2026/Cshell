import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import type { PaymentOrder } from '@/api/types'
import type { VueWrapper } from '@vue/test-utils'
import OrdersView from '@/views/OrdersView.vue'
import en from '@/i18n/locales/en'

interface MockResponse {
  ok: boolean
  status: number
  text: () => Promise<string>
}

function envelope(data: unknown): MockResponse {
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ code: 0, message: 'ok', data }),
  }
}

function pageResponse(
  items: PaymentOrder[],
  total: number,
  page: number,
  pageSize: number,
): MockResponse {
  return envelope({
    items,
    total,
    page,
    page_size: pageSize,
    pages: Math.ceil(total / pageSize),
  })
}

function order(id: number, status: string, minute: number): PaymentOrder {
  return {
    id,
    status,
    amount: 1,
    created_at: new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(),
  }
}

function mountOrders() {
  const i18n = createI18n({
    legacy: false,
    locale: 'en',
    messages: { en },
  })
  return mount(OrdersView, {
    global: { plugins: [i18n, createPinia()] },
  })
}

function orderRequests(): URL[] {
  return vi.mocked(fetch).mock.calls
    .map(([url]) => new URL(String(url), 'http://localhost'))
    .filter((url) => url.pathname.endsWith('/payment/orders/my'))
}

function renderedOrderIds(wrapper: VueWrapper): number[] {
  return wrapper
    .get('table.table tbody')
    .findAll('tr')
    .map((row) => Number(row.get('td').text()))
}

function stubOrderApi(streams: Record<string, PaymentOrder[]>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: RequestInfo | URL) => {
      const requestUrl = new URL(String(url), 'http://localhost')
      const status = requestUrl.searchParams.get('status')
      const page = Number(requestUrl.searchParams.get('page'))
      const pageSize = Number(requestUrl.searchParams.get('page_size'))
      const items = status
        ? streams[status] || []
        : Object.values(streams)
            .flat()
            .sort(
              (left, right) =>
                Date.parse(right.created_at || '') - Date.parse(left.created_at || ''),
            )
      const start = (page - 1) * pageSize
      return pageResponse(items.slice(start, start + pageSize), items.length, page, pageSize)
    }),
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}


describe('OrdersView status filters', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('merges paid streams by creation time across real pages, with first-stream tie precedence', async () => {
    const paid = Array.from({ length: 39 }, (_, index) =>
      order(1000 + index, 'PAID', 1000 - index),
    )
    const completed = [
      order(2000, 'COMPLETED', 1001),
      order(2001, 'COMPLETED', 982),
      order(2002, 'COMPLETED', 900),
    ]
    stubOrderApi({ PAID: paid, COMPLETED: completed })

    const wrapper = mountOrders()
    await flushPromises()
    expect(orderRequests()).toHaveLength(1)
    vi.mocked(fetch).mockClear()

    await wrapper.get('select').setValue('paid')
    await flushPromises()
    const firstPageCalls = orderRequests()
    expect(firstPageCalls).toHaveLength(2)
    expect(firstPageCalls.map((url) => url.searchParams.get('status')).sort()).toEqual([
      'COMPLETED',
      'PAID',
    ])
    expect(firstPageCalls.every((url) => url.searchParams.get('page') === '1')).toBe(true)
    expect(renderedOrderIds(wrapper)).toEqual([
      2000,
      ...Array.from({ length: 19 }, (_, index) => 1000 + index),
    ])
    expect(wrapper.find('.summary-item__value').text()).toBe('20')

    const next = wrapper
      .findAll('button')
      .find((button) => button.text() === en.common.next)
    expect(next).toBeTruthy()
    vi.mocked(fetch).mockClear()
    await next!.trigger('click')
    await flushPromises()

    const allCalls = orderRequests()
    expect(allCalls).toHaveLength(3)
    expect(
      allCalls.some(
        (url) =>
          url.searchParams.get('status') === 'PAID' &&
          url.searchParams.get('page') === '2',
      ),
    ).toBe(true)
    expect(
      allCalls.some(
        (url) =>
          url.searchParams.get('status') === 'COMPLETED' &&
          url.searchParams.get('page') === '2',
      ),
    ).toBe(false)
    expect(renderedOrderIds(wrapper)).toEqual([
      2001,
      ...Array.from({ length: 19 }, (_, index) => 1019 + index),
    ])
    expect(wrapper.find('.summary-item__value').text()).toBe('20')
  })

  it('queries both pending statuses and keeps all and single-status paths singular', async () => {
    stubOrderApi({
      PENDING: [order(301, 'PENDING', 120)],
      RECHARGING: [order(302, 'RECHARGING', 119)],
      FAILED: [order(303, 'FAILED', 118)],
    })

    const wrapper = mountOrders()
    await flushPromises()
    expect(orderRequests()).toHaveLength(1)
    expect(orderRequests()[0]!.searchParams.has('status')).toBe(false)

    vi.mocked(fetch).mockClear()
    await wrapper.get('select').setValue('pending')
    await flushPromises()
    expect(orderRequests().map((url) => url.searchParams.get('status')).sort()).toEqual([
      'PENDING',
      'RECHARGING',
    ])
    expect(renderedOrderIds(wrapper)).toEqual([301, 302])

    vi.mocked(fetch).mockClear()
    await wrapper.get('select').setValue('failed')
    await flushPromises()
    expect(orderRequests()).toHaveLength(1)
    expect(orderRequests()[0]!.searchParams.get('status')).toBe('FAILED')
    expect(renderedOrderIds(wrapper)).toEqual([303])

    vi.mocked(fetch).mockClear()
    await wrapper.get('select').setValue('all')
    await flushPromises()
    expect(orderRequests()).toHaveLength(1)
    expect(orderRequests()[0]!.searchParams.has('status')).toBe(false)
  })

  it('does not probe beyond the initial requests for an empty grouped status', async () => {
    stubOrderApi({})
    const wrapper = mountOrders()
    await flushPromises()
    vi.mocked(fetch).mockClear()

    await wrapper.get('select').setValue('paid')
    await flushPromises()

    expect(orderRequests()).toHaveLength(2)
    expect(orderRequests().every((url) => url.searchParams.get('page') === '1')).toBe(true)
    expect(wrapper.text()).toContain(en.orders.empty)
    expect(wrapper.find('.summary-item__value').text()).toBe('0')
  })

  it('ignores a grouped filter response that arrives after a newer filter', async () => {
    const paidResponse = deferred<MockResponse>()
    const completedResponse = deferred<MockResponse>()
    const pendingResponse = deferred<MockResponse>()
    const rechargingResponse = deferred<MockResponse>()
    vi.stubGlobal(
      'fetch',
      vi.fn((url: RequestInfo | URL) => {
        const requestUrl = new URL(String(url), 'http://localhost')
        const status = requestUrl.searchParams.get('status')
        if (status === 'PAID') return paidResponse.promise
        if (status === 'COMPLETED') return completedResponse.promise
        if (status === 'PENDING') return pendingResponse.promise
        if (status === 'RECHARGING') return rechargingResponse.promise
        return Promise.resolve(pageResponse([], 0, 1, 20))
      }),
    )

    const wrapper = mountOrders()
    await flushPromises()
    await wrapper.get('select').setValue('paid')
    await flushPromises()
    await wrapper.get('select').setValue('pending')
    await flushPromises()

    pendingResponse.resolve(pageResponse([order(401, 'PENDING', 200)], 1, 1, 20))
    rechargingResponse.resolve(pageResponse([order(402, 'RECHARGING', 199)], 1, 1, 20))
    await flushPromises()
    expect(renderedOrderIds(wrapper)).toEqual([401, 402])

    paidResponse.resolve(pageResponse([order(501, 'PAID', 300)], 1, 1, 20))
    completedResponse.resolve(pageResponse([order(502, 'COMPLETED', 299)], 1, 1, 20))
    await flushPromises()
    expect(renderedOrderIds(wrapper)).toEqual([401, 402])
  })

  it('keeps the pager usable through a no-match page search and finds a page-2-only result', async () => {
    // 24 orders across two grouped pages; only the last row carries the marker.
    stubOrderApi({
      PAID: [
        ...Array.from({ length: 12 }, (_, index) =>
          order(1000 + index, 'PAID', 1000 - index),
        ),
      ],
      COMPLETED: [
        ...Array.from({ length: 11 }, (_, index) =>
          order(3000 + index, 'COMPLETED', 987 - index),
        ),
        { ...order(3000 + 11, 'COMPLETED', 976), out_trade_no: 'page2only-trade' },
      ],
    })

    const wrapper = mountOrders()
    await flushPromises()
    vi.mocked(fetch).mockClear()

    await wrapper.get('select').setValue('paid')
    await flushPromises()
    const pageText = (page: number, pages: number) =>
      en.orders.page.replace('{page}', String(page)).replace('{pages}', String(pages))
    expect(wrapper.get('.workspace-page__actions .caption').text()).toBe(pageText(1, 2))
    expect(wrapper.find('.summary-item__value').text()).toBe('20')

    // Text search narrows the fetched page to nothing but keeps the pager active.
    await wrapper.get('input[type="search"]').setValue('page2only')
    expect(wrapper.find('.summary-item__value').text()).toBe('20')
    expect(wrapper.text()).toContain(en.orders.emptyFiltered)

    // The filter stays active while paging and finds the page-2-only trade no.
    const next = wrapper
      .findAll('button')
      .find((button) => button.text() === en.common.next)!
    await next.trigger('click')
    await flushPromises()
    expect(wrapper.get('.workspace-page__actions .caption').text()).toBe(pageText(2, 2))
    expect(wrapper.find('.summary-item__value').text()).toBe('4')
    expect(renderedOrderIds(wrapper)).toEqual([3000 + 11])

    // Going back keeps the still-filled filter over page 1.
    const prev = wrapper
      .findAll('button')
      .find((button) => button.text() === en.common.prev)!
    await prev.trigger('click')
    await flushPromises()
    expect(wrapper.get('.workspace-page__actions .caption').text()).toBe(pageText(1, 2))
    expect(wrapper.text()).toContain(en.orders.emptyFiltered)
    expect(wrapper.find('.summary-item__value').text()).toBe('20')
  })
})
