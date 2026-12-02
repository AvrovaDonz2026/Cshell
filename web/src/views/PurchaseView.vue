<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import EmptyState from '@/components/EmptyState.vue'
import PanelCard from '@/components/PanelCard.vue'
import StatusBadge from '@/components/StatusBadge.vue'
import Button from '@/components/primitives/Button.vue'
import Input from '@/components/primitives/Input.vue'
import Select from '@/components/primitives/Select.vue'
import { usePurchaseCatalog } from '@/composables/usePurchaseCatalog'
import { usePurchaseOrder } from '@/composables/usePurchaseOrder'
import { formatDateTime, formatMoney, formatValidity } from '@/lib/format'

const { t, locale } = useI18n()
const catalog = usePurchaseCatalog()
const {
  tab,
  loading,
  selectedPlan,
  rechargeAmount,
  paymentType,
  visiblePlans,
  methodOptions,
  unavailableMethods,
  selectedMethod,
  globalMin,
  globalMax,
  metadataReady,
  requiredBanners,
  optionalBanners,
  showSubscribeTab,
  showRechargeTab,
  balanceDisabled,
  rechargeDisabled,
  balanceText,
  rangeText,
  selectedMethodLabel,
  methodSummary,
} = catalog
const {
  confirming,
  confirmError,
  pendingOrder,
  pendingError,
  pendingLoading,
  validationMessage,
  previewAmount,
  canConfirm,
  pendingStatus,
  pendingTerminal,
  pendingCountdown,
  canStartNewOrder,
  pendingAmountText,
  pendingMethodLabel,
  pendingQuery,
  confirmPayment,
  continuePending,
  cancelPending,
  startNewOrder,
  openPendingPayment,
  clearSelection,
  selectTab,
  selectPlan,
} = usePurchaseOrder(catalog)
</script>

