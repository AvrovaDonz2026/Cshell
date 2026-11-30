import { computed, onBeforeUnmount, ref, type Ref, type WritableComputedRef } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  buildCreateKeyPayload,
  buildUpdateKeyPayload,
  createKey,
  deleteKey,
  KeyInputError,
  updateKey,
  validateIpList,
  validateKeyExpiry,
  validateKeyGroupId,
  validateKeyQuota,
} from '@/api/keys'
import type { ApiKey } from '@/api/types'
import { ApiError } from '@/api/types'
import type { KeyList } from '@/composables/useKeyList'

export type KeyField = 'quota' | 'expiry' | 'ip' | 'group'

export interface KeyFieldErrors {
  quota: string
  expiry: string
  ip: string
  group: string
}

const EMPTY_ERRORS: KeyFieldErrors = { quota: '', expiry: '', ip: '', group: '' }

/** Number inputs emit numbers; keep the form models as trimmed strings. */
function numberModel(source: Ref<string>): WritableComputedRef<string> {
  return computed<string>({
    get: () => source.value,
    set: (value) => {
      source.value = value == null ? '' : String(value)
    },
  })
}

function messageKeyOf(err: unknown): string {
  return err instanceof KeyInputError ? err.messageKey : ''
}

/**
 * Create/edit/delete dialogs. List, filter, and paging live in `useKeyList`.
 * The copy timer is cleared on unmount; status values the API returns stay
 * verbatim, including unknown ones.
 */
