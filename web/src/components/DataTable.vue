<script setup lang="ts">
defineProps<{ label?: string }>()
</script>

<template>
  <div class="table-scroll" :role="label ? 'region' : undefined" :aria-label="label" tabindex="0">
    <table class="table">
      <caption v-if="label" class="visually-hidden">{{ label }}</caption>
      <thead>
        <slot name="head" />
      </thead>
      <tbody>
        <slot />
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.table-scroll {
  max-width: 100%;
  min-width: 0;
  overflow-x: auto;
  overscroll-behavior-x: contain;
}

.table {
  width: 100%;
  border-collapse: collapse;
  text-align: start;
}

.table :deep(:is(th, td)) {
  padding: 0.65rem 0.75rem;
  border-block-end: 1px solid var(--cshell-border);
  vertical-align: top;
}

.table :deep(thead th) {
  border-block-end-color: var(--cshell-rule-strong);
  color: var(--cshell-text-muted);
  font-family: var(--cshell-font-mono);
  font-size: var(--cshell-type-caption);
  font-weight: var(--cshell-weight-medium);
  text-transform: uppercase;
}
</style>