<template>
  <div class="workspace-page">
    <header class="workspace-page__head">
      <div class="workspace-page__head-text">
        <h1>{{ t('pages.purchase') }}</h1>
        <p class="workspace-page__subtitle">{{ t('purchase.subtitle') }}</p>
      </div>
    </header>

    <EmptyState v-if="loading">{{ t('common.loading') }}</EmptyState>

    <template v-else>
      <PanelCard as="div">
        <div
          v-for="(message, idx) in requiredBanners"
          :key="`req-${idx}`"
          class="banner banner--error"
          role="alert"
        >
          {{ message }}
        </div>
        <div
          v-for="(message, idx) in optionalBanners"
          :key="`opt-${idx}`"
          class="banner banner--warn"
          role="status"
        >
          {{ message }}
        </div>

        <dl class="summary-row">
          <div class="summary-cell">
            <dt class="summary-cell__label">{{ t('purchase.balance') }}</dt>
            <dd class="summary-cell__value">{{ balanceText }}</dd>
            <dd class="summary-cell__caption">{{ t('purchase.balanceCaption') }}</dd>
          </div>
          <div class="summary-cell">
            <dt class="summary-cell__label">{{ t('purchase.limitsTitle') }}</dt>
            <dd class="summary-cell__value">{{ rangeText }}</dd>
            <dd class="summary-cell__caption">{{ t('purchase.limitsCaption') }}</dd>
          </div>
          <div class="summary-cell">
            <dt class="summary-cell__label">{{ t('purchase.paymentMethod') }}</dt>
            <dd class="summary-cell__value summary-cell__value--method">{{ selectedMethodLabel }}</dd>
            <dd class="summary-cell__caption">{{ t('purchase.methodCaption') }}</dd>
          </div>
        </dl>

        <div class="purchase-tabs">
          <div class="tabbar" role="tablist" :aria-label="t('purchase.tabsLabel')">
            <button
              v-if="showSubscribeTab"
              type="button"
              role="tab"
              class="tabbar__tab"
              :aria-selected="tab === 'subscription'"
              @click="selectTab('subscription')"
            >
              {{ t('purchase.tabSubscription') }}
            </button>
            <button
              v-if="showRechargeTab"
              type="button"
              role="tab"
              class="tabbar__tab"
              :aria-selected="tab === 'recharge'"
              :disabled="rechargeDisabled"
              @click="selectTab('recharge')"
            >
              {{ t('purchase.tabBalance') }}
            </button>
          </div>
          <p v-if="balanceDisabled" class="hint" role="status">{{ t('purchase.balanceDisabled') }}</p>
        </div>
      </PanelCard>

      <PanelCard
        v-if="tab === 'subscription' && showSubscribeTab"
        title-id="purchase-plans-title"
        :title="t('purchase.plans')"
        :description="t('purchase.plansCaption')"
      >
        <EmptyState v-if="!visiblePlans.length">{{ t('purchase.empty') }}</EmptyState>
        <ul v-else class="plans">
          <li v-for="plan in visiblePlans" :key="plan.id" class="plan">
            <div class="plan__body">
              <h3 class="plan__name">{{ plan.name }}</h3>
              <p class="plan__desc">{{ plan.description }}</p>
              <dl class="plan__facts">
                <div>
                  <dt>{{ t('purchase.price') }}</dt>
                  <dd>{{ formatMoney(plan.price, plan.currency || 'USD', locale) }}</dd>
                </div>
                <div v-if="plan.validity_days">
                  <dt>{{ t('purchase.validity') }}</dt>
                  <dd>{{ formatValidity(locale, plan.validity_days, plan.validity_unit || 'day', t) }}</dd>
                </div>
              </dl>
              <ul v-if="plan.features?.length" class="features">
                <li v-for="(feature, idx) in plan.features" :key="idx">{{ feature }}</li>
              </ul>
            </div>
            <Button :disabled="!metadataReady" @click="selectPlan(plan)">
              {{ t('purchase.subscribe') }}
            </Button>
          </li>
        </ul>
      </PanelCard>

      <PanelCard
        v-else-if="tab === 'recharge' && showRechargeTab"
        title-id="purchase-recharge-title"
        :title="t('purchase.recharge')"
        :description="t('purchase.rechargeCaption')"
      >
        <label class="field">
          <span class="field__label">{{ t('purchase.amount') }}</span>
          <Input
            v-model="rechargeAmount"
            type="number"
            step="0.01"
            :disabled="rechargeDisabled || !metadataReady"
            required
          />
          <span class="hint">
            {{
              globalMin !== null && globalMax !== null
                ? t('purchase.amountRange', { min: globalMin, max: globalMax })
                : t('purchase.limitsUnavailable')
            }}
          </span>
        </label>
      </PanelCard>

      <PanelCard
        v-if="!pendingOrder && ((tab === 'subscription' && selectedPlan) || (tab === 'recharge' && showRechargeTab && !rechargeDisabled))"
        class="confirm"
        :aria-label="t('purchase.confirmTitle')"
      >
        <div class="confirm__head">
          <h2 class="confirm__title">{{ t('purchase.confirmTitle') }}</h2>
          <StatusBadge class="confirm__badge">{{ t('purchase.confirmBadge') }}</StatusBadge>
        </div>
        <p v-if="tab === 'subscription' && selectedPlan" class="confirm__plan">{{ selectedPlan.name }}</p>
        <p class="confirm__amount">{{ t('purchase.price') }}: {{ previewAmount }}</p>

        <label class="field">
          <span class="field__label">{{ t('purchase.paymentMethod') }}</span>
          <Select
            v-model="paymentType"
            :options="methodOptions"
            :placeholder="t('purchase.selectMethod')"
            :disabled="!metadataReady"
          />
          <span v-if="selectedMethod" class="hint">{{ methodSummary(selectedMethod) }}</span>
          <span v-for="method in unavailableMethods" :key="method.key" class="hint">
            {{ method.label }} — {{ t('purchase.unavailable') }}
          </span>
        </label>

        <p v-if="validationMessage" class="hint hint--error" role="status">{{ validationMessage }}</p>
        <p v-if="confirmError" class="error" role="alert">{{ confirmError }}</p>
        <div class="confirm__actions">
          <Button
            v-if="tab === 'subscription'"
            variant="secondary"
            :disabled="confirming"
            @click="clearSelection"
          >
            {{ t('common.cancel') }}
          </Button>
          <Button :disabled="!canConfirm || confirming || Boolean(pendingOrder)" @click="confirmPayment">
            {{ confirming ? t('purchase.creating') : t('purchase.confirmPayment') }}
          </Button>
        </div>
      </PanelCard>

      <PanelCard v-else-if="pendingOrder" class="pending" :aria-label="t('purchase.pendingTitle')">
        <div class="confirm__head">
          <h2 class="confirm__title">{{ t('purchase.pendingTitle') }}</h2>
          <StatusBadge class="pending__status" role="status" :tone="pendingStatus === 'pending' ? 'warning' : 'neutral'">
            {{ t(`purchase.status.${pendingStatus}`) }}
          </StatusBadge>
        </div>
        <p>{{ t('purchase.price') }}: {{ pendingAmountText }}</p>
        <p>{{ t('purchase.paymentMethod') }}: {{ pendingMethodLabel }}</p>
        <p v-if="pendingCountdown" class="hint">
          {{ t('purchase.pendingExpires') }}: {{ pendingCountdown }}
        </p>
        <p v-else-if="pendingOrder.expiresAt" class="hint">
          {{ t('purchase.pendingExpiresAt') }}: {{ formatDateTime(pendingOrder.expiresAt, locale) }}
        </p>

        <div v-if="pendingOrder.qrImageSrc" class="qr">
          <p>{{ t('purchase.scanQr') }}</p>
          <img :src="pendingOrder.qrImageSrc" alt="" class="qr__img">
          <p v-if="pendingOrder.qrRaw && pendingOrder.qrRaw !== pendingOrder.qrImageSrc" class="qr__raw">
            {{ pendingOrder.qrRaw }}
          </p>
        </div>
        <p v-else-if="pendingOrder.qrRaw" class="qr__raw">{{ pendingOrder.qrRaw }}</p>

        <p v-if="pendingError" class="error" role="alert">{{ pendingError }}</p>

        <div class="confirm__actions">
          <Button
            variant="secondary"
            :disabled="pendingLoading || pendingTerminal"
            @click="continuePending(false)"
          >
            {{ t('purchase.refreshContinue') }}
          </Button>
          <Button
            variant="secondary"
            :disabled="!pendingOrder.orderId || pendingLoading || pendingTerminal"
            @click="cancelPending"
          >
            {{ t('purchase.cancelOrder') }}
          </Button>
          <Button variant="secondary" :disabled="!canStartNewOrder" @click="startNewOrder">
            {{ t('purchase.startNewOrder') }}
          </Button>
          <Button v-if="pendingOrder.payUrl" variant="secondary" @click="openPendingPayment">
            {{ t('purchase.openPayment') }}
          </Button>
        </div>
        <p v-if="!canStartNewOrder" class="hint">{{ t('purchase.startNewHint') }}</p>
        <RouterLink class="link" :to="{ name: 'payment-result', query: pendingQuery }">
          {{ t('purchase.viewResult') }}
        </RouterLink>
      </PanelCard>
    </template>
  </div>
