<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { RouterLink, useRouter } from 'vue-router'
import { useI18n } from 'vue-i18n'
import { ApiError, NetworkError } from '@/api/types'
import AuthSplit from '@/components/AuthSplit.vue'
import Button from '@/components/primitives/Button.vue'
import CaptchaField from '@/components/primitives/CaptchaField.vue'
import Dialog from '@/components/primitives/Dialog.vue'
import Input from '@/components/primitives/Input.vue'
import { redirectAdminToUpstream } from '@/lib/adminRedirect'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'

type SignupStep = 'sendCode' | 'register'
type SignupFailureReason =
  | 'emailExists'
  | 'invitationInvalid'
  | 'rateLimited'
  | 'verifyRateLimited'
  | 'serviceUnavailable'
  | 'checkEmail'
  | 'checkDetails'
  | 'checkVerificationCode'
  | 'networkError'
  | 'tryAgain'

const { t } = useI18n()
const auth = useAuthStore()
const settings = useSettingsStore()
const router = useRouter()

const email = ref('')
const password = ref('')
const passwordVisible = ref(false)
const confirmPassword = ref('')
const verifyCode = ref('')
const captchaToken = ref('')
const captchaError = ref('')
const invitationCode = ref('')
const error = ref('')
const registerForm = ref<HTMLFormElement | null>(null)
const signupFailure = ref<{ step: SignupStep; reason: SignupFailureReason } | null>(null)
const pending = ref(false)
const sendingCode = ref(false)
const codeSent = ref(false)
const captchaReset = ref(0)
const countdown = ref(0)
let countdownTimer: ReturnType<typeof setInterval> | undefined
onBeforeUnmount(() => clearInterval(countdownTimer))
watch(email, () => { codeSent.value = false; verifyCode.value = '' })
const registrationCaptchaSatisfied = computed(() =>
  settings.emailVerifyRequired ? !!verifyCode.value : captchaSatisfied.value,
)

onMounted(() => {
  if (!settings.settingsReady && !settings.loading) void settings.loadPublic()
})

const captchaSatisfied = computed(() => !settings.captchaRequired || !!captchaToken.value)

const canSubmit = computed(
  () =>
    settings.settingsReady &&
    settings.registrationEnabled &&
    registrationCaptchaSatisfied.value &&
    (!settings.emailVerifyRequired || !!verifyCode.value) &&
    !!email.value &&
    !!password.value &&
    password.value === confirmPassword.value &&
    !pending.value,
)

async function reloadSettings(): Promise<void> {
  error.value = ''
  await settings.reload()
}

function onCaptchaToken(token: string): void {
  captchaToken.value = token
  if (token) captchaError.value = ''
}

function showSignupFailure(step: SignupStep, cause: unknown): void {
  const status = cause instanceof ApiError ? cause.status : 0
  let reason: SignupFailureReason = 'tryAgain'
  if (status === 409) reason = 'emailExists'
  else if (status === 429) {
    reason = step === 'register' && settings.emailVerifyRequired ? 'verifyRateLimited' : 'rateLimited'
  } else if (status >= 500) reason = 'serviceUnavailable'
  else if (status === 400 || status === 422) {
    if (step === 'register' && cause instanceof ApiError && cause.reason === 'INVITATION_CODE_INVALID') {
      reason = 'invitationInvalid'
    } else if (step === 'sendCode') reason = 'checkEmail'
    else reason = settings.emailVerifyRequired ? 'checkVerificationCode' : 'checkDetails'
  } else if (cause instanceof NetworkError) reason = 'networkError'
  signupFailure.value = { step, reason }
}

async function closeSignupFailure(): Promise<void> {
  const reason = signupFailure.value?.reason
  signupFailure.value = null
  await nextTick()
  const form = registerForm.value
  if (!form || signupFailure.value) return

  if (reason === 'checkVerificationCode' || reason === 'verifyRateLimited') {
    const code = form.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')
    if (code) {
      code.focus()
      return
    }
  }
  if (reason === 'emailExists' || reason === 'checkEmail' || !form.contains(document.activeElement)) {
    form.querySelector<HTMLInputElement>('input[type="email"]')?.focus()
  }
}

