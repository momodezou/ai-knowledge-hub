<script setup lang="ts">
import { ref } from 'vue'
import type { AdminAuditAction } from '@ai-knowledge-hub/shared'
import { listAuditLogs } from '@/api/modules/admin'
import { actionLabel, formatAdminDate } from './admin-labels'
import { useAdminList } from './use-admin-list'

const actorInput = ref('')
const actionInput = ref<AdminAuditAction | ''>('')
const filters = ref<{ actorId?: string; action?: AdminAuditAction }>({})
const { rows, nextCursor, loading, error, load, retry } = useAdminList((cursor, signal) =>
  listAuditLogs({ ...filters.value, cursor }, signal))

function applyFilters() {
  filters.value = { actorId: actorInput.value.trim() || undefined, action: actionInput.value || undefined }
  void load()
}

void load()
</script>

<template>
  <section class="management-panel">
    <h2>审计日志</h2>
    <form class="management-filters" @submit.prevent="applyFilters">
      <label>操作者 ID <input v-model="actorInput" maxlength="36" /></label>
      <label>操作类型
        <select v-model="actionInput">
          <option value="">全部操作</option>
          <option v-for="(label, action) in actionLabel" :key="action" :value="action">{{ label }}</option>
        </select>
      </label>
      <el-button type="primary" native-type="submit">筛选</el-button>
    </form>
    <p v-if="error" role="alert">{{ error }} <el-button @click="retry">重试</el-button></p>
    <p v-if="loading" role="status">正在加载审计日志…</p>
    <p v-else-if="!error && !rows.length" class="management-empty">暂无符合条件的审计记录。</p>
    <div v-if="rows.length" class="management-table" tabindex="0" role="region" aria-label="审计日志列表">
      <table>
        <thead><tr><th scope="col">时间</th><th scope="col">操作者 ID</th><th scope="col">操作</th><th scope="col">目标用户 ID</th><th scope="col">结果</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td>{{ formatAdminDate(row.createdAt) }}</td><td>{{ row.actorId }}</td><td>{{ actionLabel[row.action] }}</td>
            <td>{{ row.targetId }}</td><td>{{ row.result === 'success' ? '成功' : '无变更' }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="nextCursor"><el-button :loading="loading" @click="load(true)">加载更多</el-button></div>
  </section>
</template>
