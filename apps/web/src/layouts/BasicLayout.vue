<script setup lang="ts">
import { provide, ref, shallowRef } from 'vue'
import { HttpError } from '@/api/http'
import BrandLink from '@/components/BrandLink.vue'
import { useAuthStore } from '@/stores/auth'
import { confirmWorkspaceLeave } from './workspace-navigation'

const auth = useAuthStore()
const exiting = ref(false)
const logoutError = ref('')
const confirmLeave = shallowRef<() => boolean>()
provide(confirmWorkspaceLeave, confirmLeave)

async function logout() {
  if (exiting.value || confirmLeave.value?.() === false) return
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
    <div class="workspace frame">
      <aside class="sidebar">
        <nav aria-label="工作区">
          <RouterLink class="library-link" :class="{ selected: $route.path.startsWith('/app/knowledge-bases/') }" :to="{ name: 'home' }">
            <span class="nav-icon" aria-hidden="true"></span>
            知识库
          </RouterLink>
          <RouterLink class="workspace-link" :to="{ name: 'statistics' }">数据统计</RouterLink>
          <RouterLink v-if="auth.user?.role === 'admin'" class="workspace-link" :class="{ selected: $route.meta.requiresAdmin }" :to="{ name: 'admin' }">管理后台</RouterLink>
        </nav>
      </aside>
      <el-main class="content">
        <p v-if="logoutError" class="logout-error" role="alert">{{ logoutError }}</p>
        <RouterView v-slot="{ Component, route }">
          <component :is="Component" :key="`${auth.user?.id}:${route.path}`" />
        </RouterView>
      </el-main>
    </div>
  </el-container>
</template>

<style scoped lang="scss">
.shell {
  min-height: 100vh;
  background: #f7f8f4;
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
  min-width: 0;
  padding: 0 0 3rem;
}

.workspace {
  display: grid;
  flex: 1;
  grid-template-columns: 10rem minmax(0, 1fr);
  gap: clamp(1.5rem, 4vw, 3.5rem);
  padding-block-start: clamp(1.5rem, 4vw, 3rem);
}

.sidebar nav {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.library-link, .workspace-link {
  display: flex;
  align-items: center;
  gap: 0.7rem;
  padding: 0.7rem 0.85rem;
  border-radius: 8px;
  color: #214934;
  font-size: 0.94rem;
  font-weight: 650;
  text-decoration: none;
}

.sidebar a:hover,
.sidebar a.router-link-exact-active,
.sidebar a.selected {
  background: #e4eee4;
}

.nav-icon {
  width: 15px;
  height: 17px;
  border: 1.5px solid currentColor;
  border-radius: 3px;
  background: linear-gradient(90deg, transparent 3px, currentColor 3px 4px, transparent 4px);
}

@media (max-width: 680px) {
  .workspace {
    grid-template-columns: minmax(0, 1fr);
    align-content: start;
    gap: 1.3rem;
  }

  .sidebar nav { flex-flow: row wrap; }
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
