<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import type { ApiKey } from '@/api/types'
import EmptyState from '@/components/EmptyState.vue'
import FilterToolbar from '@/components/FilterToolbar.vue'
import PanelCard from '@/components/PanelCard.vue'
import Button from '@/components/primitives/Button.vue'
import ConfirmDialog from '@/components/primitives/ConfirmDialog.vue'
import Dialog from '@/components/primitives/Dialog.vue'
import Input from '@/components/primitives/Input.vue'
import Select from '@/components/primitives/Select.vue'
import TextArea from '@/components/primitives/TextArea.vue'
import { useKeyEditor } from '@/composables/useKeyEditor'
import { useKeyList } from '@/composables/useKeyList'
import { knownLabel, KEY_STATUS_KEYS } from '@/lib/display'
import { formatDateTime, formatNumber } from '@/lib/format'

const { t, locale } = useI18n()
const list = useKeyList()
const { keys, page, pages, statusFilter, loading, error, statusFilterOptions, load } = list
const {
  createOpen,
  name,
  groupId,
  ipWhitelist,
  ipBlacklist,
  creating,
  createdKey,
  copied,
  copyError,
  editOpen,
  editName,
  editStatus,
  editWhitelist,
  editBlacklist,
  saving,
  deleteTarget,
  deleting,
  groupOptions,
  statusOptions,
  quotaModel,
  expiresModel,
  editQuotaModel,
  createErrors,
  createCanSubmit,
  editErrors,
  editHasErrors,
  openCreate,
  onCreate,
  copyCreatedKey,
  openEdit,
  onSaveEdit,
  onConfirmDelete,
} = useKeyEditor(list)

function ipCount(list: string[] | undefined): number {
  return list?.length ?? 0
}

function quotaText(item: ApiKey): string {
  const used = item.quota_used ?? 0
  if (item.quota == null) return `${formatNumber(used, locale.value, 4)} / —`
  return `${formatNumber(used, locale.value, 4)} / ${formatNumber(item.quota, locale.value, 4)}`
}
</script>

