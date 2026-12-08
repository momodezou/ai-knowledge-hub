<script setup lang="ts">
import { listFailedTasks } from '@/api/modules/admin'
import { formatAdminDate, taskTypeLabel } from './admin-labels'
import { useAdminList } from './use-admin-list'

const { rows, nextCursor, loading, error, load, retry } = useAdminList((cursor, signal) => listFailedTasks({ cursor }, signal))
void load()
</script>

<template>
  <section class="management-panel">
    <h2>失败任务</h2>
    <p v-if="error" role="alert">{{ error }} <el-button @click="retry">重试</el-button></p>
    <p v-if="loading" role="status">正在加载失败任务…</p>
    <p v-else-if="!error && !rows.length" class="management-empty">暂无失败任务。</p>
    <div v-if="rows.length" class="management-table" tabindex="0" role="region" aria-label="失败任务列表">
      <table>
        <thead><tr><th scope="col">任务 ID</th><th scope="col">类型</th><th scope="col">资源</th><th scope="col">状态</th><th scope="col">错误码</th><th scope="col">创建时间</th><th scope="col">更新时间</th></tr></thead>
        <tbody>
          <tr v-for="row in rows" :key="row.id">
            <td>{{ row.id }}</td><td>{{ taskTypeLabel[row.type] }}</td>
            <td>{{ row.resourceId }} · 版本 {{ row.resourceVersion }}</td><td>失败</td><td>{{ row.errorCode ?? '—' }}</td>
            <td>{{ formatAdminDate(row.createdAt) }}</td><td>{{ formatAdminDate(row.updatedAt) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div v-if="nextCursor"><el-button :loading="loading" @click="load(true)">加载更多</el-button></div>
  </section>
</template>
