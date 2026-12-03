import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import {
  cancelOrder,
  createPaymentOrder,
  fetchOrder,
  isSafeRedirectUrl,
  resolvePublicOrder,
  verifyPublicOrder,
} from '@/api/billing'
import type { CreateOrderResult, PaymentMethodInfo, PaymentPlan, PublicOrderStatus } from '@/api/types'
import { ApiError } from '@/api/types'
import {
  formatCountdown,
  isTerminalStatus,
  normalizeOrderStatus,
  secondsRemaining,
  validatePaymentAmount,
  type NormalizedOrderStatus,
  type PaymentAmountError,
} from '@/lib/payment'
import { classifyQrSource, resolveQrImageSrc } from '@/lib/qr'
import { apiErrorMessage } from '@/lib/apiError'
import { formatMoney, formatNumber } from '@/lib/format'
import { useAuthStore } from '@/stores/auth'

export type PurchaseTab = 'subscription' | 'recharge'

export interface PendingOrder {
  orderId?: number
  outTradeNo: string
  resumeToken?: string
  expiresAt?: string
  resultType: string
  amount: number
  payableAmount?: number
  currency?: string
  payUrl?: string
  paymentType: string
  orderType: string
  status: NormalizedOrderStatus
  qrRaw?: string
  qrImageSrc?: string
}

export interface PurchaseOrderContext {
  tab: { value: PurchaseTab }
  selectedPlan: { value: PaymentPlan | null }
  rechargeAmount: { value: string }
  paymentType: { value: string }
  selectedMethod: { value: PaymentMethodInfo | null }
  methodOptions: { value: { value: string; label: string }[] }
  globalMin: { value: number | null }
  globalMax: { value: number | null }
  metadataReady: { value: boolean }
  rechargeDisabled: { value: boolean }
}

const RECOVERY_KEY = 'cshell_pending_order'

const AMOUNT_ERROR_KEY: Record<PaymentAmountError, string> = {
  'not-a-number': 'purchase.invalidAmount',
  'not-finite': 'purchase.invalidAmount',
  'non-positive': 'purchase.amountPositive',
  'too-many-decimals': 'purchase.amountDecimals',
  'below-minimum': 'purchase.amountBelowMin',
  'above-maximum': 'purchase.amountAboveMax',
  'above-daily-remaining': 'purchase.amountAboveDaily',
}

/**
 * Amount validation, confirmation, and the pending-order lifecycle.
 * Checkout metadata lives in `usePurchaseCatalog`; this owns timers, abort, QR, and recovery.
 */
