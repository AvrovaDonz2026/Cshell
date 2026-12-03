<script setup lang="ts">
import { RouterLink } from 'vue-router'
import { useI18n } from 'vue-i18n'
import AuthSplit from '@/components/AuthSplit.vue'
const { t } = useI18n()
</script>
<template>
  <AuthSplit>
    <div class="auth-card">
      <h1 class="auth-title">{{ t('auth.emailVerifyTitle') }}</h1>
      <p class="auth-caption" role="status">{{ t('auth.verifyRegistrationStep') }}</p>
      <RouterLink class="auth-link" :to="{ name: 'register' }">{{ t('auth.toRegister') }}</RouterLink>
    </div>
  </AuthSplit>
</template>
