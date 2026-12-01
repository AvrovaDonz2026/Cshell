<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { fetchMyOrders, fetchSubscriptionSummary } from '@/api/billing'
import { fetchKeys } from '@/api/keys'
import { fetchDashboardStats, fetchUsageTrend } from '@/api/usage'
import { buildHeatmapDays, buildYearMonthLabels, defaultRangeForScale, weekCountForDays, type HeatmapScale } from '@/utils/heatmap'
import EmptyState from '@/components/EmptyState.vue'
import FilterToolbar from '@/components/FilterToolbar.vue'
import PanelCard from '@/components/PanelCard.vue'
import Button from '@/components/primitives/Button.vue'
import Input from '@/components/primitives/Input.vue'
import UsageTrendChart from '@/components/user/UsageTrendChart.vue'
import { buildTrendSeries } from '@/utils/trendChart'
import {
  loadTrendViewMode,
  saveTrendViewMode,
  type TrendViewMode,
} from '@/lib/viewPreference'
import type { TrendPoint } from '@/api/types'
import type { ApiKey, DashboardStats, SubscriptionSummary } from '@/api/types'
import { ApiError } from '@/api/types'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'

const { t, locale } = useI18n()
const auth = useAuthStore()
const settings = useSettingsStore()

const stats = ref<DashboardStats | null>(null)
const dashboardScale = ref<HeatmapScale>('month')
/** Dashboard keeps its own persisted view choice, separate from Usage. */
const DASH_VIEW_STORAGE_KEY = 'cshell_dash_view'
const dashboardViewMode = ref<TrendViewMode>(
  loadTrendViewMode(DASH_VIEW_STORAGE_KEY),
)

function onDashboardViewMode(next: TrendViewMode): void {
  dashboardViewMode.value = next
  saveTrendViewMode(DASH_VIEW_STORAGE_KEY, next)
}
const dashboardDraftStart = ref('')
const dashboardDraftEnd = ref('')
const dashboardStart = ref('')
const dashboardEnd = ref('')
const dashboardPoints = ref<TrendPoint[]>([])
const dashboardLoading = ref(false)
const dashboardError = ref('')
let dashboardGeneration = 0
let dashboardController: AbortController | null = null
const dashboardMetric = 'requests' as const
const dashboardCells = computed(() => buildHeatmapDays(dashboardPoints.value, dashboardStart.value, dashboardEnd.value, dashboardMetric))
const dashboardWeeks = computed(() => weekCountForDays(dashboardCells.value))
const dashboardLabels = computed(() => buildYearMonthLabels(dashboardCells.value, locale.value === 'ru' ? 'ru-RU' : locale.value === 'zh' ? 'zh' : 'en'))
const dashboardMax = computed(() => Math.max(0, ...dashboardCells.value.filter((cell) => cell.inRange).map((cell) => cell.value)))
/** Line-chart series for the dashboard trend panel; derived from the loaded points. */
const dashboardTrendSeries = computed(() => buildTrendSeries(dashboardPoints.value, dashboardMetric))
const dashboardViewModes: { id: 'heatmap' | 'line'; labelKey: string }[] = [
  { id: 'heatmap', labelKey: 'usage.viewHeatmap' },
  { id: 'line', labelKey: 'usage.viewLine' },
]
const loading = ref(true)
const error = ref('')

const subscription = ref<SubscriptionSummary | null>(null)
const subscriptionLoading = ref(false)

function formatNumber(value: number | undefined): string {
  if (value == null || Number.isNaN(value)) return '—'
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(
    value,
  )
}

function formatMoney(value: number | undefined): string {
  if (value == null || Number.isNaN(value)) return '—'
  const currency = settings.settings?.billing_currency
  const text = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(value)
  return currency ? `${text} ${currency}` : text
}

const balanceText = computed(() => formatMoney(auth.user?.balance))

const todayMetrics = computed(() => [
  {
    label: t('dashboard.todayRequests'),
    value: formatNumber(stats.value?.today_requests),
  },
  {
    label: t('dashboard.todayTokens'),
    value: formatNumber(stats.value?.today_tokens),
  },
  {
    label: t('dashboard.todayCost'),
    value: formatNumber(stats.value?.today_cost),
  },
  {
    label: t('dashboard.todayActualCost'),
    value: formatNumber(stats.value?.today_actual_cost),
  },
])

