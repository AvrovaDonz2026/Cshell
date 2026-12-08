<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { createTelegramBindingCode, fetchProfile, updatePassword, updateProfile } from '@/api/user'
import type { User } from '@/api/types'
import { apiErrorMessage, telegramBindingErrorMessage } from '@/lib/apiError'
import { knownLabel, PROFILE_ROLE_KEYS, PROFILE_STATUS_KEYS } from '@/lib/display'
import EmptyState from '@/components/EmptyState.vue'
import PanelCard from '@/components/PanelCard.vue'
import Button from '@/components/primitives/Button.vue'
import Input from '@/components/primitives/Input.vue'
import { useAuthStore } from '@/stores/auth'

const { t } = useI18n()
const auth = useAuthStore()
// Logical session this view instance is serving: async responses are only
// committed when the store still belongs to that same signed-in session, so
// a late success can never mutate a newer session's state. A plain session
// clear (definitive refresh failure) still renders its error; a different
// signed-in session (relogin) drops the stale response entirely.
const viewSessionId = ref<string | null>(auth.sessionId)
function sessionChangedToAnotherLogin(): boolean {
  return auth.sessionId != null && auth.sessionId !== viewSessionId.value
}

const profile = ref<User | null>(null)
const username = ref('')
const oldPassword = ref('')
const newPassword = ref('')
const loading = ref(true)
const saving = ref(false)
const changingPassword = ref(false)
const error = ref('')
const message = ref('')
const telegramCode = ref('')
const telegramChatId = ref('')
const telegramPassword = ref('')

const telegramCodeExpires = ref(0)
const creatingTelegramCode = ref(false)
const telegramError = ref('')
const telegramMessage = ref('')
const telegramChatIdValid = computed(() => /^[1-9][0-9]{0,15}$/.test(telegramChatId.value))

async function load(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const result = await fetchProfile()
    if (sessionChangedToAnotherLogin()) return
    profile.value = result
    username.value = profile.value.username || ''
  } catch (err) {
    if (sessionChangedToAnotherLogin()) return
    error.value = apiErrorMessage(t, err)
  } finally {
    loading.value = false
  }
}

async function onCreateTelegramCode(): Promise<void> {
  if (!profile.value || !telegramChatIdValid.value || !telegramPassword.value || creatingTelegramCode.value) return
  creatingTelegramCode.value = true
  telegramError.value = ''
  telegramMessage.value = ''
  telegramCode.value = ''
  try {
    const password = telegramPassword.value
    telegramPassword.value = ''
    const result = await createTelegramBindingCode({
      telegram_chat_id: telegramChatId.value,
      email: profile.value.email,
      password,
    })
    if (sessionChangedToAnotherLogin()) return
    telegramCode.value = result.code
    telegramCodeExpires.value = result.expires_in
    telegramMessage.value = t('profile.telegramCodeReady')
  } catch (err) {
    if (sessionChangedToAnotherLogin()) return
    telegramError.value = telegramBindingErrorMessage(t, err)
  } finally {
    creatingTelegramCode.value = false
  }
}

async function onCopyTelegramCode(): Promise<void> {
  telegramError.value = ''
  try {
    await navigator.clipboard.writeText(telegramCode.value)
    telegramMessage.value = t('profile.telegramCopied')
  } catch {
    telegramError.value = t('profile.telegramCopyFailed')
  }
}

async function onSaveUsername(): Promise<void> {
  saving.value = true
  error.value = ''
  message.value = ''
  try {
    const result = await updateProfile({ username: username.value.trim() })
    if (sessionChangedToAnotherLogin()) return
    profile.value = result
    if (auth.user && profile.value.username != null) {
      auth.user.username = profile.value.username
    }
    message.value = t('profile.saved')
  } catch (err) {
    if (sessionChangedToAnotherLogin()) return
    error.value = apiErrorMessage(t, err)
  } finally {
    saving.value = false
  }
}

async function onChangePassword(): Promise<void> {
  changingPassword.value = true
  error.value = ''
  message.value = ''
  try {
    await updatePassword({
      old_password: oldPassword.value,
      new_password: newPassword.value,
    })
    if (sessionChangedToAnotherLogin()) return
    oldPassword.value = ''
    newPassword.value = ''
    message.value = t('profile.passwordChanged')
  } catch (err) {
    if (sessionChangedToAnotherLogin()) return
    error.value = apiErrorMessage(t, err)
  } finally {
    changingPassword.value = false
  }
}

