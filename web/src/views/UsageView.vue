<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { fetchUsageLogs, fetchUsageTrend } from '@/api/usage'
import type { TrendResponse, UsageLog } from '@/api/types'
import { apiErrorMessage } from '@/lib/apiError'
import { formatNumber as formatLocaleNumber } from '@/lib/format'
import DataTable from '@/components/DataTable.vue'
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
import {
  buildHeatmapDays,
  buildHeatmapHours,
  buildHeatmapMonths,
  buildYearMonthLabels,
  defaultRangeForScale,
  type HeatmapMetric,
  type HeatmapScale,
  weekCountForDays,
} from '@/utils/heatmap'
import {
  maxSpanDays,
  validateRange,
  type UsageRangeError,
} from '@/lib/usageRange'

const { t, locale } = useI18n()

const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
const scale = ref<HeatmapScale>('month')
const metric = ref<HeatmapMetric>('requests')
/** View choice persists per view under its own localStorage key. */
const USAGE_VIEW_STORAGE_KEY = 'cshell_usage_view'
const viewMode = ref<TrendViewMode>(
  loadTrendViewMode(USAGE_VIEW_STORAGE_KEY),
)

function onViewMode(next: TrendViewMode): void {
  viewMode.value = next
  saveTrendViewMode(USAGE_VIEW_STORAGE_KEY, next)
}

/** Draft filters: edited by the date inputs only. */
const draftStart = ref('')
const draftEnd = ref('')

/** Applied filters: the only dates used for heatmap + API requests. */
const appliedStart = ref('')
const appliedEnd = ref('')

const rangeError = ref<UsageRangeError | ''>('')
const trend = ref<TrendResponse | null>(null)
const loading = ref(false)
const error = ref('')

const logs = ref<UsageLog[]>([])
const logsPage = ref(1)
const logsPages = ref(1)
const logsLoading = ref(false)
const logsError = ref('')

/**
 * Full refresh generation: trend requests remain valid while logs paginate,
 * but a new range refresh supersedes both request streams.
 */
let loadGen = 0
/** Log pagination has separate validity so it cannot stale a pending trend. */
let logsGen = 0
let trendController: AbortController | null = null
let logsController: AbortController | null = null

const viewModes: { id: 'heatmap' | 'line'; labelKey: string }[] = [
  { id: 'heatmap', labelKey: 'usage.viewHeatmap' },
  { id: 'line', labelKey: 'usage.viewLine' },
]

const scales: { id: HeatmapScale; labelKey: string }[] = [
  { id: 'hour', labelKey: 'usage.scaleHour' },
  { id: 'month', labelKey: 'usage.scaleMonth' },
  { id: 'year', labelKey: 'usage.scaleYear' },
  { id: 'multi-year', labelKey: 'usage.scaleMultiYear' },
]

const metrics: { id: HeatmapMetric; labelKey: string }[] = [
  { id: 'requests', labelKey: 'usage.metricRequests' },
  { id: 'tokens', labelKey: 'usage.metricTokens' },
  { id: 'input', labelKey: 'usage.metricInput' },
  { id: 'output', labelKey: 'usage.metricOutput' },
  { id: 'cost', labelKey: 'usage.metricCost' },
  { id: 'actual_cost', labelKey: 'usage.metricActualCost' },
]
const metricLabel = computed(() => t(metrics.find((item) => item.id === metric.value)?.labelKey ?? 'usage.metricRequests'))

const weekdayLabels = computed(() => [
  t('usage.weekdays.sun'),
  t('usage.weekdays.mon'),
  t('usage.weekdays.tue'),
  t('usage.weekdays.wed'),
  t('usage.weekdays.thu'),
  t('usage.weekdays.fri'),
  t('usage.weekdays.sat'),
])

const points = computed(() => trend.value?.trend || [])
const models = computed(() => trend.value?.models || [])

const appliedRangeText = computed(() =>
  t('usage.appliedRange', {
    start: appliedStart.value || '—',
    end: appliedEnd.value || '—',
  }),
)

const rangeLimitText = computed(() =>
  t('usage.rangeLimit', { days: maxSpanDays(scale.value) }),
)

const rangeErrorText = computed(() =>
  rangeError.value
    ? t(rangeError.value, { days: maxSpanDays(scale.value) })
    : '',
)

