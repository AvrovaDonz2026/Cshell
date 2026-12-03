<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiErrorMessage } from '@/lib/apiError'
import { knownLabel, SUBSCRIPTION_STATUS_KEYS } from '@/lib/display'
import { formatDateTime, formatNumber } from '@/lib/format'
import {
  fetchSubscriptionSummary,
  fetchSubscriptions,
} from '@/api/billing'
import type { SubscriptionItem, SubscriptionSummary } from '@/api/types'
import EmptyState from '@/components/EmptyState.vue'
import PanelCard from '@/components/PanelCard.vue'
import StatusBadge from '@/components/StatusBadge.vue'

const { t, locale } = useI18n()

const summary = ref<SubscriptionSummary | null>(null)
const items = ref<SubscriptionItem[]>([])
const loading = ref(true)
const error = ref('')

onMounted(async () => {
  loading.value = true
  error.value = ''
  try {
    const [sum, list] = await Promise.all([
      fetchSubscriptionSummary(),
      fetchSubscriptions().catch(() => [] as SubscriptionItem[]),
    ])
    summary.value = sum
    const fromSummary = sum.subscriptions || []
    items.value = fromSummary.length ? fromSummary : list || []
  } catch (err) {
    error.value = apiErrorMessage(t, err)
  } finally {
    loading.value = false
  }
})

const activeCount = computed(() => summary.value?.active_count ?? 0)
</script>

<template>
  <div class="workspace-page">
    <header class="workspace-page__head">
      <div class="workspace-page__head-text">
        <h1>{{ t('pages.subscriptions') }}</h1>
        <p class="workspace-page__subtitle">{{ t('subscriptions.subtitle') }}</p>
      </div>
    </header>

    <EmptyState v-if="loading">{{ t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" tone="danger">{{ error }}</EmptyState>

    <div v-else class="layout">
      <PanelCard
        title-id="subs-list-title"
        :title="t('subscriptions.listTitle')"
        :description="t('subscriptions.listCaption')"
      >
        <EmptyState v-if="!items.length">{{ t('subscriptions.empty') }}</EmptyState>

        <ul v-else class="list">
          <li v-for="(item, index) in items" :key="item.id ?? index" class="item">
            <h3 class="item__name">
              {{ item.plan_name || item.name || `#${item.id ?? index + 1}` }}
            </h3>
            <p class="item__meta caption">
              {{ t('subscriptions.status') }}: <StatusBadge>{{ knownLabel(t, item.status, SUBSCRIPTION_STATUS_KEYS) }}</StatusBadge>
            </p>
            <p class="item__meta caption">
              {{ t('subscriptions.expires') }}: {{ formatDateTime(item.expires_at, locale) }}
            </p>
          </li>
        </ul>
      </PanelCard>

      <aside class="rail" aria-labelledby="subs-meta-title">
        <PanelCard as="div" title-id="subs-meta-title" :title="t('subscriptions.metaTitle')">
          <dl class="facts">
            <div class="fact">
              <dt class="rubric">{{ t('subscriptions.activeCount') }}</dt>
              <dd class="fact__value numeric">{{ formatNumber(activeCount, locale, 0) }}</dd>
            </div>
            <div class="fact">
              <dt class="rubric">{{ t('subscriptions.totalCount') }}</dt>
              <dd class="fact__value numeric">{{ formatNumber(items.length, locale, 0) }}</dd>
            </div>
          </dl>
        </PanelCard>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.layout {
  display: grid;
  gap: var(--cshell-space-4);
  min-width: 0;
}

.list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.item {
  display: grid;
  gap: var(--cshell-space-1);
  min-width: 0;
  padding-block: var(--cshell-space-3);
  border-block-start: 1px solid var(--cshell-border);
  overflow-wrap: anywhere;
}

.item__name {
  margin: 0;
  font-size: var(--cshell-type-body);
}

.item__meta {
  margin: 0;
}

.facts {
  display: grid;
  gap: var(--cshell-space-3);
  margin: 0;
}

.fact {
  display: grid;
  gap: var(--cshell-space-1);
}

.fact__value {
  margin: 0;
  font-family: var(--cshell-font-mono);
  font-size: 1.25rem;
  font-weight: var(--cshell-weight-medium);
}

@media (min-width: 1024px) {
  .layout { grid-template-columns: minmax(0, 1fr) 17rem; align-items: start; }
  .rail { position: sticky; top: 5rem; }
}
</style>
