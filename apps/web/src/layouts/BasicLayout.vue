<script setup lang="ts">
import { ref } from 'vue'
import { HttpError } from '@/api/http'
import BrandLink from '@/components/BrandLink.vue'
import { useAuthStore } from '@/stores/auth'

const auth = useAuthStore()
const exiting = ref(false)
const logoutError = ref('')

async function logout() {
  if (exiting.value) return
  exiting.value = true
  logoutError.value = ''
  try {
    await auth.logout()
  } catch (error) {
    logoutError.value = error instanceof HttpError && error.code === 'INVALID_CSRF_TOKEN'
      ? '会话校验失败，请刷新页面后重试。'
      : '暂时无法退出，请稍后重试。'
  } finally {
    exiting.value = false
  }
}
</script>

<template>
  <el-container class="shell" direction="vertical">
    <el-header class="site-header">
      <div class="frame">
        <BrandLink />
        <div class="account">
          <span class="account-email" :title="auth.user?.email">{{ auth.user?.email }}</span>
          <el-button class="logout" :loading="exiting" @click="logout">退出登录</el-button>
        </div>
      </div>
    </el-header>
    <el-main class="content frame">
      <p v-if="logoutError" class="logout-error" role="alert">{{ logoutError }}</p>
      <RouterView />
    </el-main>
  </el-container>
</template>

<style scoped lang="scss">
.shell {
  min-height: 100vh;
  background: #f7f8f2;
}

.frame {
  width: min(100%, var(--content-width));
  margin-inline: auto;
  padding-inline: clamp(1.25rem, 5vw, 3rem);
}

.site-header {
  display: flex;
  align-items: center;
  min-height: 70px;
  padding: 0;
  border-block-end: 1px solid var(--color-border);
  background: var(--color-surface);
}

.site-header .frame, .account {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.85rem;
  min-width: 0;
}

.account-email {
  overflow: hidden;
  color: var(--color-muted);
  font-size: 0.85rem;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.logout {
  margin: 0;
  border-radius: 7px;
  color: var(--color-text);
}

.logout-error {
  margin-block-end: 1.25rem;
  color: #962f26;
}

.content {
  padding-block: clamp(2.5rem, 7vw, 5.75rem);
}

@media (max-width: 520px) {
  .site-header {
    height: auto;
    padding-block: 0.75rem;
  }

  .site-header .frame { flex-wrap: wrap; }
  .account { width: 100%; justify-content: space-between; }
}
</style>