const facts = computed(() => {
  const current = profile.value
  if (!current) return []
  return [
    { label: t('profile.email'), value: current.email },
    { label: t('profile.role'), value: knownLabel(t, current.role, PROFILE_ROLE_KEYS) },
    { label: t('profile.status'), value: knownLabel(t, current.status, PROFILE_STATUS_KEYS) },
    { label: t('profile.balance'), value: current.balance ?? '—' },
    { label: t('profile.concurrency'), value: current.concurrency ?? '—' },
    { label: t('profile.createdAt'), value: current.created_at || '—' },
  ]
})

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="workspace-page">
    <header class="workspace-page__head">
      <div class="workspace-page__head-text">
        <h1>{{ t('pages.profile') }}</h1>
        <p class="workspace-page__subtitle">{{ t('profile.subtitle') }}</p>
      </div>
    </header>

    <EmptyState v-if="loading">{{ t('common.loading') }}</EmptyState>
    <EmptyState v-else-if="error" tone="danger">{{ error }}</EmptyState>
    <p v-if="message" class="profile-success" role="status">{{ message }}</p>

    <div v-if="profile" class="layout">
      <div class="forms">
        <PanelCard
          as="form"
          :title="t('profile.updateUsername')"
          :description="t('profile.updateUsernameCaption')"
          @submit.prevent="onSaveUsername"
        >
          <label class="field">
            <span class="caption">{{ t('profile.username') }}</span>
            <Input v-model="username" autocomplete="username" required />
          </label>
          <div class="form-actions">
            <Button type="submit" :disabled="saving">
              {{ t('common.save') }}
            </Button>
          </div>
        </PanelCard>

        <PanelCard
          as="form"
          :title="t('profile.telegramTitle')"
          title-id="telegram-binding-title"
          @submit.prevent="onCreateTelegramCode"
        >
          <p id="telegram-binding-caption" class="telegram-caption">{{ t('profile.telegramCaption') }}</p>
          <label class="field">
            <span class="caption">{{ t('profile.telegramChatIdLabel') }}</span>
            <Input
              id="telegram-chat-id"
              v-model="telegramChatId"
              inputmode="numeric"
              pattern="[1-9][0-9]{0,15}"
              maxlength="16"
              autocomplete="off"
              aria-describedby="telegram-binding-caption"
              :disabled="creatingTelegramCode"
              required
            />
          </label>
          <label class="field">
            <span class="caption">{{ t('profile.telegramPasswordLabel') }}</span>
            <Input
              id="telegram-password"
              v-model="telegramPassword"
              type="password"
              autocomplete="current-password"
              :disabled="creatingTelegramCode"
              required
            />
          </label>
          <div v-if="telegramCode" class="telegram-code" role="status">{{ telegramCode }}</div>
          <p v-if="telegramCode" class="telegram-caption">{{ t('profile.telegramCodeExpires', { seconds: telegramCodeExpires }) }}</p>
          <p v-if="telegramError" class="telegram-error" role="alert">{{ telegramError }}</p>
          <p v-if="telegramMessage" class="profile-success" role="status">{{ telegramMessage }}</p>
          <div class="form-actions">
            <Button type="submit" :disabled="creatingTelegramCode || !telegramChatIdValid || !telegramPassword">
              {{ creatingTelegramCode ? t('common.loading') : t('profile.telegramGenerate') }}
            </Button>
            <Button v-if="telegramCode" type="button" variant="secondary" @click="onCopyTelegramCode">{{ t('keys.copy') }}</Button>
          </div>
        </PanelCard>

        <PanelCard
          as="form"
          :title="t('profile.changePassword')"
          :description="t('profile.changePasswordCaption')"
          @submit.prevent="onChangePassword"
        >
          <label class="field">
            <span class="caption">{{ t('profile.oldPassword') }}</span>
            <Input
              v-model="oldPassword"
              type="password"
              autocomplete="current-password"
              required
            />
          </label>
          <label class="field">
            <span class="caption">{{ t('profile.newPassword') }}</span>
            <Input
              v-model="newPassword"
              type="password"
              autocomplete="new-password"
              required
            />
          </label>
          <div class="form-actions">
            <Button type="submit" :disabled="changingPassword">
              {{ t('common.save') }}
            </Button>
          </div>
        </PanelCard>
      </div>

      <aside class="rail" aria-labelledby="profile-facts-title">
        <PanelCard as="div" title-id="profile-facts-title" :title="t('profile.detailsTitle')">
          <dl class="facts">
            <div v-for="fact in facts" :key="fact.label" class="fact">
              <dt class="rubric">{{ fact.label }}</dt>
              <dd class="fact__value">{{ fact.value }}</dd>
            </div>
          </dl>
        </PanelCard>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.layout,
.forms {
  display: grid;
  gap: var(--cshell-space-4);
  min-width: 0;
}

.field {
  display: grid;
  gap: var(--cshell-space-1);
  min-width: 0;
}

.form-actions {
  justify-self: end;
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--cshell-space-2);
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

.fact + .fact {
  padding-block-start: var(--cshell-space-3);
  border-block-start: 1px solid var(--cshell-border);
}

.fact__value {
  margin: 0;
  overflow-wrap: anywhere;
}

.telegram-code {
  font-size: 1.5rem;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
}

.telegram-caption {
  margin: 0;
  color: var(--cshell-text-muted);
  font-size: var(--cshell-type-small);
}

.telegram-error {
  margin: 0;
  color: var(--cshell-danger);
}

.profile-success {
  margin: 0;
  color: var(--cshell-moss);
}

@media (min-width: 1024px) {
  .layout { grid-template-columns: minmax(0, 1fr) 20rem; align-items: start; }
  .rail { position: sticky; top: 5rem; }
}
</style>
