<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { cancelOrder, fetchMyOrders } from '@/api/billing'
import type { Paginated, PaymentOrder } from '@/api/types'
import DataTable from '@/components/DataTable.vue'
import EmptyState from '@/components/EmptyState.vue'
import FilterToolbar from '@/components/FilterToolbar.vue'
import PanelCard from '@/components/PanelCard.vue'
import StatusBadge from '@/components/StatusBadge.vue'
import Button from '@/components/primitives/Button.vue'
import Input from '@/components/primitives/Input.vue'
import { normalizeOrderStatus, type NormalizedOrderStatus } from '@/lib/payment'
import { apiErrorMessage } from '@/lib/apiError'
import { formatDateTime, formatMoney, formatNumber } from '@/lib/format'

const { t, locale } = useI18n()

const STATUS_FILTERS = [
  'all',
  'pending',
  'paid',
  'expired',
  'failed',
  'cancelled',
] as const
type StatusFilter = (typeof STATUS_FILTERS)[number]

const ORDER_PAGE_SIZE = 20

interface OrderStatusStream {
  status: string
  total: number
  pageCache: Map<number, Paginated<PaymentOrder>>
}

const orders = ref<PaymentOrder[]>([])
const page = ref(1)
const pages = ref(1)
const total = ref(0)
const loading = ref(true)
const error = ref('')
const cancellingId = ref<number | null>(null)
const statusFilter = ref<StatusFilter>('all')
const search = ref('')

let loadGen = 0
let ordersController: AbortController | null = null

const statusLabel: Record<NormalizedOrderStatus, string> = {
  paid: 'orders.statusPaid',
  pending: 'orders.statusPending',
  expired: 'orders.statusExpired',
  failed: 'orders.statusFailed',
  cancelled: 'orders.statusCancelled',
  refunded: 'orders.statusRefunded',
  unknown: 'orders.statusUnknown',
}

const statusTones: Partial<Record<NormalizedOrderStatus, 'success' | 'warning' | 'danger'>> = {
  paid: 'success',
  pending: 'warning',
  expired: 'warning',
  failed: 'danger',
}

function normalized(order: PaymentOrder): NormalizedOrderStatus {
  const status = normalizeOrderStatus(order.status)
  if (status === 'unknown' && order.paid_at) return 'paid'
  return status
}

function isPending(order: PaymentOrder): boolean {
  return String(order.status || '').toUpperCase() === 'PENDING'
}

function statusText(order: PaymentOrder): string {
  return t(statusLabel[normalized(order)])
}

function formatAmount(order: PaymentOrder): string {
  const amount = order.pay_amount ?? order.amount
  return formatMoney(amount, order.currency, locale.value)
}

const paidTotal = computed(() =>
  orders.value
    .filter((order) => normalized(order) === 'paid')
    .reduce((sum, order) => {
      const amount = order.pay_amount ?? order.amount
      return sum + (typeof amount === 'number' ? amount : 0)
    }, 0),
)

const summary = computed(() => [
  {
    label: t('orders.summaryCount'),
    value: formatNumber(total.value, locale.value, 0),
  },
  {
    label: t('orders.summaryPending'),
    value: formatNumber(
      orders.value.filter((order) => normalized(order) === 'pending').length,
      locale.value,
      0,
    ),
  },
  {
    label: t('orders.summaryPaidValue'),
    value: formatNumber(paidTotal.value, locale.value),
  },
])

const visibleOrders = computed(() => {
  const term = search.value.trim().toLowerCase()
  let list = orders.value
  if (statusFilter.value !== 'all') {
    list = list.filter((order) => normalized(order) === statusFilter.value)
  }
  if (term) {
    list = list.filter((order) =>
      [
        String(order.id),
        order.out_trade_no,
        order.payment_type,
        order.order_type,
        order.created_at,
      ]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term)),
    )
  }
  return list
})

const filterOptions = computed(() =>
  STATUS_FILTERS.map((value) => ({
    value,
    label:
      value === 'all'
        ? t('orders.filterAll')
        : t(statusLabel[value as NormalizedOrderStatus]),
  })),
)

async function loadOrderStatusStream(
  status: string,
  signal: AbortSignal,
): Promise<OrderStatusStream> {
  const firstPage = await fetchMyOrders(1, ORDER_PAGE_SIZE, { status, signal })
  return {
    status,
    total: firstPage.total,
    pageCache: new Map([[1, firstPage]]),
  }
}

