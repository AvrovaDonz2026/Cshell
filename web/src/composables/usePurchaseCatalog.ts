import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { apiErrorMessage } from '@/lib/apiError'
import { formatMoney, formatNumber } from '@/lib/format'
import {
  fetchCheckoutInfo,
  fetchPaymentConfig,
  fetchPaymentLimits,
  fetchPaymentPlans,
} from '@/api/billing'
import type {
  CheckoutInfo,
  PaymentConfig,
  PaymentLimits,
  PaymentMethodInfo,
  PaymentPlan,
} from '@/api/types'
import type { PurchaseTab } from '@/composables/usePurchaseOrder'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'

/**
 * Checkout, limits, config, and plan catalog, plus the required/optional
 * banners those results produce. Order confirmation stays in `usePurchaseOrder`.
 */
export function usePurchaseCatalog() {
  const { t, locale } = useI18n()
  const settings = useSettingsStore()
  const auth = useAuthStore()

  const tab = ref<PurchaseTab>('subscription')
  const checkout = ref<CheckoutInfo | null>(null)
  const limits = ref<PaymentLimits | null>(null)
  const config = ref<PaymentConfig | null>(null)
  const plans = ref<PaymentPlan[]>([])
  const loading = ref(true)
  const checkoutFailed = ref(false)
  const limitsFailed = ref(false)
  const checkoutError = ref('')
  const limitsError = ref('')
  const configError = ref('')
  const configFailed = ref(false)
  const plansFailed = ref(false)

  const selectedPlan = ref<PaymentPlan | null>(null)
  const rechargeAmount = ref('')
  const paymentType = ref('')

  const visiblePlans = computed(() => plans.value.filter((p) => p.for_sale !== false))

  const methodEntries = computed(() =>
    Object.entries(checkout.value?.methods ?? limits.value?.methods ?? {}).map(
      ([key, info]) => ({
        key,
        info: info ?? {},
        label: info?.display_name || key,
        available: info?.available !== false,
      }),
    ),
  )

  const methodOptions = computed(() =>
    methodEntries.value
      .filter((entry) => entry.available)
      .map((entry) => ({ value: entry.key, label: entry.label })),
  )

  const unavailableMethods = computed(() => methodEntries.value.filter((entry) => !entry.available))

  const selectedMethod = computed<PaymentMethodInfo | null>(
    () => methodEntries.value.find((entry) => entry.key === paymentType.value)?.info ?? null,
  )

  const globalMin = computed(() => {
    const value = limits.value?.global_min ?? limits.value?.min_amount
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  })

  const globalMax = computed(() => {
    const value = limits.value?.global_max ?? limits.value?.max_amount
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  })

  const metadataReady = computed(
    () =>
      !checkoutFailed.value &&
      !limitsFailed.value &&
      checkout.value !== null &&
      limits.value !== null &&
      globalMin.value !== null &&
      globalMax.value !== null,
  )

  const requiredBanners = computed(() => {
    const list: string[] = []
    if (checkoutFailed.value) {
      list.push(
        checkoutError.value
          ? `${t('purchase.checkoutUnavailable')} (${checkoutError.value})`
          : t('purchase.checkoutUnavailable'),
      )
    }
    if (limitsFailed.value) {
      list.push(
        limitsError.value
          ? `${t('purchase.limitsUnavailable')} (${limitsError.value})`
          : t('purchase.limitsUnavailable'),
      )
    } else if (limits.value && (globalMin.value === null || globalMax.value === null)) {
      list.push(t('purchase.limitsIncomplete'))
    }
    if (metadataReady.value && !methodOptions.value.length) list.push(t('purchase.noMethods'))
    return list
  })

  const optionalBanners = computed(() => {
    const list: string[] = []
    if (configFailed.value) {
      list.push(
        configError.value
          ? `${t('purchase.configUnavailable')} (${configError.value})`
          : t('purchase.configUnavailable'),
      )
    }
    if (plansFailed.value) list.push(t('purchase.plansUnavailable'))
    return list
  })

  const showSubscribeTab = computed(() => settings.subscriptionEnabled)
  const showRechargeTab = computed(() => settings.paymentEnabled)
  const balanceDisabled = computed(
    () => checkout.value?.balance_disabled === true || config.value?.balance_disabled === true,
  )
  const rechargeDisabled = computed(() => !settings.paymentEnabled || balanceDisabled.value)

  function errText(err: unknown): string {
    return apiErrorMessage(t, err)
  }

  async function resolvePlans(info: CheckoutInfo | null): Promise<void> {
    if (info?.plans?.length) {
      plans.value = info.plans
      return
    }
    if (!showSubscribeTab.value) {
      plans.value = []
      return
    }
    try {
      plans.value = await fetchPaymentPlans()
    } catch {
      // Only the plan list falls back; checkout metadata still gates orders.
      plansFailed.value = true
      plans.value = []
    }
  }

  async function load(): Promise<void> {
    const [info, limitData, cfg] = await Promise.allSettled([
      fetchCheckoutInfo(),
      fetchPaymentLimits(),
      fetchPaymentConfig(),
    ])

    if (info.status === 'fulfilled') checkout.value = info.value
    else {
      checkoutFailed.value = true
      checkoutError.value = errText(info.reason)
    }
    if (limitData.status === 'fulfilled') limits.value = limitData.value
    else {
      limitsFailed.value = true
      limitsError.value = errText(limitData.reason)
    }
    if (cfg.status === 'fulfilled') config.value = cfg.value
    else {
      configFailed.value = true
      configError.value = errText(cfg.reason)
    }

    await resolvePlans(checkout.value)

    if (!paymentType.value || !methodOptions.value.length) {
      paymentType.value = methodOptions.value[0]?.value ?? ''
    }
    if (!showSubscribeTab.value && !rechargeDisabled.value) tab.value = 'recharge'
    loading.value = false
  }

  const balanceText = computed(() => {
    const value = auth.user?.balance
    if (typeof value !== 'number') return '—'
    const rawCurrency = config.value?.currency || settings.settings?.billing_currency
    const currency = typeof rawCurrency === 'string' ? rawCurrency : undefined
    return formatMoney(value, currency, locale.value)
  })

  const rangeText = computed(() => {
    if (globalMin.value === null || globalMax.value === null) return '—'
    return `${formatNumber(globalMin.value, locale.value)} – ${formatNumber(globalMax.value, locale.value)}`
  })

  const selectedMethodLabel = computed(
    () => selectedMethod.value?.display_name || paymentType.value || '—',
  )

  const methodSummary = (info: PaymentMethodInfo): string => {
    const parts: string[] = []
    if (info.currency) parts.push(info.currency)
    if (typeof info.single_min === 'number') parts.push(`${t('purchase.min')} ${formatNumber(info.single_min, locale.value)}`)
    if (typeof info.single_max === 'number') parts.push(`${t('purchase.max')} ${formatNumber(info.single_max, locale.value)}`)
    if (typeof info.daily_remaining === 'number') {
      parts.push(`${t('purchase.dailyRemaining')} ${formatNumber(info.daily_remaining, locale.value)}`)
    }
    return parts.join(' · ')
  }

  void load()

  return {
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
  }
}