const totals = computed(() => [
  {
    label: t('dashboard.totalRequests'),
    value: formatNumber(stats.value?.total_requests),
  },
  {
    label: t('dashboard.totalTokens'),
    value: formatNumber(stats.value?.total_tokens),
  },
  {
    label: t('dashboard.totalCost'),
    value: formatNumber(stats.value?.total_cost),
  },
  {
    label: t('dashboard.totalActualCost'),
    value: formatNumber(stats.value?.total_actual_cost),
  },
  {
    label: t('dashboard.averageDuration'),
    value: formatNumber(stats.value?.average_duration_ms),
  },
  {
    label: t('dashboard.activeKeys'),
    value: formatNumber(stats.value?.active_api_keys),
  },
  {
    label: `${t('dashboard.rpm')} / ${t('dashboard.tpm')}`,
    value: `${formatNumber(stats.value?.rpm)} / ${formatNumber(stats.value?.tpm)}`,
  },
])

const activeSubscriptions = computed(
  () => subscription.value?.active_count ?? null,
)

/** Welcome text falls back to the email local-part when no username exists. */
const displayName = computed(() => auth.user?.username || auth.user?.email || '')

/** Real, client-side filtered pending counts. Nothing here is fabricated. */
const pendingOrdersCount = ref<number | null>(null)
const pendingKeysCount = ref<number | null>(null)

/** Keys expiring within 7 days (or already expired but still listed). */
const EXPIRY_WINDOW_DAYS = 7
const EXPIRY_WINDOW_MS = EXPIRY_WINDOW_DAYS * 24 * 60 * 60 * 1000

function isExpiringSoon(key: ApiKey): boolean {
  if (!key.expires_at) return false
  const expiresAt = Date.parse(key.expires_at)
  if (!Number.isFinite(expiresAt)) return false
  return expiresAt <= Date.now() + EXPIRY_WINDOW_MS
}

async function loadPending(): Promise<void> {
  // Failures degrade to "unknown" (—) instead of breaking the dashboard.
  fetchMyOrders(1, 20, { status: 'PENDING' })
    .then((result) => {
      pendingOrdersCount.value = result.total ?? result.items?.length ?? 0
    })
    .catch(() => {
      pendingOrdersCount.value = null
    })
  fetchKeys(1, 100)
    .then((result) => {
      pendingKeysCount.value = (result.items || []).filter(isExpiringSoon).length
    })
    .catch(() => {
      pendingKeysCount.value = null
    })
}

function setDashboardScale(scale: HeatmapScale): void {
  dashboardScale.value = scale
  const range = defaultRangeForScale(scale)
  dashboardDraftStart.value = range.start
  dashboardDraftEnd.value = range.end
  dashboardStart.value = range.start
  dashboardEnd.value = range.end
  void loadDashboardTrend()
}