export function usePurchaseOrder(ctx: PurchaseOrderContext) {
  const { t, locale } = useI18n()
  const router = useRouter()
  const auth = useAuthStore()

  const confirming = ref(false)
  const confirmError = ref('')
  const pendingOrder = ref<PendingOrder | null>(null)
  const pendingError = ref('')
  const pendingLoading = ref(false)
  const pendingNow = ref(Date.now())
  let pendingTicker: ReturnType<typeof setInterval> | null = null
  let pendingController: AbortController | null = null
  let qrToken = 0

  try {
    const saved = JSON.parse(sessionStorage.getItem(RECOVERY_KEY) || 'null')
    if (
      saved?.userId === auth.user?.id &&
      Number.isSafeInteger(saved?.orderId) &&
      saved.orderId > 0
    ) {
      pendingOrder.value = {
        orderId: saved.orderId,
        outTradeNo: '',
        resultType: 'order_created',
        amount: 0,
        paymentType: '',
        orderType: '',
        status: 'unknown',
      }
    }
  } catch {
    sessionStorage.removeItem(RECOVERY_KEY)
  }

  watch(
    pendingOrder,
    (order) => {
      if (order?.orderId && !isTerminalStatus(order.status)) {
        sessionStorage.setItem(
          RECOVERY_KEY,
          JSON.stringify({ userId: auth.user?.id, orderId: order.orderId }),
        )
      } else {
        sessionStorage.removeItem(RECOVERY_KEY)
      }
    },
    { deep: true },
  )

  const amountInput = computed<unknown>(() => {
    if (ctx.tab.value === 'subscription' && ctx.selectedPlan.value) {
      return ctx.selectedPlan.value.price
    }
    return ctx.rechargeAmount.value
  })

  const limitInput = computed(() => ({
    globalMin: ctx.globalMin.value,
    globalMax: ctx.globalMax.value,
    singleMin: ctx.selectedMethod.value?.single_min ?? null,
    singleMax: ctx.selectedMethod.value?.single_max ?? null,
    dailyRemaining: ctx.selectedMethod.value?.daily_remaining ?? null,
  }))

  const validation = computed(() => validatePaymentAmount(amountInput.value, limitInput.value))

  const validationMessage = computed(() => {
    if (validation.value.ok) return ''
    const error = validation.value.error
    if (!error) return t('purchase.invalidAmount')
    const params: Record<string, number> = {}
    if (validation.value.max !== null) params.max = validation.value.max
    if (validation.value.min !== null) params.min = validation.value.min
    return t(AMOUNT_ERROR_KEY[error], params)
  })

  const previewAmount = computed(() => {
    const raw = amountInput.value
    const amount = typeof raw === 'number' ? raw : Number(raw)
    return Number.isFinite(amount) ? formatNumber(amount, locale.value) : '—'
  })

  const canConfirm = computed(
    () =>
      ctx.metadataReady.value &&
      ctx.methodOptions.value.length > 0 &&
      !(ctx.tab.value === 'recharge' && ctx.rechargeDisabled.value),
  )

  const pendingStatus = computed<NormalizedOrderStatus>(
    () => pendingOrder.value?.status ?? 'pending',
  )
  const pendingTerminal = computed(() => isTerminalStatus(pendingStatus.value))
  const pendingRemaining = computed(() =>
    secondsRemaining(pendingOrder.value?.expiresAt, pendingNow.value),
  )
  const pendingExpiredByClock = computed(
    () => pendingRemaining.value !== null && pendingRemaining.value <= 0,
  )
  const pendingCountdown = computed(() => {
    if (pendingRemaining.value === null) return ''
    return formatCountdown(pendingRemaining.value)
  })
  const canStartNewOrder = computed(
    () => pendingTerminal.value || pendingExpiredByClock.value,
  )
  const pendingAmountText = computed(() => {
    const order = pendingOrder.value
    if (!order) return ''
    const value = order.payableAmount ?? order.amount
    return formatMoney(value, order.currency, locale.value)
  })
  const pendingMethodLabel = computed(() => {
    const order = pendingOrder.value
    if (!order) return ''
    return (
      ctx.methodOptions.value.find((option) => option.value === order.paymentType)?.label ??
      order.paymentType
    )
  })
  const pendingQuery = computed<Record<string, string>>(() => {
    const order = pendingOrder.value
    if (!order) return {}
    const query: Record<string, string> = {}
    if (order.outTradeNo) query.out_trade_no = order.outTradeNo
    if (order.resumeToken) query.resume_token = order.resumeToken
    return query
  })

  function messageOf(err: unknown): string {
    return apiErrorMessage(t, err)
  }

  function stopTicking(): void {
    if (pendingTicker) {
      clearInterval(pendingTicker)
      pendingTicker = null
    }
  }

  function startTicking(): void {
    stopTicking()
    pendingNow.value = Date.now()
    pendingTicker = setInterval(() => {
      pendingNow.value = Date.now()
    }, 1000)
  }

  function abortPending(): void {
    pendingController?.abort()
    pendingController = null
  }

  async function prepareQr(raw: string): Promise<void> {
    const token = ++qrToken
    try {
      const src = await resolveQrImageSrc(raw)
      if (token !== qrToken || !pendingOrder.value) return
      pendingOrder.value = { ...pendingOrder.value, qrImageSrc: src }
    } catch {
      if (token !== qrToken || !pendingOrder.value) return
      pendingError.value = t('purchase.qrFailed')
    }
  }

  function resultTypeOf(result: CreateOrderResult): string {
    return String(result.result_type || '').toLowerCase()
  }

  function isQrResult(result: CreateOrderResult): boolean {
    return typeof result.qr_code === 'string' && result.qr_code.length > 0
  }

  function openPending(result: CreateOrderResult, orderType: string, amount: number): void {
    const status = normalizeOrderStatus(result.status, undefined)
    pendingOrder.value = {
      orderId: typeof result.order_id === 'number' ? result.order_id : undefined,
      outTradeNo: result.out_trade_no || '',
      resumeToken: result.resume_token || undefined,
      expiresAt: result.expires_at || undefined,
      resultType: resultTypeOf(result) || 'order_created',
      amount: typeof result.amount === 'number' ? result.amount : amount,
      payableAmount: result.pay_amount,
      currency: result.currency,
      payUrl: result.pay_url || undefined,
      paymentType: result.payment_type || ctx.paymentType.value,
      orderType: result.order_type || orderType,
      status: status === 'unknown' ? 'pending' : status,
    }
    pendingError.value = ''
    confirmError.value = ''
    qrToken += 1
    startTicking()
    if (isQrResult(result) && result.qr_code) {
      const raw = result.qr_code
      pendingOrder.value.qrRaw = raw
      if (classifyQrSource(raw) === 'content') {
        void prepareQr(raw)
      } else {
        pendingOrder.value.qrImageSrc = raw.trim()
      }
    }
  }

  async function handleResult(
    result: CreateOrderResult,
    orderType: string,
    amount: number,
  ): Promise<void> {
    openPending(result, orderType, amount)
    const type = resultTypeOf(result)
    const payUrl = result.pay_url || ''
    if (type === 'oauth_required' || type === 'jsapi_ready' || (type && type !== 'order_created')) {
      pendingOrder.value!.payUrl = undefined
      pendingError.value = t('purchase.unsupportedProviderFlow')
      return
    }
    if (payUrl && !isSafeRedirectUrl(payUrl)) {
      pendingOrder.value!.payUrl = undefined
      pendingError.value = t('purchase.unsafeRedirect')
      return
    }
    if (payUrl || isQrResult(result)) return
    if (pendingQuery.value.out_trade_no || pendingQuery.value.resume_token) {
      await router.push({ name: 'payment-result', query: pendingQuery.value })
    }
  }

  async function confirmPayment(): Promise<void> {
    if (confirming.value || pendingOrder.value) return
    if (!canConfirm.value) {
      confirmError.value = validationMessage.value || t('purchase.noMethods')
      return
    }
    if (!validation.value.ok) {
      confirmError.value = validationMessage.value
      return
    }
    confirmError.value = ''
    const amount = validation.value.value
    const orderType = ctx.tab.value === 'subscription' ? 'subscription' : 'balance'
    confirming.value = true
    try {
      const result = await createPaymentOrder({
        amount,
        payment_type: ctx.paymentType.value,
        order_type: orderType,
        plan_id: ctx.tab.value === 'subscription' ? ctx.selectedPlan.value?.id : undefined,
        return_url: `${window.location.origin}/payment/result`,
        payment_source: 'web',
      })
      await handleResult(result, orderType, amount)
    } catch (err) {
      confirmError.value = messageOf(err)
    } finally {
      confirming.value = false
    }
  }

  async function continuePending(recover = false): Promise<void> {
    const order = pendingOrder.value
    if (!order || pendingLoading.value) return
    pendingError.value = ''
    pendingLoading.value = true
    abortPending()
    const local = new AbortController()
    pendingController = local
    try {
      let next: PublicOrderStatus | null = null
      if (order.outTradeNo) {
        try {
          next = await verifyPublicOrder(
            { out_trade_no: order.outTradeNo },
            { signal: local.signal },
          )
        } catch (err) {
          const notFound = err instanceof ApiError && (err.status === 404 || err.code === 404)
          if (!notFound || !order.resumeToken) throw err
          next = await resolvePublicOrder(
            { resume_token: order.resumeToken },
            { signal: local.signal },
          )
        }
      } else if (order.resumeToken) {
        next = await resolvePublicOrder(
          { resume_token: order.resumeToken },
          { signal: local.signal },
        )
      } else if (order.orderId) {
        const detail = await fetchOrder(order.orderId, { signal: local.signal })
        next = {
          ...detail,
          out_trade_no: detail.out_trade_no || '',
          status: detail.status || 'UNKNOWN',
        }
      }
      if (local.signal.aborted || !pendingOrder.value) return
      if (next) {
        const normalized = normalizeOrderStatus(next.status, next.paid)
        pendingOrder.value = {
          ...pendingOrder.value,
          status: normalized,
          outTradeNo: next.out_trade_no || pendingOrder.value.outTradeNo,
          amount: next.amount ?? pendingOrder.value.amount,
          expiresAt: next.expires_at || pendingOrder.value.expiresAt,
          payableAmount: next.pay_amount ?? pendingOrder.value.payableAmount,
          currency: next.currency ?? pendingOrder.value.currency,
        }
        if (normalized === 'paid' && !recover) {
          await router.push({ name: 'payment-result', query: pendingQuery.value })
        }
      }
    } catch (err) {
      if (!local.signal.aborted) pendingError.value = messageOf(err)
    } finally {
      if (!local.signal.aborted) {
        pendingLoading.value = false
        pendingController = null
      }
    }
  }

  async function cancelPending(): Promise<void> {
    const order = pendingOrder.value
    if (!order || pendingLoading.value) return
    if (!order.orderId) {
      pendingError.value = t('purchase.cancelUnavailable')
      return
    }
    pendingError.value = ''
    pendingLoading.value = true
    try {
      await cancelOrder(order.orderId)
      if (pendingOrder.value) {
        pendingOrder.value = { ...pendingOrder.value, status: 'cancelled' }
      }
    } catch (err) {
      pendingError.value = messageOf(err)
    } finally {
      pendingLoading.value = false
    }
  }

  function startNewOrder(): void {
    if (!canStartNewOrder.value) return
    qrToken += 1
    stopTicking()
    abortPending()
    pendingOrder.value = null
    pendingError.value = ''
    pendingLoading.value = false
    confirmError.value = ''
  }

  function openPendingPayment(): void {
    const url = pendingOrder.value?.payUrl
    if (url && isSafeRedirectUrl(url)) window.location.assign(url)
  }

  function clearSelection(): void {
    ctx.selectedPlan.value = null
    confirmError.value = ''
  }

  function selectTab(next: PurchaseTab): void {
    if (next === 'recharge' && ctx.rechargeDisabled.value) return
    ctx.tab.value = next
    if (next === 'subscription') ctx.rechargeAmount.value = ''
    else ctx.selectedPlan.value = null
    confirmError.value = ''
  }

  function selectPlan(plan: PaymentPlan): void {
    ctx.selectedPlan.value = plan
    ctx.tab.value = 'subscription'
    confirmError.value = ''
  }

  onBeforeUnmount(() => {
    stopTicking()
    abortPending()
    qrToken += 1
  })

  const recovered = pendingOrder.value !== null
  if (recovered) {
    startTicking()
    void continuePending(true)
  }

  return {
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
  }
}
