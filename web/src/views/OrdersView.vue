<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { cancelOrder, fetchMyOrders } from '@/api/billing'
import type { PaymentOrder } from '@/api/types'
import { ApiError } from '@/api/types'
import DataTable from '@/components/DataTable.vue'
import EmptyState from '@/components/EmptyState.vue'
import FilterToolbar from '@/components/FilterToolbar.vue'
import PanelCard from '@/components/PanelCard.vue'
import StatusBadge from '@/components/StatusBadge.vue'
import Button from '@/components/primitives/Button.vue'
import Input from '@/components/primitives/Input.vue'
import { normalizeOrderStatus, type NormalizedOrderStatus } from '@/lib/payment'

const { t } = useI18n()

const STATUS_FILTERS = [
  'all',
  'pending',
  'paid',
  'expired',
  'failed',
  'cancelled',
] as const
type StatusFilter = (typeof STATUS_FILTERS)[number]

const orders = ref<PaymentOrder[]>([])
const page = ref(1)
const pages = ref(1)
const total = ref(0)
const loading = ref(true)
const error = ref('')
const cancellingId = ref<number | null>(null)
const statusFilter = ref<StatusFilter>('all')
const search = ref('')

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
  if (amount == null) return '—'
  const currency = order.currency
  return currency ? `${amount} ${currency}` : String(amount)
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
    value: String(total.value),
  },
  {
    label: t('orders.summaryPending'),
    value: String(
      orders.value.filter((order) => normalized(order) === 'pending').length,
    ),
  },
  {
    label: t('orders.summaryPaidValue'),
    value: new Intl.NumberFormat(undefined, {
      maximumFractionDigits: 2,
    }).format(paidTotal.value),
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

async function load(nextPage = page.value): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const status = statusFilter.value === 'all' ? undefined : statusFilter.value
    const data = await fetchMyOrders(nextPage, 20, status ? { status } : {})
    orders.value = data.items || []
    page.value = data.page || nextPage
    pages.value = Math.max(1, data.pages || 1)
    total.value = typeof data.total === 'number' ? data.total : orders.value.length
  } catch (err) {
    error.value =
      err instanceof ApiError || err instanceof Error
        ? err.message
        : t('common.error')
  } finally {
    loading.value = false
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
    error.value =
      err instanceof ApiError || err instanceof Error
        ? err.message
        : t('common.error')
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
            <td class="table-end numeric">{{ order.amount }}{{ order.currency ? ` ${order.currency}` : '' }}</td>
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
                v-if="order.status && order.status !== statusText(order)"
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
            <td class="order-date">{{ order.created_at || '—' }}</td>
            <td class="order-date">{{ order.expires_at || '—' }}</td>
            <td class="order-date">{{ order.paid_at || '—' }}</td>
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
