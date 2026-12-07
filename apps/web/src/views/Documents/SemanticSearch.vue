<script setup lang="ts">
import { ref, watch } from 'vue'
import type { DocumentSearchHit } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { searchKnowledgeBase } from '@/api/modules/knowledge-bases'

const props = defineProps<{ knowledgeBaseId: string }>()
const input = ref('')
const results = ref<DocumentSearchHit[]>()
const loading = ref(false)
const error = ref('')
let scope: AbortController

watch(() => props.knowledgeBaseId, (_, __, onCleanup) => {
  const controller = new AbortController()
  scope = controller
  input.value = ''
  results.value = undefined
  loading.value = false
  error.value = ''
  onCleanup(() => controller.abort())
}, { immediate: true, flush: 'sync' })

async function search() {
  if (loading.value) return
  const query = input.value.trim()
  error.value = ''
  results.value = undefined
  if (!query || [...query].length > 500) {
    error.value = '请输入 1–500 个字符的问题。'
    return
  }
  const { signal } = scope
  loading.value = true
  try {
    const response = await searchKnowledgeBase(props.knowledgeBaseId, { query }, signal)
    if (!signal.aborted) results.value = response.items
  } catch (cause) {
    if (!signal.aborted) error.value = cause instanceof HttpError ? cause.message : '语义搜索失败，请重试。'
  } finally {
    if (!signal.aborted) loading.value = false
  }
}
</script>

<template>
  <section class="semantic-search" aria-labelledby="semantic-search-title">
    <h2 id="semantic-search-title">语义搜索</h2>
    <form class="document-actions" :aria-busy="loading" @submit.prevent="search">
      <input v-model="input" type="text" aria-label="输入问题" placeholder="输入问题，查找相关片段" />
      <el-button native-type="submit" :loading="loading" :disabled="loading">查找片段</el-button>
    </form>
    <p v-if="loading" role="status">正在查找片段…</p>
    <p v-if="error" class="document-error" role="alert">{{ error }}</p>
    <p v-if="results?.length === 0" role="status">没有可检索的片段。</p>
    <ul v-else-if="results?.length" class="search-hits">
      <li v-for="hit in results" :key="hit.chunkId">
        <RouterLink :to="{ name: 'document-editor', params: { knowledgeBaseId, documentId: hit.documentId } }">
          {{ hit.documentTitle }}
        </RouterLink>
        <span class="document-meta">余弦相似度 {{ hit.similarity.toFixed(3) }}</span>
        <p>{{ hit.content }}</p>
      </li>
    </ul>
  </section>
</template>

<style scoped src="./documents.css"></style>
<style scoped>
.semantic-search { margin-block: 1rem; padding: 1rem; background: white; border: 1px solid var(--color-border); border-radius: 10px; }
.semantic-search h2 { margin: 0 0 0.65rem; font-size: 1.05rem; }
.semantic-search input { flex: 1; min-width: 12rem; }
.search-hits { padding: 0; margin-block-end: 0; list-style: none; }
.search-hits li { display: grid; gap: 0.3rem; padding-block: 0.75rem; border-block-start: 1px solid var(--color-border); }
.search-hits a { font-weight: 650; overflow-wrap: anywhere; }
.search-hits p { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
