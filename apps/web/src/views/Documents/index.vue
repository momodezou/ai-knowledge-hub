<script setup lang="ts">
import { ElDialog } from 'element-plus'
import { onScopeDispose, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import type { DocumentMetadata, KnowledgeBase } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { createMarkdown, listDocuments } from '@/api/modules/documents'
import { getKnowledgeBase } from '@/api/modules/knowledge-bases'
import { statusLabel } from './document-status'

const props = defineProps<{ knowledgeBaseId: string }>()
const router = useRouter()
const page = new AbortController()
const base = ref<KnowledgeBase>()
const baseError = ref('')
const baseLoading = ref(false)
const items = ref<DocumentMetadata[]>([])
const searchInput = ref('')
const search = ref('')
const cursor = ref<string | null>(null)
const listLoading = ref(false)
const listError = ref('')
let currentList: AbortController | undefined

const showCreate = ref(false)
const title = ref('')
const creating = ref(false)
const createError = ref('')
const feedback = ref('')
const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })

async function loadBase() {
  if (baseLoading.value) return
  baseLoading.value = true
  baseError.value = ''
  try {
    base.value = await getKnowledgeBase(props.knowledgeBaseId, page.signal)
  } catch (error) {
    if (!page.signal.aborted) baseError.value = error instanceof HttpError ? error.message : '无法读取知识库。'
  } finally {
    baseLoading.value = false
  }
}

async function loadDocuments(append = false) {
  if (append && (listLoading.value || !cursor.value)) return
  currentList?.abort()
  const controller = new AbortController()
  currentList = controller
  if (!append) {
    items.value = []
    cursor.value = null
  }
  listLoading.value = true
  listError.value = ''
  try {
    const result = await listDocuments(props.knowledgeBaseId, {
      search: search.value || undefined, cursor: append ? cursor.value ?? undefined : undefined,
    }, controller.signal)
    if (controller.signal.aborted) return
    const seen = new Set(items.value.map(item => item.id))
    items.value.push(...result.items.filter(item => !seen.has(item.id)))
    cursor.value = result.nextCursor
  } catch (error) {
    if (!controller.signal.aborted) listError.value = error instanceof HttpError ? error.message : '无法读取文档列表。'
  } finally {
    if (currentList === controller) listLoading.value = false
  }
}

watch(search, () => { void loadDocuments() }, { immediate: true })
void loadBase()
onScopeDispose(() => {
  page.abort()
  currentList?.abort()
})

function openCreate() {
  title.value = ''
  createError.value = ''
  feedback.value = ''
  showCreate.value = true
}

async function submitCreate() {
  if (creating.value || !base.value || base.value.archivedAt) return
  const name = title.value.trim()
  if (!name || [...name].length > 200) {
    createError.value = '请输入 1–200 个字符的标题。'
    return
  }
  creating.value = true
  createError.value = ''
  try {
    const document = await createMarkdown(props.knowledgeBaseId, { title: name, content: '' }, page.signal)
    if (page.signal.aborted) return
    showCreate.value = false
    const opened = await router.push({
      name: 'document-editor', params: { knowledgeBaseId: props.knowledgeBaseId, documentId: document.id },
      state: { documentId: document.id, contentVersion: document.contentVersion, documentTaskId: document.taskId },
    }).then(result => !result, () => false)
    if (!opened && !page.signal.aborted) {
      feedback.value = '文档已创建，请从列表打开。'
      void loadBase()
      void loadDocuments()
    }
  } catch (error) {
    if (!page.signal.aborted) {
      createError.value = error instanceof HttpError ? error.message : '创建失败，请重试。'
      if (error instanceof HttpError && error.code === 'KNOWLEDGE_BASE_ARCHIVED') void loadBase()
    }
  } finally {
    creating.value = false
  }
}
</script>

