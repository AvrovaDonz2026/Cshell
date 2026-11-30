<script setup lang="ts">
withDefaults(
  defineProps<{
    id?: string
    rows?: number
    placeholder?: string
    disabled?: boolean
    required?: boolean
  }>(),
  {
    rows: 4,
    disabled: false,
    required: false,
  },
)

const model = defineModel<string>({ default: '' })
</script>

<template>
  <textarea
    :id="id"
    v-model="model"
    class="cshell-textarea"
    :rows="rows"
    :placeholder="placeholder"
    :disabled="disabled"
    :required="required"
  />
</template>

<style scoped>
.cshell-textarea {
  width: 100%;
  min-height: 5.5rem;
  padding: var(--cshell-space-3, 0.75rem);
  border-radius: 0;
  border: 1px solid var(--cshell-control-border, #918877);
  background-color: var(--cshell-surface, #f8f6ef);
  color: var(--cshell-text, #15140f);
  resize: vertical;
  font-size: var(--cshell-type-body, 0.9rem);
  line-height: 1.5;
}
</style>
