<script setup lang="ts">
withDefaults(
  defineProps<{
    id?: string
    type?: string
    placeholder?: string
    autocomplete?: string
    disabled?: boolean
    required?: boolean
  }>(),
  {
    type: 'text',
    disabled: false,
    required: false,
  },
)

const model = defineModel<string>({ default: '' })
</script>

<template>
  <input
    :id="id"
    v-model="model"
    class="cshell-input"
    :type="type"
    :placeholder="placeholder"
    :autocomplete="autocomplete"
    :disabled="disabled"
    :required="required"
  >
</template>

<style scoped>
.cshell-input {
  width: 100%;
  min-height: var(--cshell-control-height, 44px);
  padding: 0 var(--cshell-space-3, 0.75rem);
  border-radius: 0;
  border: 1px solid var(--cshell-control-border, #918877);
  background-color: var(--cshell-surface, #f8f6ef);
  color: var(--cshell-text, #15140f);
  font-size: var(--cshell-type-body, 0.9rem);
  line-height: 1.25;
}
</style>
