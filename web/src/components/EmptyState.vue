<script setup lang="ts">
withDefaults(defineProps<{ tone?: 'neutral' | 'danger' }>(), { tone: 'neutral' })
</script>

<template>
  <p class="empty-state" :class="{ 'empty-state--danger': tone === 'danger' }" :role="tone === 'danger' ? 'alert' : 'status'">
    <slot />
  </p>
</template>

<style scoped>
.empty-state {
  margin: 0;
  padding-block: var(--cshell-space-5);
  color: var(--cshell-text-muted);
  text-align: center;
  font-size: var(--cshell-type-small);
}

.empty-state--danger {
  color: var(--cshell-danger);
}
</style>