async function loadDashboardTrend(): Promise<void> {
  if (!dashboardStart.value || !dashboardEnd.value) return
  dashboardGeneration += 1
  const generation = dashboardGeneration
  dashboardController?.abort()
  const controller = new AbortController()
  dashboardController = controller
  dashboardLoading.value = true
  dashboardError.value = ''
  try {
    const result = await fetchUsageTrend({ start_date: dashboardStart.value, end_date: dashboardEnd.value, granularity: dashboardScale.value === 'hour' ? 'hour' : 'day', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', signal: controller.signal })
    if (generation === dashboardGeneration) dashboardPoints.value = result.trend || []
  } catch (err) {
    if (generation === dashboardGeneration && !(err instanceof Error && err.name === 'AbortError')) dashboardError.value = err instanceof Error ? err.message : t('common.error')
  } finally {
    if (generation === dashboardGeneration) dashboardLoading.value = false
  }
}

function applyDashboardRange(): void {
  if (!dashboardDraftStart.value || !dashboardDraftEnd.value || dashboardDraftStart.value > dashboardDraftEnd.value) return
  dashboardStart.value = dashboardDraftStart.value
  dashboardEnd.value = dashboardDraftEnd.value
  void loadDashboardTrend()
}

async function loadStats(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    stats.value = await fetchDashboardStats()
  } catch (err) {
    error.value =
      err instanceof ApiError || err instanceof Error
        ? err.message
        : t('common.error')
  } finally {
    loading.value = false
  }
}

async function loadSubscription(): Promise<void> {
  if (subscriptionLoading.value) return
  subscriptionLoading.value = true
  try {
    subscription.value = await fetchSubscriptionSummary()
  } catch {
    // A missing summary must not break the dashboard; the card shows a dash.
    subscription.value = null
  } finally {
    subscriptionLoading.value = false
  }
}

watch(
  () => settings.subscriptionEnabled,
  (enabled) => {
    if (enabled && subscription.value === null) void loadSubscription()
  },
  { immediate: true },
)

/** Refresh every dashboard data source; failures degrade, never break the page. */
async function refreshAll(): Promise<void> {
  await loadStats()
  await loadDashboardTrend()
  void loadPending()
}

onMounted(() => {
  const range = defaultRangeForScale('month')
  dashboardDraftStart.value = range.start
  dashboardDraftEnd.value = range.end
  dashboardStart.value = range.start
  dashboardEnd.value = range.end
  void loadStats().then(() => loadDashboardTrend())
  void loadPending()
})
</script>

<template>
  <div class="workspace-page">
    <header class="page__head workspace-page__head">
      <div class="workspace-page__head-text">
        <h1>{{ t('pages.dashboard') }}</h1>
        <p class="workspace-page__subtitle">
          {{ t('dashboard.subtitle') }}
        </p>
      </div>
      <div class="workspace-page__actions">
        <span v-if="displayName" class="page__welcome-text">
          {{ t('dashboard.welcome', { username: displayName }) }}
        </span>
        <Button class="page__refresh" variant="secondary" @click="refreshAll">
          {{ t('dashboard.refresh') }}
        </Button>
      </div>
    </header>

    <EmptyState v-if="loading">{{ t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" tone="danger">{{ error }}</EmptyState>

    <div v-else-if="stats" class="layout">
      <div class="main-col">
        <PanelCard
          title-id="dash-today-title"
          :title="t('dashboard.todayTitle')"
          :description="t('dashboard.todayCaption')"
        >
          <dl class="metric-strip">
            <div v-for="item in todayMetrics" :key="item.label" class="metric">
              <dt class="metric__caption">{{ item.label }}</dt>
              <dd class="metric__value">{{ item.value }}</dd>
            </div>
          </dl>
          <EmptyState v-if="!stats.today_requests && !stats.today_tokens && !stats.today_cost && !stats.today_actual_cost">
            {{ t('dashboard.emptyState') }}
          </EmptyState>
        </PanelCard>

        <PanelCard
          class="dashboard-trend"
          title-id="dashboard-trend-title"
          :title="t('usage.heatmapTitle')"
          :description="t('usage.heatmapCaption')"
        >
          <FilterToolbar class="dashboard-filters">
            <label><span>{{ t('usage.startDate') }}</span><Input v-model="dashboardDraftStart" type="date" /></label>
            <label><span>{{ t('usage.endDate') }}</span><Input v-model="dashboardDraftEnd" type="date" /></label>
            <Button variant="secondary" @click="applyDashboardRange">{{ t('common.apply') }}</Button>
            <div class="segmented" role="group" :aria-label="t('usage.viewLabel')">
              <button v-for="item in dashboardViewModes" :key="item.id" type="button" class="segmented__btn" :aria-pressed="dashboardViewMode === item.id" @click="onDashboardViewMode(item.id)">{{ t(item.labelKey) }}</button>
            </div>
            <div class="segmented" role="group" :aria-label="t('usage.scaleLabel')">
              <button v-for="item in ['month', 'year', 'multi-year'] as const" :key="item" type="button" class="segmented__btn" :aria-pressed="dashboardScale === item" @click="setDashboardScale(item)">{{ t(`usage.scale${item === 'multi-year' ? 'MultiYear' : item[0].toUpperCase() + item.slice(1)}`) }}</button>
            </div>
          </FilterToolbar>
          <p class="dashboard-period caption" role="status">{{ dashboardStart }} — {{ dashboardEnd }} · {{ Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }}</p>
          <EmptyState v-if="dashboardLoading">{{ t('common.loading') }}</EmptyState>
          <EmptyState v-else-if="dashboardError" tone="danger">{{ dashboardError }}</EmptyState>
          <div v-else class="dashboard-chart" tabindex="0" aria-labelledby="dashboard-trend-title" role="region">
            <UsageTrendChart compact :scale="dashboardScale" :series="dashboardTrendSeries" :metric="dashboardMetric" :day-cells="dashboardCells" :week-count="dashboardWeeks" :month-labels="dashboardLabels" :weekday-labels="[t('usage.weekdays.sun'), t('usage.weekdays.mon'), t('usage.weekdays.tue'), t('usage.weekdays.wed'), t('usage.weekdays.thu'), t('usage.weekdays.fri'), t('usage.weekdays.sat')]" :max-value="dashboardMax" :view-mode="dashboardViewMode" :translate="t" />
          </div>
        </PanelCard>

        <PanelCard
          class="totals"
          title-id="dash-totals-title"
          :title="t('dashboard.totalsTitle')"
          :description="t('dashboard.totalsCaption')"
        >
          <div class="totals__grid">
            <article v-for="item in totals" :key="item.label" class="total-card">
              <p class="total-card__value">{{ item.value }}</p>
              <p class="total-card__caption">{{ item.label }}</p>
            </article>
          </div>
        </PanelCard>
      </div>

      <aside class="rail" :aria-label="t('dashboard.railLabel')">
        <PanelCard as="article" class="rail-card" :title="t('dashboard.balanceTitle')">
          <p class="rail-card__value rail-card__value--big">{{ balanceText }}</p>
          <p class="rail-card__caption">{{ t('dashboard.balanceCaption') }}</p>
          <div class="rail-card__links">
            <RouterLink class="rail-card__link" :to="{ name: 'profile' }">
              {{ t('dashboard.balanceDetail') }}
            </RouterLink>
            <RouterLink
              v-if="settings.paymentEnabled"
              class="rail-card__link"
              :to="{ name: 'purchase' }"
            >
              {{ t('dashboard.balanceRecharge') }}
            </RouterLink>
          </div>
        </PanelCard>

        <PanelCard v-if="settings.subscriptionEnabled" as="article" class="rail-card" :title="t('dashboard.planTitle')">
          <p class="rail-card__value">
            {{
              subscriptionLoading
                ? t('common.loading')
                : activeSubscriptions === null
                  ? '—'
                  : activeSubscriptions
            }}
          </p>
          <p class="rail-card__caption">{{ t('dashboard.planCaption') }}</p>
          <div class="rail-card__links">
            <RouterLink class="rail-card__link" :to="{ name: 'subscriptions' }">
              {{ t('dashboard.linkSubscriptions') }}
            </RouterLink>
          </div>
        </PanelCard>

        <PanelCard
          as="article"
          class="rail-card"
          title-id="dash-pending-title"
          :title="t('dashboard.pendingTitle')"
          :description="t('dashboard.pendingCaption')"
        >
          <ul class="pending-list">
            <li class="pending-list__row">
              <span class="pending-list__label">
                {{ t('dashboard.pendingOrders') }}
              </span>
              <RouterLink class="pending-list__value" :to="{ name: 'orders' }">
                {{ pendingOrdersCount === null ? '—' : pendingOrdersCount }}
              </RouterLink>
            </li>
            <li class="pending-list__row">
              <span class="pending-list__label">
                {{ t('dashboard.pendingKeys') }}
              </span>
              <RouterLink class="pending-list__value" :to="{ name: 'keys' }">
                {{ pendingKeysCount === null ? '—' : pendingKeysCount }}
              </RouterLink>
            </li>
          </ul>
          <p
            v-if="pendingOrdersCount === 0 && pendingKeysCount === 0"
            class="pending-list__empty"
            role="status"
          >
            {{ t('dashboard.pendingEmpty') }}
          </p>
        </PanelCard>

        <PanelCard as="article" class="rail-card" :title="t('dashboard.helpTitle')">
          <div class="rail-card__links">
            <RouterLink class="rail-card__link" :to="{ name: 'profile' }">
              {{ t('dashboard.helpProfile') }}
            </RouterLink>
            <RouterLink class="rail-card__link" :to="{ name: 'dashboard' }">
              {{ t('dashboard.helpOverview') }}
            </RouterLink>
          </div>
        </PanelCard>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.page__head h1 {
  font-size: var(--cshell-type-page-lg);
  line-height: var(--cshell-leading-page-lg);
}

.page__welcome-text {
  color: var(--cshell-text-muted);
  overflow-wrap: anywhere;
}

.layout {
  display: grid;
  gap: var(--cshell-page-gap);
  align-items: start;
  min-width: 0;
}

.main-col {
  display: grid;
  gap: var(--cshell-page-gap);
  min-width: 0;
}

.dashboard-filters label {
  display: grid;
  gap: var(--cshell-space-1);
  font-size: var(--cshell-type-caption);
  color: var(--cshell-text-muted);
}

.segmented {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 1px;
  border: 1px solid var(--cshell-control-border);
  background-color: var(--cshell-control-border);
}

.segmented__btn {
  flex: 1 1 auto;
  min-width: 0;
  min-height: var(--cshell-control-height);
  padding: 0.35rem 0.65rem;
  border: 0;
  background-color: var(--cshell-surface);
  color: var(--cshell-text-secondary);
  font-size: var(--cshell-type-small);
  line-height: 1.3;
  cursor: pointer;
  overflow-wrap: anywhere;
}

.segmented__btn:hover {
  background-color: var(--cshell-surface-muted);
}

.segmented__btn[aria-pressed='true'] {
  background-color: var(--cshell-text);
  color: var(--cshell-surface);
}

.segmented__btn:focus-visible {
  position: relative;
  z-index: 1;
}

.dashboard-period {
  margin: 0;
  font-family: var(--cshell-font-mono);
  overflow-wrap: anywhere;
}

.dashboard-chart {
  min-width: 0;
  overflow-x: auto;
  padding: var(--cshell-space-1);
}

.metric-strip {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 1rem;
  margin: 0;
  padding-block-start: var(--cshell-space-4);
  border-block-start: 1px solid var(--cshell-border);
}

.metric {
  display: grid;
  gap: 0.2rem;
  min-width: 0;
}

.metric__value {
  margin: 0;
  font-family: var(--cshell-font-mono);
  font-size: 1.35rem;
  font-weight: var(--cshell-weight-medium);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.metric__caption {
  font-size: var(--cshell-type-caption);
  color: var(--cshell-text-muted);
}

.totals__grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  column-gap: var(--cshell-space-4);
}

.total-card {
  padding-block: var(--cshell-space-3);
  border-block-start: 1px solid var(--cshell-border);
  min-width: 0;
}

.total-card__value {
  margin: 0;
  font-family: var(--cshell-font-mono);
  font-size: 1.25rem;
  font-weight: var(--cshell-weight-medium);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.total-card__caption {
  margin: var(--cshell-space-1) 0 0;
  font-size: var(--cshell-type-caption);
  color: var(--cshell-text-muted);
}

.rail {
  display: grid;
  gap: var(--cshell-space-4);
  min-width: 0;
}

.rail-card {
  --cshell-panel-gap: var(--cshell-space-2);
}

.rail-card__value {
  margin: 0;
  font-family: var(--cshell-font-mono);
  font-size: 1.5rem;
  font-weight: var(--cshell-weight-medium);
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.rail-card__value--big {
  font-size: 1.75rem;
}

.rail-card__caption {
  margin: 0;
  font-size: var(--cshell-type-caption);
  color: var(--cshell-text-muted);
  line-height: 1.5;
}

.rail-card__links {
  display: grid;
  gap: 0.25rem;
}

.pending-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  column-gap: var(--cshell-space-3);
}

.pending-list__row {
  display: grid;
  grid-column: 1 / -1;
  grid-template-columns: subgrid;
  align-items: baseline;
  padding: 0.55rem 0;
  border-bottom: 1px solid var(--cshell-border);
  min-width: 0;
}

.pending-list__row:last-child {
  border-bottom: 0;
}

.pending-list__label {
  font-size: 0.86rem;
  color: var(--cshell-text);
  min-width: 0;
  overflow-wrap: anywhere;
}

.pending-list__value {
  justify-self: end;
  font-family: var(--cshell-font-mono);
  font-size: 1.05rem;
  font-weight: var(--cshell-weight-medium);
  font-variant-numeric: tabular-nums;
  color: var(--cshell-seal);
  text-decoration: none;
  overflow-wrap: anywhere;
}

.pending-list__value:hover {
  text-decoration: underline;
}

.pending-list__empty {
  margin: 0.35rem 0 0;
  font-size: 0.86rem;
  color: var(--cshell-text-muted);
}

.rail-card__link {
  display: inline-flex;
  align-items: center;
  min-height: var(--cshell-control-height);
  font-size: var(--cshell-type-small);
  color: var(--cshell-seal);
  text-decoration: none;
}

.rail-card__link:hover {
  text-decoration: underline;
}

@media (max-width: 640px) {
  .metric-strip {
    grid-template-columns: repeat(2, minmax(0, 1fr));
    row-gap: 1.25rem;
  }
}

@media (min-width: 1200px) {
  .layout {
    grid-template-columns: minmax(0, 1fr) 17rem;
  }

  .rail {
    position: sticky;
    top: 5rem;
  }
}

@media (max-width: 1023px) {
  .pending-list__value {
    display: inline-flex;
    align-items: center;
    min-height: var(--cshell-control-height);
  }
}
</style>