</template>

<style scoped>
.banner {
  padding: 0.7rem 0.9rem;
  border-radius: var(--cshell-radius-control);
  border: 1px solid var(--cshell-border);
  font-size: 0.9rem;
}

.banner--error { color: var(--cshell-danger); border-color: var(--cshell-danger); }

.banner--warn { color: var(--cshell-text-muted); }

.summary-row {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  padding-block-end: var(--cshell-space-3);
  border-block-end: 1px solid var(--cshell-border);
  margin: 0;
}

.summary-cell {
  min-width: 0;
  overflow-wrap: anywhere;
}

.summary-cell + .summary-cell {
  border-inline-start: 1px solid var(--cshell-border);
  padding-inline-start: var(--cshell-space-4);
}

.summary-cell__label {
  font-size: 0.76rem;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--cshell-text-muted);
}

.summary-cell__value {
  margin: 0.3rem 0 0;
  font-size: 1.35rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}

.summary-cell__value--method { font-size: 1rem; }

.summary-cell__caption { margin: 0.2rem 0 0; font-size: 0.8rem; color: var(--cshell-text-muted); }

.purchase-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 0.75rem; }

.purchase-tabs > p { margin: 0; }

.tabbar {
  display: inline-flex;
  flex-wrap: wrap;
  min-width: 0;
  gap: 0.2rem;
  padding: 0.2rem;
  border: 1px solid var(--cshell-border);
  background: var(--cshell-surface-muted);
}