async function getStreamPage(
  stream: OrderStatusStream,
  pageNumber: number,
  signal: AbortSignal,
): Promise<Paginated<PaymentOrder>> {
  let pageData = stream.pageCache.get(pageNumber)
  if (!pageData) {
    pageData = await fetchMyOrders(pageNumber, ORDER_PAGE_SIZE, {
      status: stream.status,
      signal,
    })
    stream.pageCache.set(pageNumber, pageData)
  }
  return pageData
}

async function getStreamItem(
  stream: OrderStatusStream,
  index: number,
  signal: AbortSignal,
): Promise<PaymentOrder> {
  const pageNumber = Math.floor(index / ORDER_PAGE_SIZE) + 1
  const pageData = await getStreamPage(stream, pageNumber, signal)
  const order = pageData.items[index % ORDER_PAGE_SIZE]
  if (!order) throw new Error('Order status page is incomplete')
  return order
}

function createdAt(order: PaymentOrder): number {
  const timestamp = Date.parse(order.created_at ?? '')
  return Number.isNaN(timestamp) ? Number.NEGATIVE_INFINITY : timestamp
}

/** Finds the split of the newest `count` records without fetching a prefix. */
async function partitionStreams(
  first: OrderStatusStream,
  second: OrderStatusStream,
  count: number,
  signal: AbortSignal,
): Promise<[number, number]> {
  const total = first.total + second.total
  if (count === 0) return [0, 0]
  if (count === total) return [first.total, second.total]

  let low = Math.max(0, count - second.total)
  let high = Math.min(count, first.total)
  while (low <= high) {
    const firstCount = Math.floor((low + high) / 2)
    const secondCount = count - firstCount
    const [firstPrevious, secondNext] = await Promise.all([
      firstCount > 0
        ? getStreamItem(first, firstCount - 1, signal)
        : Promise.resolve(undefined),
      secondCount < second.total
        ? getStreamItem(second, secondCount, signal)
        : Promise.resolve(undefined),
    ])

    // A newer second-stream item belongs before the last included first item.
    if (
      firstPrevious &&
      secondNext &&
      createdAt(secondNext) > createdAt(firstPrevious)
    ) {
      high = firstCount - 1
      continue
    }

    const [firstNext, secondPrevious] = await Promise.all([
      firstCount < first.total
        ? getStreamItem(first, firstCount, signal)
        : Promise.resolve(undefined),
      secondCount > 0
        ? getStreamItem(second, secondCount - 1, signal)
        : Promise.resolve(undefined),
    ])

    // Equal timestamps favor the first stream, without an ID tie-break.
    if (
      firstNext &&
      secondPrevious &&
      createdAt(firstNext) >= createdAt(secondPrevious)
    ) {
      low = firstCount + 1
      continue
    }
    return [firstCount, secondCount]
  }
  throw new Error('Could not locate order page boundary')
}

async function getStreamRange(
  stream: OrderStatusStream,
  start: number,
  end: number,
  signal: AbortSignal,
): Promise<PaymentOrder[]> {
  const items: PaymentOrder[] = []
  for (let index = start; index < end; ) {
    const pageNumber = Math.floor(index / ORDER_PAGE_SIZE) + 1
    const pageData = await getStreamPage(stream, pageNumber, signal)
    const offset = index % ORDER_PAGE_SIZE
    const count = Math.min(end - index, pageData.items.length - offset)
    if (count <= 0) throw new Error('Order status page is incomplete')
    items.push(...pageData.items.slice(offset, offset + count))
    index += count
  }
  return items
}

function mergeOrderRanges(
  first: PaymentOrder[],
  second: PaymentOrder[],
  limit: number,
): PaymentOrder[] {
  const merged: PaymentOrder[] = []
  let firstIndex = 0
  let secondIndex = 0
  while (
    merged.length < limit &&
    (firstIndex < first.length || secondIndex < second.length)
  ) {
    const firstOrder = first[firstIndex]
    const secondOrder = second[secondIndex]
    if (
      secondOrder === undefined ||
      (firstOrder !== undefined && createdAt(firstOrder) >= createdAt(secondOrder))
    ) {
      merged.push(firstOrder!)
      firstIndex += 1
    } else {
      merged.push(secondOrder)
      secondIndex += 1
    }
  }
  return merged
}

