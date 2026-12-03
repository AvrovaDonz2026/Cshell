<script setup lang="ts">
withDefaults(
  defineProps<{
    type?: 'button' | 'submit' | 'reset'
    variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
    size?: 'default' | 'auth'
    disabled?: boolean
    block?: boolean
  }>(),
  {
    type: 'button',
    variant: 'primary',
    size: 'default',
    disabled: false,
    block: false,
  },
)
</script>

<template>
  <button
    class="cshell-btn"
    :class="[`cshell-btn--${variant}`, `cshell-btn--${size}`, { 'cshell-btn--block': block }]"
    :type="type"
    :disabled="disabled"
  >
    <slot />
  </button>
</template>

<style scoped>
.cshell-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: var(--cshell-control-height, 44px);
  padding: 0.45rem var(--cshell-space-4, 1rem);
  border: 1px solid transparent;
  border-radius: 0;
  cursor: pointer;
  font-size: var(--cshell-type-small, 0.84rem);
  line-height: 1.25;
  font-weight: var(--cshell-weight-medium, 500);
  text-align: center;
  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease;
}

.cshell-btn--auth {
  min-height: var(--cshell-control-height-auth, 48px);
}

.cshell-btn:disabled {
  opacity: 0.55;
  cursor: not-allowed;
}

.cshell-btn--block {
  width: 100%;
}

.cshell-btn--primary {
  background-color: var(--cshell-text, #15140f);
  border-color: var(--cshell-text, #15140f);
  color: var(--cshell-surface, #f8f6ef);
}

.cshell-btn--primary:hover:not(:disabled) {
  background-color: var(--cshell-accent-hover, #a54a2a);
  border-color: var(--cshell-accent-hover, #a54a2a);
}

.cshell-btn--secondary {
  background-color: var(--cshell-surface, #f8f6ef);
  border-color: var(--cshell-control-border, #918877);
  color: var(--cshell-text, #15140f);
}

.cshell-btn--secondary:hover:not(:disabled) {
  background-color: var(--cshell-surface-muted, #eeeae0);
  border-color: var(--cshell-text, #15140f);
}

.cshell-btn--ghost {
  background: transparent;
  color: var(--cshell-text-secondary, #3d3931);
}

.cshell-btn--ghost:hover:not(:disabled) {
  color: var(--cshell-text, #15140f);
  text-decoration: underline;
  text-underline-offset: 0.2em;
}

.cshell-btn--danger {
  background-color: var(--cshell-danger, #9c3a24);
  border-color: var(--cshell-danger, #9c3a24);
  color: var(--cshell-surface, #f8f6ef);
}

.cshell-btn--danger:hover:not(:disabled) {
  text-decoration: underline;
  text-underline-offset: 0.2em;
}
</style>
