import { computed, onMounted, ref, watch, type ComputedRef, type Ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { fetchAvailableGroups, fetchKeys } from '@/api/keys'
import type { ApiGroup, ApiKey } from '@/api/types'
import { ApiError } from '@/api/types'

export interface KeyList {
  keys: Ref<ApiKey[]>
  groups: Ref<ApiGroup[]>
  page: Ref<number>
  pages: Ref<number>
  statusFilter: Ref<string>
  loading: Ref<boolean>
  error: Ref<string>
  statusFilterOptions: ComputedRef<{ value: string; label: string }[]>
  load(nextPage?: number): Promise<void>
}

/** Key list, status filter, and paging. Mutations live in `useKeyEditor`. */
export function useKeyList(): KeyList {
  const { t } = useI18n()

  const keys = ref<ApiKey[]>([])
  const groups = ref<ApiGroup[]>([])
  const page = ref(1)
  const pages = ref(1)
  const statusFilter = ref('')
  const loading = ref(true)
  const error = ref('')

  const statusFilterOptions = computed(() => [
    { value: '', label: t('keys.filterAll') },
    { value: 'active', label: t('keys.statusActive') },
    { value: 'inactive', label: t('keys.statusInactive') },
  ])

  async function load(nextPage = page.value): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      const [list, available] = await Promise.all([
        fetchKeys(nextPage, 20, { status: statusFilter.value || undefined }),
        fetchAvailableGroups(),
      ])
      keys.value = list.items || []
      page.value = list.page || nextPage
      pages.value = Math.max(1, list.pages || 1)
      groups.value = available || []
    } catch (err) {
      error.value =
        err instanceof ApiError || err instanceof Error ? err.message : t('common.error')
    } finally {
      loading.value = false
    }
  }

  watch(statusFilter, () => {
    void load(1)
  })

  onMounted(() => {
    void load(1)
  })

  return {
    keys,
    groups,
    page,
    pages,
    statusFilter,
    loading,
    error,
    statusFilterOptions,
    load,
  }
}