async function fetchGroupedOrderPage(
  firstStatus: string,
  secondStatus: string,
  requestedPage: number,
  signal: AbortSignal,
): Promise<Paginated<PaymentOrder>> {
  const [first, second] = await Promise.all([
    loadOrderStatusStream(firstStatus, signal),
    loadOrderStatusStream(secondStatus, signal),
  ])
  const total = first.total + second.total
  const pages = Math.max(1, Math.ceil(total / ORDER_PAGE_SIZE))
  const page = Math.min(Math.max(1, requestedPage), pages)
  const start = (page - 1) * ORDER_PAGE_SIZE
  const end = Math.min(start + ORDER_PAGE_SIZE, total)

  if (total === 0) {
    return { items: [], total, page: 1, page_size: ORDER_PAGE_SIZE, pages }
  }

  if (page === 1) {
    const firstPage = first.pageCache.get(1)!
    const secondPage = second.pageCache.get(1)!
    return {
      items: mergeOrderRanges(firstPage.items, secondPage.items, end - start),
      total,
      page,
      page_size: ORDER_PAGE_SIZE,
      pages,
    }
  }

  const [firstStart, secondStart] = await partitionStreams(first, second, start, signal)
  const [firstItems, secondItems] = await Promise.all([
    getStreamRange(
      first,
      firstStart,
      Math.min(firstStart + ORDER_PAGE_SIZE, first.total),
      signal,
    ),
    getStreamRange(
      second,
      secondStart,
      Math.min(secondStart + ORDER_PAGE_SIZE, second.total),
      signal,
    ),
  ])
  return {
    items: mergeOrderRanges(firstItems, secondItems, end - start),
    total,
    page,
    page_size: ORDER_PAGE_SIZE,
    pages,
  }
}

/** The filter-specific entry point; all and single statuses stay one request. */
async function fetchOrdersForFilter(
  filter: StatusFilter,
  nextPage: number,
  signal: AbortSignal,
): Promise<Paginated<PaymentOrder>> {
  if (filter === 'all') return fetchMyOrders(nextPage, ORDER_PAGE_SIZE, { signal })
  if (filter === 'paid') {
    return fetchGroupedOrderPage('PAID', 'COMPLETED', nextPage, signal)
  }
  if (filter === 'pending') {
    return fetchGroupedOrderPage('PENDING', 'RECHARGING', nextPage, signal)
  }
  return fetchMyOrders(nextPage, ORDER_PAGE_SIZE, {
    status: filter.toUpperCase(),
    signal,
  })
}

async function load(nextPage = page.value): Promise<void> {
  const requestGen = ++loadGen
  ordersController?.abort()
  const controller = new AbortController()
  ordersController = controller
  loading.value = true
  error.value = ''
  try {
    const data = await fetchOrdersForFilter(statusFilter.value, nextPage, controller.signal)
    if (requestGen !== loadGen) return
    orders.value = data.items || []
    page.value = data.page || nextPage
    pages.value = Math.max(1, data.pages || 1)
    total.value = typeof data.total === 'number' ? data.total : orders.value.length
  } catch (err) {
    if (requestGen !== loadGen || controller.signal.aborted) return
    error.value = apiErrorMessage(t, err)
  } finally {
    if (requestGen === loadGen) {
      loading.value = false
      if (ordersController === controller) ordersController = null
    }
  }
}

async function onCancel(order: PaymentOrder): Promise<void> {
  if (cancellingId.value !== null) return
  cancellingId.value = order.id
  error.value = ''
  try {
    await cancelOrder(order.id)
    await load(page.value)
  } catch (err) {
    error.value = apiErrorMessage(t, err)
  } finally {
    cancellingId.value = null
  }
}

watch(statusFilter, () => {
  error.value = ''
  void load(1)
})

onMounted(() => {
  void load(1)
})

onBeforeUnmount(() => {
  loadGen += 1
  ordersController?.abort()
  ordersController = null
})
</script>

