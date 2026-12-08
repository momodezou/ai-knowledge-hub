<script setup lang="ts">
import { watch } from 'vue'
import { RouterView, useRoute, useRouter } from 'vue-router'
import AuthFrame from '@/layouts/AuthFrame.vue'
import { returnToApp } from '@/router/return-to-app'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const route = useRoute()
const router = useRouter()

watch([() => auth.status, () => route.fullPath, () => auth.user?.role], ([status, , role]) => {
  if (status === 'anonymous' && route.meta.requiresAuth) {
    void router.replace({ name: 'login', query: { redirect: route.fullPath } })
  } else if (status === 'authenticated' && route.meta.requiresAdmin && role !== 'admin') {
    void router.replace({ name: 'forbidden' })
  } else if (status === 'authenticated' && route.meta.guestOnly) {
    void router.replace(returnToApp(router, route.query.redirect))
  }
}, { immediate: true })
</script>

<template>
  <AuthFrame v-if="auth.status === 'unknown' || auth.status === 'checking' || auth.status === 'unavailable'">
    <section class="session-state" aria-live="polite">
      <template v-if="auth.status === 'unavailable'">
        <h1>认证服务暂不可用</h1>
        <p>暂时无法确认登录状态，请稍后重试。</p>
        <el-button type="primary" @click="auth.retrySession()">重试</el-button>
      </template>
      <p v-else role="status">正在检查登录状态…</p>
    </section>
  </AuthFrame>
  <RouterView v-else-if="!route.meta.requiresAuth || auth.status === 'authenticated'" :key="route.name" />
</template>

<style scoped>
.session-state h1 {
  font-size: 2rem;
  line-height: 1.3;
}

.session-state p {
  margin-block: 0.8rem 1.5rem;
  color: var(--color-muted);
}
</style>