export function useKeyEditor({ groups, page, error, load }: KeyList) {
  const { t } = useI18n()

  const createOpen = ref(false)
  const name = ref('')
  const groupId = ref('')
  const quota = ref('')
  const expiresInDays = ref('')
  const ipWhitelist = ref('')
  const ipBlacklist = ref('')
  const creating = ref(false)
  const createdKey = ref<ApiKey | null>(null)
  const copied = ref(false)
  const copyError = ref('')
  let copyResetTimer: ReturnType<typeof setTimeout> | null = null

  const editOpen = ref(false)
  const editTarget = ref<ApiKey | null>(null)
  const editName = ref('')
  const editStatus = ref('')
  const editOriginalStatus = ref('')
  const editQuota = ref('')
  const editWhitelist = ref('')
  const editBlacklist = ref('')
  const saving = ref(false)

  const deleteTarget = ref<ApiKey | null>(null)
  const deleting = ref(false)

  const groupOptions = computed(() =>
    groups.value.map((g) => ({ value: String(g.id), label: g.name })),
  )

  const statusOptions = computed(() => {
    const options = [
      { value: 'active', label: t('keys.statusActive') },
      { value: 'inactive', label: t('keys.statusInactive') },
    ]
    const current = editStatus.value
    if (current && !options.some((opt) => opt.value === current)) {
      options.push({ value: current, label: current })
    }
    return options
  })

  const quotaModel = numberModel(quota)
  const expiresModel = numberModel(expiresInDays)
  const editQuotaModel = numberModel(editQuota)

  const createErrors = computed<KeyFieldErrors>(() => {
    const errors = { ...EMPTY_ERRORS }
    try { validateKeyQuota(quota.value) } catch (err) { errors.quota = messageKeyOf(err) }
    try { validateKeyExpiry(expiresInDays.value) } catch (err) { errors.expiry = messageKeyOf(err) }
    try {
      validateIpList(ipWhitelist.value)
      validateIpList(ipBlacklist.value)
    } catch (err) { errors.ip = messageKeyOf(err) }
    try { validateKeyGroupId(groupId.value) } catch (err) { errors.group = messageKeyOf(err) }
    return errors
  })

  const createHasErrors = computed(() => Object.values(createErrors.value).some(Boolean))
  const createCanSubmit = computed(
    () => name.value.trim().length > 0 && !createHasErrors.value && !creating.value,
  )

  const editErrors = computed<KeyFieldErrors>(() => {
    const errors = { ...EMPTY_ERRORS }
    try { validateKeyQuota(editQuota.value) } catch (err) { errors.quota = messageKeyOf(err) }
    try {
      validateIpList(editWhitelist.value)
      validateIpList(editBlacklist.value)
    } catch (err) { errors.ip = messageKeyOf(err) }
    return errors
  })

  const editHasErrors = computed(() => Object.values(editErrors.value).some(Boolean))

  function clearCopyTimer(): void {
    if (copyResetTimer) {
      clearTimeout(copyResetTimer)
      copyResetTimer = null
    }
  }

  function openCreate(): void {
    name.value = ''
    const group = groups.value[0]
    groupId.value = group ? String(group.id) : ''
    quota.value = ''
    expiresInDays.value = ''
    ipWhitelist.value = ''
    ipBlacklist.value = ''
    createdKey.value = null
    copied.value = false
    copyError.value = ''
    clearCopyTimer()
    createOpen.value = true
  }

  function inputErrorMessage(err: unknown): string {
    if (err instanceof KeyInputError) return t(err.messageKey)
    if (err instanceof ApiError || err instanceof Error) return err.message
    return t('common.error')
  }

  async function onCreate(): Promise<void> {
    if (!name.value.trim() || createHasErrors.value) return
    creating.value = true
    error.value = ''
    copied.value = false
    copyError.value = ''
    try {
      const payload = buildCreateKeyPayload({
        name: name.value,
        group_id: groupId.value,
        quota: quota.value,
        expires_in_days: expiresInDays.value,
        ip_whitelist: ipWhitelist.value,
        ip_blacklist: ipBlacklist.value,
      })
      createdKey.value = await createKey(payload)
      await load(1)
    } catch (err) {
      error.value = inputErrorMessage(err)
    } finally {
      creating.value = false
    }
  }

  function copyViaFallback(value: string): boolean {
    if (typeof document === 'undefined') return false
    const area = document.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    document.body.removeChild(area)
    return ok
  }

  async function copyCreatedKey(): Promise<void> {
    const value = createdKey.value?.key
    if (!value) return
    let ok = false
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(value)
        ok = true
      } catch {
        ok = copyViaFallback(value)
      }
    } else {
      ok = copyViaFallback(value)
    }
    copied.value = ok
    copyError.value = ok ? '' : t('keys.copyFailed')
    clearCopyTimer()
    copyResetTimer = setTimeout(() => {
      copied.value = false
      copyError.value = ''
      copyResetTimer = null
    }, 2000)
  }

  function openEdit(item: ApiKey): void {
    editTarget.value = item
    editName.value = item.name
    editStatus.value = item.status ?? ''
    editOriginalStatus.value = item.status ?? ''
    editQuota.value = item.quota != null ? String(item.quota) : ''
    editWhitelist.value = (item.ip_whitelist || []).join('\n')
    editBlacklist.value = (item.ip_blacklist || []).join('\n')
    editOpen.value = true
  }

  async function onSaveEdit(): Promise<void> {
    if (!editTarget.value || !editName.value.trim() || editHasErrors.value) return
    saving.value = true
    error.value = ''
    try {
      const statusChanged = editStatus.value !== editOriginalStatus.value
      const payload = buildUpdateKeyPayload({
        name: editName.value,
        status: statusChanged ? editStatus.value : undefined,
        quota: editQuota.value,
        ip_whitelist: editWhitelist.value,
        ip_blacklist: editBlacklist.value,
      })
      await updateKey(editTarget.value.id, payload)
      editOpen.value = false
      editTarget.value = null
      await load(page.value)
    } catch (err) {
      error.value = inputErrorMessage(err)
    } finally {
      saving.value = false
    }
  }

  async function onConfirmDelete(): Promise<void> {
    if (!deleteTarget.value) return
    deleting.value = true
    try {
      await deleteKey(deleteTarget.value.id)
      deleteTarget.value = null
      await load(page.value)
    } catch (err) {
      error.value = err instanceof ApiError || err instanceof Error ? err.message : t('common.error')
    } finally {
      deleting.value = false
    }
  }

  onBeforeUnmount(clearCopyTimer)

  return {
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
  }
}