function formatNumber(value: number | undefined): string {
  if (value == null || Number.isNaN(value)) return '—'
  return formatLocaleNumber(value, locale.value, 4)
}

function isAbortError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: string }).name === 'AbortError'
  )
}

function abortTrend(): void {
  trendController?.abort()
  trendController = null
}

function abortLogs(): void {
  logsController?.abort()
  logsController = null
}

/**
 * Begin a load cycle: bump the generation, cancel in-flight requests from
 * older cycles, and hand the new generation to the requests of this cycle.
 */
function startCycle(): number {
  loadGen += 1
  logsGen += 1
  abortTrend()
  abortLogs()
  return loadGen
}

function resetToScaleDefault(next: HeatmapScale): void {
  const range = defaultRangeForScale(next)
  draftStart.value = range.start
  draftEnd.value = range.end
  appliedStart.value = range.start
  appliedEnd.value = range.end
  rangeError.value = ''
}

async function loadTrend(gen: number): Promise<void> {
  if (!appliedStart.value || !appliedEnd.value) return
  const controller = new AbortController()
  trendController = controller
  loading.value = true
  error.value = ''
  try {
    const granularity = scale.value === 'hour' ? 'hour' : 'day'
    const data = await fetchUsageTrend({
      start_date: appliedStart.value,
      end_date: appliedEnd.value,
      granularity,
      timezone,
      signal: controller.signal,
    })
    if (gen !== loadGen) return
    trend.value = data
  } catch (err) {
    if (isAbortError(err) || gen !== loadGen) return
    trend.value = null
    error.value = apiErrorMessage(t, err)
  } finally {
    if (gen === loadGen) {
      loading.value = false
      if (trendController === controller) trendController = null
    }
  }
}

async function loadLogs(gen: number, nextPage = logsPage.value): Promise<void> {
  if (!appliedStart.value || !appliedEnd.value) return
  const requestGen = ++logsGen
  abortLogs()
  const controller = new AbortController()
  logsController = controller
  logsLoading.value = true
  logsError.value = ''
  try {
    const data = await fetchUsageLogs({
      page: nextPage,
      page_size: 20,
      start_date: appliedStart.value,
      end_date: appliedEnd.value,
      timezone,
      signal: controller.signal,
    })
    if (gen !== loadGen || requestGen !== logsGen) return
    logs.value = data.items || []
    logsPage.value = data.page || nextPage
    logsPages.value = Math.max(1, data.pages || 1)
  } catch (err) {
    if (isAbortError(err) || gen !== loadGen || requestGen !== logsGen) return
    logs.value = []
    logsError.value = apiErrorMessage(t, err)
  } finally {
    if (gen === loadGen && requestGen === logsGen) {
      logsLoading.value = false
      if (logsController === controller) logsController = null
    }
  }
}

async function refreshAll(): Promise<void> {
  const gen = startCycle()
  await Promise.all([loadTrend(gen), loadLogs(gen, 1)])
}

/** Logs pagination owns only its request; full refresh still supersedes it. */
async function goToLogsPage(nextPage: number): Promise<void> {
  await loadLogs(loadGen, nextPage)
}

/** Validate the draft range, then copy it into the applied filters and load. */
async function applyRange(): Promise<void> {
  const result = validateRange(draftStart.value, draftEnd.value, scale.value)
  if (!result.ok) {
    rangeError.value = result.error
    return
  }
  rangeError.value = ''
  appliedStart.value = result.start
  appliedEnd.value = result.end
  draftStart.value = result.start
  draftEnd.value = result.end
  await refreshAll()
}

function onScale(next: HeatmapScale): void {
  scale.value = next
  resetToScaleDefault(next)
  void refreshAll()
}

const hourCells = computed(() =>
  buildHeatmapHours(
    points.value,
    appliedStart.value || appliedEnd.value,
    metric.value,
  ),
)

const dayCells = computed(() =>
  buildHeatmapDays(
    points.value,
    appliedStart.value,
    appliedEnd.value,
    metric.value,
  ),
)

const monthCells = computed(() =>
  buildHeatmapMonths(
    points.value,
    appliedStart.value,
    appliedEnd.value,
    metric.value,
  ),
)

const weekCount = computed(() => weekCountForDays(dayCells.value))

