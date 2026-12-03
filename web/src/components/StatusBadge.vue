<script setup lang="ts">
withDefaults(defineProps<{
  tone?: 'neutral' | 'success' | 'warning' | 'danger'
}>(), { tone: 'neutral' })
</script>

<template>
  <span class="status-badge" :class="`status-badge--${tone}`"><slot /></span>
</template>

<style scoped>
.status-badge {
  display: inline-block;
  width: fit-content;
  max-width: 100%;
  padding: 0.12rem 0.45rem;
  overflow-wrap: anywhere;
  border: 1px solid var(--cshell-border-strong);
  background-color: var(--cshell-surface-muted);
  color: var(--cshell-text-secondary);
  font-family: var(--cshell-font-mono);
  font-size: var(--cshell-type-caption);
  line-height: var(--cshell-leading-caption);
}

.status-badge--success { color: var(--cshell-moss); }
.status-badge--warning { color: var(--cshell-warning); }
.status-badge--danger { color: var(--cshell-danger); }
</style>