.tabbar__tab {
  min-height: 2.3rem;
  padding: 0.3rem 0.9rem;
  border: 1px solid transparent;
  background: transparent;
  color: var(--cshell-text-muted);
  overflow-wrap: anywhere;
  font-size: 0.9rem;
  cursor: pointer;
}

.tabbar__tab[aria-selected='true'] {
  background: var(--cshell-surface);
  color: var(--cshell-text);
  font-weight: 600;
  border-color: var(--cshell-border-strong);
}

.tabbar__tab:disabled { opacity: 0.5; cursor: not-allowed; }

.field { display: grid; gap: 0.35rem; }

.field__label { font-size: 0.8rem; color: var(--cshell-text-muted); }

.hint { font-size: 0.84rem; color: var(--cshell-text-muted); }

.hint--error { color: var(--cshell-danger); }

.plans { list-style: none; margin: 0; padding: 0; }

.plan {
  display: flex;
  flex-wrap: wrap;
  gap: 0.85rem;
  justify-content: space-between;
  align-items: flex-start;
  padding-block: var(--cshell-space-3);
  border-block-start: 1px solid var(--cshell-border);
  min-width: 0;
}

.plan__body { flex: 1 1 16rem; min-width: 0; }

.plan__name { margin: 0 0 0.35rem; font-size: 1rem; overflow-wrap: anywhere; }

.plan__desc { margin: 0 0 0.5rem; color: var(--cshell-text-muted); font-size: 0.88rem; overflow-wrap: anywhere; }

.plan__facts { display: flex; flex-wrap: wrap; gap: 1rem; margin: 0; }

.plan__facts div { display: grid; gap: 0.1rem; }

.plan__facts dt {
  font-size: 0.72rem;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  color: var(--cshell-text-muted);
}

.plan__facts dd { margin: 0; font-size: 0.88rem; }

.features { margin: 0.5rem 0 0; padding-left: 1.1rem; color: var(--cshell-text-muted); font-size: 0.85rem; }

.confirm,
.pending {
  border-block-start-color: var(--cshell-seal);
}

.pending > p, .qr > p { margin: 0; overflow-wrap: anywhere; }

.confirm__head { display: flex; align-items: center; justify-content: space-between; gap: 0.6rem; }

.confirm__title { margin: 0; font-size: var(--cshell-type-section); }

.confirm__plan { margin: 0; font-weight: 700; overflow-wrap: anywhere; }

.confirm__amount { margin: 0; font-size: 1.1rem; font-weight: 700; font-variant-numeric: tabular-nums; }

.confirm__actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }

.qr { display: grid; gap: 0.5rem; }

.qr__img { max-width: min(100%, 12rem); }

.qr__raw { margin: 0; font-family: var(--cshell-font-mono); font-size: var(--cshell-type-caption); overflow-wrap: anywhere; }

.link { color: var(--cshell-accent); font-size: 0.88rem; }

.error { margin: 0; color: var(--cshell-danger); }

@media (max-width: 760px) {
  .summary-row { grid-template-columns: minmax(0, 1fr); }
  .summary-cell + .summary-cell {
    border-inline-start: 0;
    border-block-start: 1px solid var(--cshell-border);
    padding: var(--cshell-space-3) 0 0;
  }
  .confirm__head { flex-wrap: wrap; }
}

@media (max-width: 1023px) {
  .tabbar__tab { min-height: 44px; }
}
</style>