<template>
  <section class="documents" aria-labelledby="documents-title">
    <nav class="breadcrumbs" aria-label="面包屑">
      <RouterLink :to="{ name: 'home' }">知识库</RouterLink><span aria-hidden="true">/</span>
      <span aria-current="page">{{ base?.name ?? '文档' }}</span>
    </nav>
    <p v-if="baseLoading && !base" role="status">正在读取知识库…</p>
    <div v-if="baseError" class="document-state">
      <p role="alert">{{ baseError }}</p><el-button @click="loadBase()">重试</el-button>
    </div>
    <template v-if="base">
      <header class="documents-header">
        <div>
          <h1 id="documents-title">{{ base.name }}</h1>
          <p class="document-meta">{{ base.documentCount }} 篇文档<span v-if="base.archivedAt"> · 已归档，只读</span></p>
        </div>
        <el-button v-if="!base.archivedAt" type="primary" @click="openCreate">新建 Markdown</el-button>
      </header>
      <form class="document-actions search" role="search" @submit.prevent="search = searchInput.trim()">
        <input v-model="searchInput" type="search" aria-label="搜索文档名称" placeholder="搜索文档名称" />
        <el-button native-type="submit">搜索</el-button>
      </form>
      <p v-if="feedback" class="document-meta" role="status">{{ feedback }}</p>
      <div :aria-busy="listLoading">
        <ul v-if="items.length" class="document-list">
          <li v-for="item in items" :key="item.id">
            <RouterLink :to="{ name: 'document-editor', params: { knowledgeBaseId, documentId: item.id } }">
              {{ item.fileName }}
            </RouterLink>
            <span class="document-meta"><time :datetime="item.updatedAt">{{ dateFormat.format(new Date(item.updatedAt)) }}</time>
              · {{ statusLabel[item.status] }}</span>
          </li>
        </ul>
        <p v-if="items.some(item => item.status === 'queued' && !item.indexingAvailable)" class="document-meta queue-note">后台索引将在后续模块接入。</p>
        <el-button v-if="items.some(item => item.indexingAvailable && ['queued', 'processing'].includes(item.status))"
          class="load-more" :disabled="listLoading" @click="loadDocuments()">刷新索引状态</el-button>
        <div v-if="listError" class="document-state">
          <p role="alert">{{ listError }}</p><el-button @click="loadDocuments(items.length > 0)">重试列表</el-button>
        </div>
        <p v-else-if="listLoading && !items.length" class="document-state" role="status">正在加载文档…</p>
        <p v-else-if="!items.length" class="document-state">{{ search ? '没有匹配的文档。' : '还没有文档。' }}</p>
        <el-button v-else-if="cursor" class="load-more" :loading="listLoading" @click="loadDocuments(true)">加载更多</el-button>
      </div>
      <ElDialog v-model="showCreate" title="新建 Markdown 文档" width="min(92vw, 440px)"
        :close-on-click-modal="!creating" :close-on-press-escape="!creating" :show-close="!creating">
        <form class="create-document" :aria-busy="creating" @submit.prevent="submitCreate">
          <label for="document-title-input">标题</label>
          <input id="document-title-input" v-model="title" :disabled="creating" aria-required="true" />
          <p v-if="createError" class="document-error" role="alert">{{ createError }}</p>
          <div class="document-actions">
            <el-button :disabled="creating" @click="showCreate = false">取消</el-button>
            <el-button type="primary" native-type="submit" :loading="creating" :disabled="!!base.archivedAt">创建并编辑</el-button>
          </div>
        </form>
      </ElDialog>
    </template>
  </section>
</template>

<style scoped src="./documents.css"></style>
<style scoped>
.search { margin-block-end: 1rem; }
.search input { width: min(18rem, 70vw); }
.document-list { padding: 0; list-style: none; border: 1px solid var(--color-border); border-radius: 10px; background: white; }
.document-list li { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: 0.35rem 1rem; padding: 0.85rem 1rem; }
.document-list li + li { border-block-start: 1px solid var(--color-border); }
.document-list a { overflow-wrap: anywhere; font-weight: 650; }
.queue-note, .load-more { margin-block-start: 1rem; }
.create-document { display: grid; gap: 0.65rem; }
.create-document .document-actions { justify-content: flex-end; }
</style>