async function sendCode(): Promise<void> {
  error.value = ''
  if (!email.value) {
    error.value = t('auth.emailRequired')
    return
  }
  if (sendingCode.value || countdown.value > 0 || !settings.settingsReady || !settings.registrationEnabled || !captchaSatisfied.value) return
  sendingCode.value = true
  try {
    const result = await auth.sendVerifyCode(email.value, captchaToken.value || undefined)
    countdown.value = Number.isFinite(result.countdown) ? Math.max(0, Math.ceil(result.countdown)) : 60
    clearInterval(countdownTimer)
    countdownTimer = setInterval(() => { countdown.value = Math.max(0, countdown.value - 1); if (!countdown.value) clearInterval(countdownTimer) }, 1000)
    codeSent.value = true
  } catch (err) {
    showSignupFailure('sendCode', err)
  } finally {
    sendingCode.value = false
    captchaToken.value = ''
    captchaReset.value += 1
  }
}

async function onSubmit(): Promise<void> {
  if (pending.value) return
  error.value = ''
  if (!settings.settingsReady) {
    error.value = t('auth.settingsUnavailable')
    return
  }
  if (!settings.registrationEnabled) {
    error.value = t('auth.registrationDisabled')
    return
  }
  if (password.value !== confirmPassword.value) {
    error.value = t('auth.passwordMismatch')
    return
  }
  if (settings.captchaRequired && !settings.emailVerifyRequired && !captchaToken.value) {
    captchaError.value = t('auth.captchaToken')
    return
  }
  if (settings.emailVerifyRequired && !verifyCode.value) {
    error.value = t('auth.verifyCode')
    return
  }
  pending.value = true
  try {
    await auth.register({
      email: email.value,
      password: password.value,
      verify_code: settings.emailVerifyRequired ? verifyCode.value : undefined,
      turnstile_token: !settings.emailVerifyRequired && settings.captchaRequired ? captchaToken.value : undefined,
      invitation_code: invitationCode.value || undefined,
    })
    if (auth.isAdmin) {
      redirectAdminToUpstream()
      return
    }
    await router.replace({ name: 'dashboard' })
  } catch (err) {
    showSignupFailure('register', err)
  } finally {
    pending.value = false
    captchaToken.value = ''
    captchaReset.value += 1
  }
}
</script>