<template>
  <div class="workspace-page">
    <header class="workspace-page__head">
      <div class="workspace-page__head-text">
        <h1>{{ t('pages.keys') }}</h1>
        <p class="workspace-page__subtitle">{{ t('keys.subtitle') }}</p>
      </div>
      <div class="workspace-page__actions">
        <Button @click="openCreate">{{ t('keys.create') }}</Button>
      </div>
    </header>

    <PanelCard :aria-label="t('pages.keys')">
      <FilterToolbar class="keys-filters">
        <label class="field">
          <span class="field__label">{{ t('keys.filter') }}</span>
          <Select v-model="statusFilter" :options="statusFilterOptions" />
        </label>
        <p class="keys-filters__page caption">{{ t('keys.page', { page, pages }) }}</p>
      </FilterToolbar>

      <EmptyState v-if="loading">{{ t('common.loading') }}</EmptyState>
      <EmptyState v-else-if="error && !createOpen && !editOpen" tone="danger">{{ error }}</EmptyState>
      <EmptyState v-else-if="!keys.length">{{ t('keys.empty') }}</EmptyState>

      <div v-else class="list-panel">
        <ul class="key-list">
          <li v-for="item in keys" :key="item.id" class="key-row">
            <div class="key-row__identity">
              <h2 class="key-row__name">{{ item.name }}</h2>
              <p class="meta">{{ t('keys.status') }}: {{ knownLabel(t, item.status, KEY_STATUS_KEYS) }}</p>
            </div>

            <dl class="key-row__meta">
              <div class="meta-cell">
                <dt class="meta-cell__label">{{ t('keys.group') }}</dt>
                <dd class="meta-cell__value">{{ item.group?.name || item.group_id || '—' }}</dd>
              </div>
              <div class="meta-cell">
                <dt class="meta-cell__label">{{ t('keys.quotaUsed') }}</dt>
                <dd class="meta-cell__value">{{ quotaText(item) }}</dd>
              </div>
              <div class="meta-cell">
                <dt class="meta-cell__label">{{ t('keys.ipCountLabel') }}</dt>
                <dd class="meta-cell__value">{{ formatNumber(ipCount(item.ip_whitelist), locale, 0) }} / {{ formatNumber(ipCount(item.ip_blacklist), locale, 0) }}</dd>
              </div>
              <div class="meta-cell">
                <dt class="meta-cell__label">{{ t('keys.expires') }}</dt>
                <dd class="meta-cell__value">{{ formatDateTime(item.expires_at, locale) }}</dd>
              </div>
              <div class="meta-cell">
                <dt class="meta-cell__label">{{ t('keys.created') }}</dt>
                <dd class="meta-cell__value">{{ item.created_at || '—' }}</dd>
              </div>
              <div class="meta-cell">
                <dt class="meta-cell__label">{{ t('keys.lastUsed') }}</dt>
                <dd class="meta-cell__value">{{ item.last_used_at || '—' }}</dd>
              </div>
            </dl>

            <p class="visually-hidden">
              {{ t('keys.ipCount', { allow: ipCount(item.ip_whitelist), deny: ipCount(item.ip_blacklist) }) }}.
              {{ t('keys.quotaUsed') }}: {{ quotaText(item) }}
            </p>

            <div class="key-row__actions">
              <Button variant="secondary" @click="openEdit(item)">{{ t('keys.edit') }}</Button>
              <Button variant="danger" :disabled="deleting" @click="deleteTarget = item">
                {{ t('common.delete') }}
              </Button>
            </div>
          </li>
        </ul>

        <div class="pager">
          <Button
            variant="secondary"
            :disabled="page <= 1 || loading"
            @click="load(page - 1)"
          >
            {{ t('common.prev') }}
          </Button>
          <span class="pager__status">{{ t('keys.page', { page, pages }) }}</span>
          <Button
            variant="secondary"
            :disabled="page >= pages || loading"
            @click="load(page + 1)"
          >
            {{ t('common.next') }}
          </Button>
        </div>
      </div>
    </PanelCard>

    <Dialog :open="createOpen" :title="t('keys.createTitle')" @close="createOpen = false">
      <div class="form">
        <label>
          <span>{{ t('keys.name') }}</span>
          <Input v-model="name" required />
        </label>
        <label>
          <span>{{ t('keys.group') }}</span>
          <Select
            v-model="groupId"
            :options="groupOptions"
            :placeholder="t('keys.groupPlaceholder')"
          />
          <span v-if="createErrors.group" class="field-error" role="alert">
            {{ t(createErrors.group) }}
          </span>
        </label>
        <label>
          <span>{{ t('keys.quota') }}</span>
          <Input v-model="quotaModel" type="number" min="0" step="any" />
          <span v-if="createErrors.quota" class="field-error" role="alert">
            {{ t(createErrors.quota) }}
          </span>
        </label>
        <label>
          <span>{{ t('keys.expiresInDays') }}</span>
          <Input v-model="expiresModel" type="number" min="1" step="1" />
          <span v-if="createErrors.expiry" class="field-error" role="alert">
            {{ t(createErrors.expiry) }}
          </span>
        </label>
        <label>
          <span>{{ t('keys.whitelist') }}</span>
          <TextArea v-model="ipWhitelist" :rows="3" :placeholder="t('keys.ipHint')" />
          <span v-if="createErrors.ip" class="field-error" role="alert">
            {{ t(createErrors.ip) }}
          </span>
        </label>
        <label>
          <span>{{ t('keys.blacklist') }}</span>
          <TextArea v-model="ipBlacklist" :rows="3" :placeholder="t('keys.ipHint')" />
          <span v-if="createErrors.ip" class="field-error" role="alert">
            {{ t(createErrors.ip) }}
          </span>
        </label>
        <p v-if="error && createOpen" class="error" role="alert">{{ error }}</p>
        <div v-if="createdKey?.key" class="created">
          <p>{{ t('keys.createdOnce') }}</p>
          <code class="created__key">{{ createdKey.key }}</code>
          <Button variant="secondary" @click="copyCreatedKey">
            {{ copied ? t('keys.copied') : t('keys.copy') }}
          </Button>
          <p v-if="copyError" class="error" role="alert">{{ copyError }}</p>
        </div>
      </div>
      <template #footer>
        <Button variant="secondary" @click="createOpen = false">{{ t('common.close') }}</Button>
        <Button
          :disabled="creating || Boolean(createdKey) || !createCanSubmit"
          @click="onCreate"
        >
          {{ t('common.create') }}
        </Button>
      </template>
    </Dialog>

    <Dialog :open="editOpen" :title="t('keys.editTitle')" @close="editOpen = false">
      <div class="form">
        <label>
          <span>{{ t('keys.name') }}</span>
          <Input v-model="editName" required />
        </label>
        <label>
          <span>{{ t('keys.status') }}</span>
          <Select v-model="editStatus" :options="statusOptions" />
        </label>
        <label>
          <span>{{ t('keys.quota') }}</span>
          <Input v-model="editQuotaModel" type="number" min="0" step="any" />
          <span v-if="editErrors.quota" class="field-error" role="alert">
            {{ t(editErrors.quota) }}
          </span>
        </label>
        <label>
          <span>{{ t('keys.whitelist') }}</span>
          <TextArea v-model="editWhitelist" :rows="3" :placeholder="t('keys.ipHint')" />
          <span v-if="editErrors.ip" class="field-error" role="alert">
            {{ t(editErrors.ip) }}
          </span>
        </label>
        <label>
          <span>{{ t('keys.blacklist') }}</span>
          <TextArea v-model="editBlacklist" :rows="3" :placeholder="t('keys.ipHint')" />
          <span v-if="editErrors.ip" class="field-error" role="alert">
            {{ t(editErrors.ip) }}
          </span>
        </label>
        <p v-if="error && editOpen" class="error" role="alert">{{ error }}</p>
      </div>
      <template #footer>
        <Button variant="secondary" @click="editOpen = false">{{ t('common.cancel') }}</Button>
        <Button :disabled="saving || editHasErrors" @click="onSaveEdit">
          {{ t('common.save') }}
        </Button>
      </template>
    </Dialog>

    <ConfirmDialog
      :open="Boolean(deleteTarget)"
      :title="t('keys.deleteTitle')"
      danger
      @confirm="onConfirmDelete"
      @close="deleteTarget = null"
    >
      <p>{{ t('keys.deleteConfirm') }}</p>
      <p v-if="deleteTarget" class="delete-name">{{ deleteTarget.name }}</p>
    </ConfirmDialog>
  </div>
