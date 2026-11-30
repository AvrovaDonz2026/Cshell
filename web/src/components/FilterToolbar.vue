<template>
  <div class="filter-toolbar"><slot /></div>
</template>

<style scoped>
.filter-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: var(--cshell-space-3);
  min-width: 0;
}

.filter-toolbar > :slotted(*) {
  min-width: 0;
  max-width: 100%;
}
</style>
