<script setup lang="ts">
import { computed, onScopeDispose, ref } from 'vue'
import type { StatisticsActivity, StatisticsOverview } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { getActivity, getOverview } from '@/api/modules/statistics'
import { statusLabel } from '@/views/Documents/document-status'
import EChart from './EChart.vue'
import { activityOption, statusOption } from './chart-options'
import '../management.css'

const overview = ref<StatisticsOverview>()
const series = ref<StatisticsActivity>()
const from = ref('')
const to = ref('')
const overviewLoading = ref(false)
const activityLoading = ref(false)
const overviewError = ref('')
const activityError = ref('')
const overviewRequest = new AbortController()
let activityRequest: AbortController | undefined

const questions = computed(() => activityOption(series.value?.items ?? [], 'line'))
const documents = computed(() => activityOption(series.value?.items ?? [], 'bar'))
const statuses = computed(() => overview.value ? statusOption(overview.value.documentStatusCounts) : undefined)
const hasQuestions = computed(() => series.value?.items.some(item => item.questionCount > 0))
const hasDocuments = computed(() => series.value?.items.some(item => item.newDocumentCount > 0))

async function loadOverview() {
  if (overviewLoading.value) return
  overviewLoading.value = true
  overviewError.value = ''
  try { overview.value = await getOverview(overviewRequest.signal) }
  catch { if (!overviewRequest.signal.aborted) overviewError.value = '无法加载统计概览。' }
  finally { overviewLoading.value = false }
}

async function loadActivity() {
  if (!!from.value !== !!to.value || (from.value && from.value > to.value)) {
    activityError.value = '请选择完整且有效的日期范围。'
    return
  }
  activityRequest?.abort()
  const request = new AbortController()
  activityRequest = request
  activityLoading.value = true
  activityError.value = ''
  try {
    const data = await getActivity(request.signal, from.value ? { from: from.value, to: to.value } : undefined)
    if (request.signal.aborted) return
    series.value = data
    from.value = data.from
    to.value = data.to
  } catch (error) {
    if (!request.signal.aborted) activityError.value = error instanceof HttpError && error.status === 400
      ? '日期范围最多为 90 天，结束日期不能晚于今天。' : '无法加载每日趋势。'
  } finally {
    if (activityRequest === request) activityLoading.value = false
  }
}

onScopeDispose(() => { overviewRequest.abort(); activityRequest?.abort() })
void loadOverview()
void loadActivity()
</script>

<template>
  <section class="management-page" aria-labelledby="statistics-title">
    <h1 id="statistics-title">学习统计</h1>
    <p v-if="overviewLoading" role="status">正在加载统计概览…</p>
    <p v-else-if="overviewError" role="alert">{{ overviewError }} <el-button @click="loadOverview">重试</el-button></p>
    <template v-else-if="overview">
      <dl class="management-metrics">
        <div><dt>知识库</dt><dd>{{ overview.knowledgeBaseCount }}</dd></div>
        <div><dt>文档</dt><dd>{{ overview.documentCount }}</dd></div>
        <div><dt>累计提问</dt><dd>{{ overview.questionCount }}</dd></div>
      </dl>
      <section class="management-panel">
        <h2>文档状态</h2>
        <EChart v-if="overview.documentCount && statuses" label="文档状态分布" :option="statuses" />
        <p v-else class="management-empty">暂无文档。</p>
        <dl class="management-counts">
          <div v-for="(label, status) in statusLabel" :key="status">
            <dt>{{ label }}</dt><dd>{{ overview.documentStatusCounts[status] }}</dd>
          </div>
        </dl>
      </section>
    </template>
    <section class="management-panel" aria-labelledby="activity-title">
      <h2 id="activity-title">每日趋势</h2>
      <form class="management-filters" @submit.prevent="loadActivity">
        <label>开始日期 <input v-model="from" type="date" /></label>
        <label>结束日期 <input v-model="to" type="date" /></label>
        <el-button type="primary" native-type="submit" :loading="activityLoading">查询</el-button>
      </form>
      <p class="management-muted">按北京时间（Asia/Shanghai）统计。</p>
      <p v-if="activityLoading" role="status">正在加载趋势…</p>
      <p v-else-if="activityError" role="alert">{{ activityError }} <el-button @click="loadActivity">重试</el-button></p>
      <div v-else-if="series" class="management-charts">
        <section>
          <h3>每日提问</h3>
          <EChart v-if="hasQuestions" label="每日提问折线图" :option="questions" />
          <p v-else class="management-empty">该时段暂无提问。</p>
        </section>
        <section>
          <h3>每日新增文档</h3>
          <EChart v-if="hasDocuments" label="每日新增文档柱状图" :option="documents" />
          <p v-else class="management-empty">该时段暂无新增文档。</p>
        </section>
      </div>
    </section>
  </section>
</template>