</template>

<style scoped>
.keys-filters { justify-content: space-between; }

.field { display: grid; gap: 0.3rem; width: min(100%, 12rem); }

.field__label { font-size: 0.8rem; color: var(--cshell-text-muted); }

.keys-filters__page { margin: 0 0 0.15rem; }

.list-panel { display: grid; gap: 0.9rem; min-width: 0; }

.key-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
}

.key-row {
  display: grid;
  grid-template-columns: minmax(11rem, 1fr) minmax(0, 2.6fr) auto;
  align-items: start;
  gap: 1rem;
  padding: var(--cshell-space-4) var(--cshell-panel-padding);
  border-block-start: 1px solid var(--cshell-border);
  min-width: 0;
}

.key-row__identity { display: grid; gap: 0.2rem; min-width: 0; }

.key-row__name { margin: 0; font-size: 0.98rem; overflow-wrap: anywhere; }

.key-row__meta { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0.6rem 1rem; margin: 0; min-width: 0; }

.meta-cell { display: grid; gap: 0.1rem; min-width: 0; }

.meta-cell__label {
  font-size: 0.72rem;
  letter-spacing: 0.03em;
  text-transform: uppercase;
  color: var(--cshell-text-muted);
  overflow-wrap: anywhere;
}

.meta-cell__value { margin: 0; font-size: 0.85rem; overflow-wrap: anywhere; }

.key-row__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 0.4rem; }

.meta { margin: 0; color: var(--cshell-text-muted); font-size: 0.8rem; overflow-wrap: anywhere; }

.pager { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 0.75rem; }

.pager__status { font-size: 0.86rem; color: var(--cshell-text-muted); }

.form { display: grid; gap: 0.75rem; }

.form label { display: grid; gap: 0.3rem; }

.created {
  display: grid;
  gap: 0.55rem;
  padding: 0.75rem;
  border-radius: var(--cshell-radius-control);
  background: var(--cshell-accent-soft);
}

.created__key { display: block; font-family: var(--cshell-font-mono); overflow-wrap: anywhere; word-break: break-all; }

.delete-name { overflow-wrap: anywhere; word-break: break-word; font-weight: 600; }

.error { margin: 0; color: var(--cshell-danger); }

.field-error { margin: 0; color: var(--cshell-danger); font-size: 0.8rem; }

@media (max-width: 900px) {
  .key-row { grid-template-columns: minmax(0, 1fr); }
  .key-row__meta { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .key-row__actions { justify-content: flex-start; }
}

@media (min-width: 640px) {
  .key-row__actions :deep(.cshell-btn) { min-width: 5rem; }
}
</style>