<template>
  <div class="workspace-page">
    <header class="workspace-page__head">
      <div class="workspace-page__head-text">
        <h1>{{ t('pages.orders') }}</h1>
        <p class="workspace-page__subtitle">{{ t('orders.subtitle') }}</p>
      </div>
    </header>

    <dl class="summary-strip">
      <div v-for="item in summary" :key="item.label" class="summary-item">
        <dt class="summary-item__caption caption">{{ item.label }}</dt>
        <dd class="summary-item__value numeric">{{ item.value }}</dd>
      </div>
    </dl>

    <PanelCard as="div">
      <FilterToolbar>
        <label class="filterbar__field">
          <span class="caption">{{ t('orders.filter') }}</span>
          <select v-model="statusFilter" class="filterbar__select">
            <option v-for="option in filterOptions" :key="option.value" :value="option.value">
              {{ option.label }}
            </option>
          </select>
        </label>
        <label class="filterbar__field filterbar__field--grow">
          <span class="caption">{{ t('orders.search') }}</span>
          <Input v-model="search" type="search" class="filterbar__input" :placeholder="t('orders.searchPlaceholder')" />
        </label>
      </FilterToolbar>

      <EmptyState v-if="loading">{{ t('common.loading') }}</EmptyState>
      <EmptyState v-else-if="error" tone="danger">{{ error }}</EmptyState>
      <EmptyState v-else-if="!orders.length">{{ t('orders.empty') }}</EmptyState>
      <EmptyState v-else-if="!visibleOrders.length">{{ t('orders.emptyFiltered') }}</EmptyState>

      <template v-else>
        <DataTable :label="t('pages.orders')">
          <template #head>
            <tr>
              <th scope="col">{{ t('orders.id') }}</th>
              <th scope="col" class="table-end">{{ t('orders.amount') }}</th>
              <th scope="col" class="table-end">{{ t('orders.payAmount') }}</th>
              <th scope="col">{{ t('orders.status') }}</th>
              <th scope="col">{{ t('orders.type') }}</th>
              <th scope="col">{{ t('orders.payment') }}</th>
              <th scope="col">{{ t('orders.tradeNo') }}</th>
              <th scope="col">{{ t('orders.created') }}</th>
              <th scope="col">{{ t('orders.expires') }}</th>
              <th scope="col">{{ t('orders.paid') }}</th>
              <th scope="col" class="table__actions table-end">{{ t('orders.actions') }}</th>
            </tr>
          </template>
          <tr v-for="order in visibleOrders" :key="order.id">
            <td class="mono">{{ order.id }}</td>
            <td class="table-end numeric">{{ formatMoney(order.amount, order.currency, locale) }}</td>
            <td class="table-end numeric">{{ formatAmount(order) }}</td>
            <td>
              <StatusBadge
                class="status"
                :class="`status--${normalized(order)}`"
                :tone="statusTones[normalized(order)]"
              >
                {{ statusText(order) }}
              </StatusBadge>
              <span
                v-if="order.status && normalized(order) === 'unknown'"
                class="status-raw caption"
              >
                {{ order.status }}
              </span>
            </td>
            <td>{{ order.order_type || '—' }}</td>
            <td>{{ order.payment_type || '—' }}</td>
            <td class="mono trade-no">
              {{ order.out_trade_no || '—' }}
            </td>
            <td class="order-date">{{ formatDateTime(order.created_at, locale) }}</td>
            <td class="order-date">{{ formatDateTime(order.expires_at, locale) }}</td>
            <td class="order-date">{{ formatDateTime(order.paid_at, locale) }}</td>
            <td class="table__actions table-end">
              <Button
                v-if="isPending(order)"
                variant="secondary"
                :disabled="cancellingId === order.id"
                @click="onCancel(order)"
              >
                {{ cancellingId === order.id ? t('orders.cancelling') : t('orders.cancel') }}
              </Button>
              <span v-else>—</span>
            </td>
          </tr>
        </DataTable>

        <div class="workspace-page__actions pager">
          <Button
            variant="secondary"
            :disabled="page <= 1 || loading"
            @click="load(page - 1)"
          >
            {{ t('common.prev') }}
          </Button>
          <span class="caption">
            {{ t('orders.page', { page, pages }) }}
          </span>
          <Button
            variant="secondary"
            :disabled="page >= pages || loading"
            @click="load(page + 1)"
          >
            {{ t('common.next') }}
          </Button>
        </div>
      </template>
    </PanelCard>
  </div>
</template>

<style scoped>
.summary-strip {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
  gap: var(--cshell-space-4);
  margin: 0;
}

.summary-item {
  min-width: 0;
  padding-block: var(--cshell-space-3);
  border-block-start: 1px solid var(--cshell-border-strong);
  overflow-wrap: anywhere;
}

.summary-item__value {
  margin: var(--cshell-space-1) 0 0;
  font-family: var(--cshell-font-mono);
  font-size: 1.35rem;
  font-weight: var(--cshell-weight-medium);
}

.filterbar__field {
  display: grid;
  flex: 0 1 11rem;
  gap: var(--cshell-space-1);
}

.filterbar__field--grow {
  flex: 1 1 16rem;
}

.filterbar__select {
  width: 100%;
  min-height: var(--cshell-control-height);
  padding-inline: var(--cshell-space-3);
  border: 1px solid var(--cshell-control-border);
  border-radius: var(--cshell-radius-control);
  background-color: var(--cshell-surface);
  color: var(--cshell-text);
}

.table-end {
  text-align: end;
  white-space: nowrap;
}

.trade-no {
  min-width: 8rem;
  overflow-wrap: anywhere;
}

.order-date {
  white-space: nowrap;
}

.status-raw {
  display: block;
  margin-block-start: var(--cshell-space-1);
}

.mono,
.table-end.numeric,
.order-date {
  font-family: var(--cshell-font-mono);
}

.pager {
  justify-content: flex-end;
}
</style>