const monthLabels = computed(() =>
  buildYearMonthLabels(dayCells.value, locale.value === 'ru' ? 'ru-RU' : locale.value === 'zh' ? 'zh' : 'en'),
)

const maxValue = computed(() => {
  const values =
    scale.value === 'hour'
      ? hourCells.value.map((c) => c.value)
      : scale.value === 'multi-year'
        ? monthCells.value.map((c) => c.value)
        : dayCells.value.filter((c) => c.inRange).map((c) => c.value)
  return Math.max(0, ...values, 0)
})

/**
 * Line-chart series derived from the same loaded points as the heatmap —
 * metric switching is pure re-derivation, no new API calls.
 */
const trendSeries = computed(() =>
  buildTrendSeries(points.value, metric.value),
)


onMounted(() => {
  resetToScaleDefault(scale.value)
  void refreshAll()
})

onBeforeUnmount(() => {
  loadGen += 1
  logsGen += 1
  abortTrend()
  abortLogs()
})
</script>

<template>
  <div class="workspace-page">
    <header class="workspace-page__head">
      <div class="workspace-page__head-text">
        <h1>{{ t('pages.usage') }}</h1>
        <p class="workspace-page__subtitle">{{ t('usage.subtitle') }}</p>
      </div>
      <div class="workspace-page__actions">
        <Button variant="secondary" @click="applyRange">
          {{ t('common.apply') }}
        </Button>
      </div>
    </header>

    <FilterToolbar>
      <label class="field">
        <span class="caption">{{ t('usage.startDate') }}</span>
        <Input v-model="draftStart" type="date" />
      </label>
      <label class="field">
        <span class="caption">{{ t('usage.endDate') }}</span>
        <Input v-model="draftEnd" type="date" />
      </label>
      <p class="usage-timezone caption">
        {{ t('usage.timezone') }}: {{ timezone }}
      </p>
    </FilterToolbar>

    <div class="applied caption">
      <p role="status">
        {{ appliedRangeText }}
      </p>
      <p>
        {{ rangeLimitText }}
      </p>
      <EmptyState v-if="rangeErrorText" class="range-error" tone="danger">
        {{ rangeErrorText }}
      </EmptyState>
    </div>

    <PanelCard
      title-id="usage-calendar-title"
      :title="t('usage.heatmapTitle')"
      :description="t('usage.heatmapCaption')"
    >
      <template #actions>
        <FilterToolbar>
          <div class="segmented" role="group" :aria-label="t('usage.viewLabel')">
            <Button
              v-for="item in viewModes"
              :key="item.id"
              class="segmented__btn"
              :variant="viewMode === item.id ? 'primary' : 'secondary'"
              :aria-pressed="viewMode === item.id"
              @click="onViewMode(item.id)"
            >
              {{ t(item.labelKey) }}
            </Button>
          </div>
          <div class="segmented" role="group" :aria-label="t('usage.scaleLabel')">
            <Button
              v-for="item in scales"
              :key="item.id"
              class="segmented__btn"
              :variant="scale === item.id ? 'primary' : 'secondary'"
              :aria-pressed="scale === item.id"
              @click="onScale(item.id)"
            >
              {{ t(item.labelKey) }}
            </Button>
          </div>
          <div class="segmented" role="group" :aria-label="t('usage.metricLabel')">
            <Button
              v-for="item in metrics"
              :key="item.id"
              class="segmented__btn"
              :variant="metric === item.id ? 'primary' : 'secondary'"
              :aria-pressed="metric === item.id"
              @click="metric = item.id"
            >
              {{ t(item.labelKey) }}
            </Button>
          </div>
        </FilterToolbar>
      </template>

      <EmptyState v-if="loading">{{ t('common.loading') }}</EmptyState>
      <EmptyState v-else-if="error" tone="danger">{{ error }}</EmptyState>
      <EmptyState v-else-if="!points.length">{{ t('usage.empty') }}</EmptyState>

      <div v-else class="usage-chart" role="region" :aria-label="t('usage.heatmapTitle')" tabindex="0">
        <UsageTrendChart
          :scale="scale"
          :series="trendSeries"
          :metric="metric"
          :metric-label="metricLabel"
          :locale="locale"
          :hour-cells="hourCells"
          :day-cells="dayCells"
          :month-cells="monthCells"
          :week-count="weekCount"
          :month-labels="monthLabels"
          :weekday-labels="weekdayLabels"
          :max-value="maxValue"
          :view-mode="viewMode"
          :translate="t"
        />
      </div>
    </PanelCard>

    <PanelCard
      title-id="usage-models-title"
      :title="t('usage.modelsTitle')"
      :description="t('usage.modelsCaption')"
    >
      <EmptyState v-if="!models.length">{{ t('usage.modelsEmpty') }}</EmptyState>
      <DataTable v-else :label="t('usage.modelsTitle')">
        <template #head>
          <tr>
            <th scope="col">{{ t('usage.modelsModel') }}</th>
            <th scope="col" class="table-end">{{ t('usage.modelsRequests') }}</th>
            <th scope="col" class="table-end">{{ t('usage.modelsTokens') }}</th>
            <th scope="col" class="table-end">{{ t('usage.modelsCost') }}</th>
          </tr>
        </template>
        <tr v-for="row in models" :key="row.model">
          <td>{{ row.model }}</td>
          <td class="table-end numeric">{{ formatNumber(row.requests) }}</td>
          <td class="table-end numeric">{{ formatNumber(row.total_tokens) }}</td>
          <td class="table-end numeric">{{ formatNumber(row.cost ?? row.actual_cost) }}</td>
        </tr>
      </DataTable>
    </PanelCard>

    <PanelCard
      title-id="usage-logs-title"
      :title="t('usage.logsTitle')"
      :description="t('usage.logsCaption')"
    >
      <EmptyState v-if="logsLoading">{{ t('common.loading') }}</EmptyState>
      <EmptyState v-else-if="logsError" tone="danger">{{ logsError }}</EmptyState>
      <EmptyState v-else-if="!logs.length">{{ t('usage.logsEmpty') }}</EmptyState>

      <template v-else>
        <DataTable :label="t('usage.logsTitle')">
          <template #head>
            <tr>
              <th scope="col">{{ t('usage.logsModel') }}</th>
              <th scope="col" class="table-end">{{ t('usage.logsDuration') }}</th>
              <th scope="col" class="table-end">{{ t('usage.logsCost') }}</th>
              <th scope="col" class="table-end">{{ t('usage.logsActualCost') }}</th>
              <th scope="col" class="table-end">{{ t('usage.logsCreated') }}</th>
            </tr>
          </template>
          <tr v-for="row in logs" :key="row.id">
            <td>{{ row.model || '—' }}</td>
            <td class="table-end numeric">{{ formatNumber(row.duration_ms) }}</td>
            <td class="table-end numeric">{{ formatNumber(row.total_cost) }}</td>
            <td class="table-end numeric">{{ formatNumber(row.actual_cost) }}</td>
            <td class="table-end numeric">{{ row.created_at || '—' }}</td>
          </tr>
        </DataTable>

        <div class="workspace-page__actions pager">
          <Button
            variant="secondary"
            :disabled="logsPage <= 1 || logsLoading"
            @click="goToLogsPage(logsPage - 1)"
          >
            {{ t('common.prev') }}
          </Button>
          <span class="caption">
            {{ t('usage.logsPage', { page: logsPage, pages: logsPages }) }}
          </span>
          <Button
            variant="secondary"
            :disabled="logsPage >= logsPages || logsLoading"
            @click="goToLogsPage(logsPage + 1)"
          >
            {{ t('common.next') }}
          </Button>
        </div>
      </template>
    </PanelCard>
  </div>
</template>

<style scoped>
.field {
  display: grid;
  flex: 0 1 10.5rem;
  gap: var(--cshell-space-1);
}

.usage-timezone {
  margin: 0 0 var(--cshell-space-2);
  overflow-wrap: anywhere;
}

.applied {
  display: grid;
  gap: var(--cshell-space-1);
  overflow-wrap: anywhere;
}

.applied p {
  margin: 0;
}

.applied .range-error {
  padding: 0;
  text-align: start;
}

.segmented {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 1px;
}

.segmented .segmented__btn {
  flex: 1 1 auto;
  min-width: 0;
  padding-inline: var(--cshell-space-3);
  overflow-wrap: anywhere;
}

.usage-chart {
  min-width: 0;
  overflow-x: auto;
  padding: var(--cshell-space-1);
}

.table-end {
  text-align: end;
  white-space: nowrap;
}

.table-end.numeric {
  font-family: var(--cshell-font-mono);
}
</style>
