<script setup lang="ts">
import { onScopeDispose, ref } from 'vue'
import type { AdminStatistics } from '@ai-knowledge-hub/shared'
import { getAdminStatistics } from '@/api/modules/admin'
import { statusLabel } from '@/views/Documents/document-status'
import { taskStatusLabel } from './admin-labels'

const data = ref<AdminStatistics>()
const loading = ref(false)
const error = ref('')
const controller = new AbortController()

async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try { data.value = await getAdminStatistics(controller.signal) }
  catch { if (!controller.signal.aborted) error.value = '无法加载系统摘要。' }
  finally { loading.value = false }
}
onScopeDispose(() => controller.abort())
void load()
</script>

<template>
  <section class="management-page">
    <h2>系统摘要</h2>
    <p v-if="loading" role="status">正在加载系统摘要…</p>
    <p v-else-if="error" role="alert">{{ error }} <el-button @click="load">重试</el-button></p>
    <template v-else-if="data">
      <dl class="management-metrics">
        <div><dt>用户总数</dt><dd>{{ data.userCount }}</dd></div>
        <div><dt>正常账号</dt><dd>{{ data.activeUserCount }}</dd></div>
        <div><dt>已停用账号</dt><dd>{{ data.disabledUserCount }}</dd></div>
        <div><dt>知识库</dt><dd>{{ data.knowledgeBaseCount }}</dd></div>
        <div><dt>文档</dt><dd>{{ data.documentCount }}</dd></div>
        <div><dt>失败任务</dt><dd>{{ data.failedTaskCount }}</dd></div>
      </dl>
      <section class="management-panel">
        <h3>文档状态分布</h3>
        <dl class="management-counts">
          <div v-for="(label, status) in statusLabel" :key="status">
            <dt>{{ label }}</dt><dd>{{ data.documentStatusCounts[status] }}</dd>
          </div>
        </dl>
      </section>
      <section class="management-panel">
        <h3>任务状态分布</h3>
        <dl class="management-counts">
          <div v-for="(label, status) in taskStatusLabel" :key="status">
            <dt>{{ label }}</dt><dd>{{ data.taskStatusCounts[status] }}</dd>
          </div>
        </dl>
      </section>
    </template>
  </section>
</template>