<template>
  <AuthSplit>
    <div class="auth-card">
      <h1 class="auth-title">{{ t('auth.registerTitle') }}</h1>
      <p class="auth-caption">{{ t('auth.registerCaption') }}</p>

      <template v-if="settings.settingsFailed">
        <p class="disabled-msg" role="alert">
          {{ t('auth.settingsUnavailable') }}
        </p>
        <Button
          type="button"
          variant="secondary"
          block
          :disabled="settings.loading"
          @click="reloadSettings"
        >
          {{ t('auth.retry') }}
        </Button>
      </template>

      <p
        v-else-if="!settings.settingsReady"
        class="disabled-msg"
        role="status"
      >
        {{ t('auth.settingsLoading') }}
      </p>

      <p
        v-else-if="!settings.registrationEnabled"
        class="disabled-msg"
        role="status"
      >
        {{ t('auth.registrationDisabled') }}
      </p>

      <form
        v-else
        ref="registerForm"
        class="auth-form"
        @submit.prevent="onSubmit"
      >
        <label>
          <span>{{ t('auth.email') }}</span>
          <Input v-model="email" type="email" autocomplete="username" required />
        </label>
        <label>
          <span>{{ t('auth.password') }}</span>
          <div class="password-field">
            <Input v-model="password" :type="passwordVisible ? 'text' : 'password'" autocomplete="new-password" required />
            <button type="button" class="password-toggle" :aria-label="t(passwordVisible ? 'auth.hidePassword' : 'auth.showPassword')" :aria-pressed="passwordVisible" @click="passwordVisible = !passwordVisible">{{ t(passwordVisible ? 'auth.hidePassword' : 'auth.showPassword') }}</button>
          </div>
        </label>
        <label>
          <span>{{ t('auth.confirmPassword') }}</span>
          <Input
            v-model="confirmPassword"
            type="password"
            autocomplete="new-password"
            required
          />
        </label>

        <template v-if="settings.emailVerifyRequired">
          <label>
            <span>{{ t('auth.verifyCode') }}</span>
            <div class="row">
              <Input
                v-model="verifyCode"
                autocomplete="one-time-code"
                required
              />
              <Button
                type="button"
                variant="secondary"
                :disabled="sendingCode || countdown > 0 || !email || !captchaSatisfied"
                @click="sendCode"
              >
                {{
                  countdown > 0
                    ? `${countdown}s`
                    : sendingCode
                      ? t('auth.sendingCode')
                      : codeSent
                        ? t('auth.resendCode')
                        : t('auth.sendCode')
                }}
              </Button>
            </div>
          </label>
        </template>

        <div
          v-if="settings.captchaRequired && settings.captchaProvider"
          class="captcha-block"
        >
          <span v-if="settings.captchaProvider !== 'unavailable'">
            {{ t('auth.captchaToken') }}
          </span>
          <CaptchaField
            :reset-key="captchaReset"
            :provider="settings.captchaProvider"
            :site-key="settings.settings?.turnstile_site_key || ''"
            :error="captchaError"
            @update:token="onCaptchaToken"
          />
        </div>

        <label>
          <span>{{ t('auth.invitationCode') }}</span>
          <Input v-model="invitationCode" autocomplete="off" />
        </label>

        <p v-if="error" class="error" role="alert">
          {{ error }}
        </p>
        <Button type="submit" block :disabled="!canSubmit">
          {{ pending ? t('auth.registering') : t('auth.submitRegister') }}
        </Button>
      </form>

      <RouterLink class="auth-link" :to="{ name: 'login' }">
        {{ t('auth.toLogin') }}
      </RouterLink>
    </div>
  </AuthSplit>

  <Dialog
    v-if="signupFailure"
    open
    labelled-by="signup-failure-title"
    @close="closeSignupFailure"
  >
    <template #header>
      <h2 id="signup-failure-title" class="signup-failure-title">
        {{ t(signupFailure.reason === 'emailExists'
          ? 'auth.signupFailure.emailExistsTitle'
          : `auth.signupFailure.${signupFailure.step}Title`) }}
      </h2>
    </template>
    <p id="signup-failure-message" class="signup-failure-message">
      {{ t(`auth.signupFailure.${signupFailure.reason}`) }}
    </p>
    <template #footer>
      <Button
        class="signup-failure-action"
        variant="secondary"
        size="auth"
        aria-describedby="signup-failure-message"
        @click="closeSignupFailure"
      >
        {{ t('auth.signupFailure.backToEdit') }}
      </Button>
      <Button
        v-if="signupFailure.reason === 'emailExists'"
        class="signup-failure-action"
        size="auth"
        @click="router.push({ name: 'login' })"
      >
        {{ t('auth.signupFailure.goToSignIn') }}
      </Button>
    </template>
  </Dialog>
</template>

<style scoped>
.row {
  display: flex;
  flex-wrap: wrap;
  gap: var(--cshell-space-2);
  align-items: stretch;
}

.captcha-block {
  display: grid;
  gap: var(--cshell-space-2);
  font-size: var(--cshell-type-body);
}

.row :deep(.cshell-input) {
  flex: 1 1 10rem;
  min-width: 0;
}

.row :deep(.cshell-btn) {
  min-height: 44px;
  flex: 0 1 auto;
}

.disabled-msg {
  margin: 0;
  color: var(--cshell-text-muted);
}

.error {
  margin: 0;
  color: var(--cshell-danger);
}

:global(.cshell-dialog:has(.signup-failure-title)) {
  display: block;
  width: min(100%, 38rem);
  overflow: auto;
  border-block-start: 0.45rem solid var(--cshell-danger);
}

.signup-failure-title {
  margin: 0;
  color: var(--cshell-danger);
  font-family: var(--cshell-font-serif);
  font-size: var(--cshell-type-page);
  font-weight: var(--cshell-weight-regular);
  line-height: var(--cshell-leading-page);
  overflow-wrap: anywhere;
}

.signup-failure-message {
  margin: 0;
  font-size: 1rem;
  line-height: var(--cshell-leading-body);
  overflow-wrap: anywhere;
}

@media (max-width: 24rem) {
  .signup-failure-title {
    font-size: var(--cshell-type-compact-title);
    line-height: var(--cshell-leading-compact-title);
  }

  .signup-failure-action {
    width: 100%;
  }
}
</style>
