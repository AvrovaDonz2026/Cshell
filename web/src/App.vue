<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RouterView, useRoute, useRouter } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { useSettingsStore } from '@/stores/settings'
import { useThemeStore } from '@/stores/theme'

const auth = useAuthStore()
const settings = useSettingsStore()
const theme = useThemeStore()
const route = useRoute()
const router = useRouter()

function syncPortalClass(): void {
  if (typeof document === 'undefined') return
  const isAdmin = auth.isAuthenticated && auth.isAdmin
  document.body.classList.toggle('cshell-user-portals', !isAdmin)
  document.body.dataset.theme = theme.mode
}

syncPortalClass()

onMounted(() => {
  if (!auth.hydrated) auth.hydrate()
  void settings.loadPublic()
  theme.applyDom()
  syncPortalClass()
})

watch([() => route.name, () => auth.isAuthenticated, () => auth.isAdmin, () => theme.mode], syncPortalClass)

// Leave a protected view when another tab logs out or relogs in (the storage
// event fires before this tab re-renders): the shell must not keep showing
// the previous account's data. Logout navigates to login; a switch to a
// different live session lands on the workspace fresh (guest routes bounce
// authenticated users back to the dashboard, which now mounts with the new
// session). Admin handoff keeps its existing window.location redirect.
const renderedSessionId = ref<string | null>(auth.sessionId)
const routeIsProtected = computed(() => route.meta.requiresAuth === true)
watch(
  () => auth.sessionId,
  (latest) => {
    if (latest === renderedSessionId.value) return
    const previousSession = renderedSessionId.value
    renderedSessionId.value = latest
    if (!routeIsProtected.value || previousSession == null) return
    if (latest == null) {
      void router.replace({ name: 'login', query: { redirect: route.fullPath } })
    } else if (!auth.isAuthenticated) {
      void router.replace({ name: 'login' })
    } else {
      void router.replace({ name: 'dashboard' })
    }
  },
)

onBeforeUnmount(() => {
  document.body.classList.remove('cshell-user-portals')
  delete document.body.dataset.theme
})
</script>

<template>
  <RouterView v-slot="{ Component }">
    <template v-if="Component && (!routeIsProtected || auth.isAuthenticated)">
      <component
        :is="Component"
        :key="routeIsProtected ? (auth.sessionId ?? 'anonymous') : 'public'"
      />
    </template>
  </RouterView>
</template>
