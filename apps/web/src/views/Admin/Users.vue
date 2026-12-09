<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import type { AdminUser } from '@ai-knowledge-hub/shared'
import { ElDialog } from 'element-plus'
import { HttpError } from '@/api/http'
import { changeAdminUserStatus, listAdminUsers } from '@/api/modules/admin'
import { useAuthStore } from '@/stores/auth'
import { formatAdminDate } from './admin-labels'
import { useAdminList } from './use-admin-list'

const auth = useAuthStore()
const searchInput = ref('')
const search = ref('')
const { rows, nextCursor, loading, error, load, retry } = useAdminList((cursor, signal) =>
  listAdminUsers({ cursor, search: search.value || undefined }, signal))
const target = ref<AdminUser>()
const saving = ref(false)
const mutationError = ref('')
const feedback = ref('')
const controller = new AbortController()
const nextStatus = computed(() => target.value?.status === 'active' ? 'disabled' : 'active')
const action = computed(() => nextStatus.value === 'disabled' ? '停用账号' : '启用账号')

function applySearch() {
  search.value = searchInput.value.trim()
  void load()
}

function confirm(user: AdminUser) {
  feedback.value = ''
  mutationError.value = ''
  target.value = user
}

function dismiss() {
  if (!saving.value) target.value = undefined
}

function updateDialog(open: boolean) {
  if (!open) dismiss()
}

async function changeStatus() {
  if (!target.value || saving.value) return
  saving.value = true
  mutationError.value = ''
  try {
    const { user, result } = await changeAdminUserStatus(target.value.id, nextStatus.value, controller.signal)
    if (controller.signal.aborted) return
    rows.value = rows.value.map(row => row.id === user.id ? user : row)
    feedback.value = result === 'no_change' ? '账号已处于该状态。' : user.status === 'disabled' ? '账号已停用。' : '账号已启用。'
    target.value = undefined
  } catch (cause) {
    if (!controller.signal.aborted) mutationError.value = cause instanceof HttpError ? cause.message : '暂时无法更新账号，请重试。'
  } finally { saving.value = false }
}

onScopeDispose(() => controller.abort())
void load()
</script>

<template>
  <section class="management-panel">
    <h2>用户管理</h2>
    <form class="management-filters" @submit.prevent="applySearch">
      <label>邮箱 <input v-model="searchInput" type="search" maxlength="254" /></label>
      <el-button type="primary" native-type="submit">搜索</el-button>
    </form>
    <p v-if="feedback" role="status">{{ feedback }}</p>
    <p v-if="error" role="alert">{{ error }} <el-button @click="retry">重试</el-button></p>
    <p v-if="loading" role="status">正在加载用户…</p>
    <p v-else-if="!error && !rows.length" class="management-empty">暂无符合条件的用户。</p>
    <div v-if="rows.length" class="management-table" tabindex="0" role="region" aria-label="用户列表">
      <table>
        <thead><tr><th scope="col">邮箱</th><th scope="col">角色</th><th scope="col">状态</th><th scope="col">创建时间</th><th scope="col">操作</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td>{{ row.email }}</td><td>{{ row.role === 'admin' ? '管理员' : '普通用户' }}</td>
            <td>{{ row.status === 'active' ? '正常' : '已停用' }}</td><td>{{ formatAdminDate(row.createdAt) }}</td>
            <td><el-button :disabled="row.id === auth.user?.id" @click="confirm(row)">{{ row.status === 'active' ? '停用' : '启用' }}</el-button></td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="nextCursor"><el-button :loading="loading" @click="load(true)">加载更多</el-button></div>
    <ElDialog :model-value="!!target" :title="action" :close-on-click-modal="!saving" :close-on-press-escape="!saving"
      :show-close="!saving" class="admin-status-dialog" @update:model-value="updateDialog">
      <p>{{ target?.email }}</p>
      <p>{{ nextStatus === 'disabled' ? '停用后，该账号的所有会话将失效。' : '启用后，该账号需要重新登录。' }}</p>
      <p v-if="mutationError" role="alert">{{ mutationError }}</p>
      <template #footer>
        <el-button :disabled="saving" @click="dismiss">取消</el-button>
        <el-button type="primary" :loading="saving" @click="changeStatus">确认{{ action }}</el-button>
      </template>
    </ElDialog>
  </section>
</template>

<style>
.admin-status-dialog { width: min(29rem, calc(100% - 2rem)); }
</style>
