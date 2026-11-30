<script setup lang="ts">
import { useId } from 'vue'

withDefaults(defineProps<{
  as?: 'section' | 'div' | 'article' | 'form'
  title?: string
  titleId?: string
  description?: string
}>(), { as: 'section' })

const generatedTitleId = useId()
</script>

<template>
  <component :is="as" class="panel archive-sheet" :aria-labelledby="title ? titleId || generatedTitleId : undefined">
    <header v-if="title || description || $slots.actions" class="panel__head">
      <div v-if="title || description" class="panel__copy">
        <h2 v-if="title" :id="titleId || generatedTitleId" class="panel__title">{{ title }}</h2>
        <p v-if="description" class="panel__description">{{ description }}</p>
      </div>
      <div v-if="$slots.actions" class="panel__actions">
        <slot name="actions" />
      </div>
    </header>
    <slot />
  </component>
</template>

<style scoped>
.panel {
  display: grid;
  gap: var(--cshell-panel-gap);
  min-width: 0;
  padding: var(--cshell-panel-padding);
}

.panel__head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: flex-start;
  gap: var(--cshell-space-3);
  min-width: 0;
}

.panel__copy {
  display: grid;
  gap: var(--cshell-space-1);
  min-width: 0;
  overflow-wrap: anywhere;
}

.panel__title,
.panel__description {
  margin: 0;
}

.panel__description {
  color: var(--cshell-text-muted);
  font-size: var(--cshell-type-small);
}

.panel__actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--cshell-space-2);
  min-width: 0;
}
</style>
