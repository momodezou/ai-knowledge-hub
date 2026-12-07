<script setup lang="ts">
import { ElDialog } from 'element-plus'
import { computed, inject, onScopeDispose, ref, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate, useRouter } from 'vue-router'
import type { KnowledgeBase, MarkdownContentResponse } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { deleteDocument, getMarkdown, retryDocumentIndex, saveMarkdown } from '@/api/modules/documents'
import { getKnowledgeBase } from '@/api/modules/knowledge-bases'
import { confirmWorkspaceLeave } from '@/layouts/workspace-navigation'
import MarkdownPreview from './MarkdownPreview.vue'
import { statusLabel } from './document-status'
import { useDocumentTask } from './use-document-task'

const props = defineProps<{ knowledgeBaseId: string; documentId: string }>()
const router = useRouter()
const page = new AbortController()
const base = ref<KnowledgeBase>()
const document = ref<MarkdownContentResponse>()
const draft = ref('')
const loading = ref(false)
const loadError = ref('')
const saving = ref(false)
const saveError = ref('')
const feedback = ref('')
const conflict = ref(false)
const latest = ref<MarkdownContentResponse>()
const checkingLatest = ref(false)
const latestError = ref('')
const showDelete = ref(false)
const deleting = ref(false)
const deleted = ref(false)
const deleteError = ref('')
const retrying = ref(false)
const retryError = ref('')
const archived = ref(false)
const modes = [{ key: 'source', label: '原文' }, { key: 'split', label: '分屏' }, { key: 'preview', label: '预览' }] as const
const mode = ref<typeof modes[number]['key']>('split')
const dirty = computed(() => !!document.value && !deleted.value && draft.value !== document.value.content)
const readOnly = computed(() => archived.value || document.value?.sourceType !== 'markdown_editor')
const busy = computed(() => saving.value || deleting.value || retrying.value)
const listRoute = { name: 'documents', params: { knowledgeBaseId: props.knowledgeBaseId } }
const task = useDocumentTask(() => deleted.value ? undefined : document.value, entry => {
  if (document.value?.id === entry.id && document.value.contentVersion === entry.contentVersion) {
    document.value = {
      ...document.value, status: entry.status, indexedVersion: entry.indexedVersion, errorCode: entry.errorCode,
      indexingAvailable: entry.indexingAvailable, hasSearchableContent: entry.hasSearchableContent, updatedAt: entry.updatedAt,
    }
  }
})

function message(error: unknown, fallback: string) {
  return error instanceof HttpError ? error.message : fallback
}

async function readDocument() {
  const entry = await getMarkdown(props.documentId, page.signal)
  if (entry.knowledgeBaseId !== props.knowledgeBaseId) throw new Error('Document belongs to another knowledge base.')
  return entry
}

async function load() {
  if (loading.value) return
  loading.value = true
  loadError.value = ''
  try {
    const [library, entry] = await Promise.all([getKnowledgeBase(props.knowledgeBaseId, page.signal), readDocument()])
    if (page.signal.aborted) return
    base.value = library
    archived.value = !!library.archivedAt
    const navigation = router.options.history.state
    document.value = {
      ...entry,
      taskId: entry.taskId ?? (navigation.documentId === entry.id && navigation.contentVersion === entry.contentVersion &&
        typeof navigation.documentTaskId === 'string' ? navigation.documentTaskId : undefined),
    }
    draft.value = entry.content
    if (readOnly.value) mode.value = 'preview'
  } catch (error) {
    if (!page.signal.aborted) loadError.value = message(error, '无法读取该知识库中的文档。')
  } finally {
    loading.value = false
  }
}

async function save() {
  if (!document.value || readOnly.value || busy.value || !dirty.value || conflict.value) return
  const content = draft.value
  if (new TextEncoder().encode(content).length > 512 * 1024) {
    saveError.value = 'Markdown 正文最多 512 KiB。'
    return
  }
  saving.value = true
  feedback.value = ''
  saveError.value = ''
  try {
    const input = { content, expectedContentVersion: document.value.contentVersion }
    const saved = await saveMarkdown(props.documentId, input, page.signal)
    if (page.signal.aborted) return
    document.value = { ...saved, content }
    feedback.value = `已保存版本 ${saved.contentVersion}。`
  } catch (error) {
    if (page.signal.aborted) return
    if (error instanceof HttpError && error.code === 'DOCUMENT_VERSION_CONFLICT') {
      conflict.value = true
    } else {
      saveError.value = message(error, '保存失败，请重试。')
      if (error instanceof HttpError && error.code === 'KNOWLEDGE_BASE_ARCHIVED') archived.value = true
    }
  } finally {
    saving.value = false
  }
}

async function checkLatest() {
  if (checkingLatest.value) return
  checkingLatest.value = true
  latestError.value = ''
  try {
    latest.value = await readDocument()
  } catch (error) {
    if (!page.signal.aborted) latestError.value = message(error, '读取服务器版本失败，请重试。')
  } finally {
    checkingLatest.value = false
  }
}

function useLatest(keepDraft: boolean) {
  if (!latest.value) return
  if (!keepDraft && dirty.value && !window.confirm('确定用服务器正文替换未保存的草稿吗？')) return
  document.value = latest.value
  if (!keepDraft) draft.value = latest.value.content
  latest.value = undefined
  conflict.value = false
  latestError.value = ''
}

async function remove() {
  if (!document.value || archived.value || busy.value) return
  deleting.value = true
  deleteError.value = ''
  try {
    await deleteDocument(props.documentId, page.signal)
    if (page.signal.aborted) return
    deleted.value = true
    showDelete.value = false
    await router.replace(listRoute)
  } catch (error) {
    if (!page.signal.aborted) {
      deleteError.value = message(error, '删除失败，请重试。')
      if (error instanceof HttpError && error.code === 'KNOWLEDGE_BASE_ARCHIVED') archived.value = true
    }
  } finally {
    deleting.value = false
  }
}

async function retryIndex() {
  const current = document.value
  if (!current || current.status !== 'failed' || archived.value || busy.value || !current.indexingAvailable) return
  retrying.value = true
  retryError.value = ''
  try {
    const { taskId } = await retryDocumentIndex(current.id, page.signal)
    if (!page.signal.aborted) {
      document.value = { ...current, taskId, status: 'queued', errorCode: null }
    }
  } catch (error) {
    if (!page.signal.aborted) retryError.value = message(error, '无法重新索引，请重试。')
  } finally {
    retrying.value = false
  }
}

function allowLeave() {
  return !dirty.value || window.confirm('有尚未保存的修改。确定离开并放弃这些修改吗？')
}

function beforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault()
  event.returnValue = true
}

const workspaceLeave = inject(confirmWorkspaceLeave, undefined)
if (workspaceLeave) workspaceLeave.value = allowLeave
onBeforeRouteLeave(allowLeave)
onBeforeRouteUpdate((to, from) => to.path === from.path || allowLeave())
watch(dirty, value => {
  if (value) window.addEventListener('beforeunload', beforeUnload)
  else window.removeEventListener('beforeunload', beforeUnload)
}, { flush: 'sync' })
onScopeDispose(() => {
  page.abort()
  window.removeEventListener('beforeunload', beforeUnload)
  if (workspaceLeave?.value === allowLeave) workspaceLeave.value = undefined
})
void load()
</script>

<template>
  <section class="documents" aria-labelledby="editor-title">
    <nav class="breadcrumbs" aria-label="面包屑">
      <RouterLink :to="{ name: 'home' }">知识库</RouterLink><span aria-hidden="true">/</span>
      <RouterLink :to="listRoute">{{ base?.name ?? '文档列表' }}</RouterLink><span aria-hidden="true">/</span>
      <span aria-current="page">{{ document?.fileName ?? '文档' }}</span>
    </nav>
    <p v-if="loading" role="status">正在读取文档…</p>
    <div v-if="loadError" class="document-state">
      <p role="alert">{{ loadError }}</p><el-button @click="load()">重试</el-button>
    </div>
    <p v-if="deleted" role="status">文档已删除。</p>
    <template v-if="document && !deleted">
      <header class="documents-header">
        <div>
          <h1 id="editor-title">{{ document.fileName }}</h1>
          <p class="document-meta">版本 {{ document.contentVersion }} · {{ statusLabel[document.status] }}
            <span v-if="archived"> · 知识库已归档，只读</span>
          </p>
          <p v-if="['queued', 'failed'].includes(document.status) && !document.indexingAvailable" class="document-meta">后台索引暂不可用。</p>
          <p v-if="document.status === 'ready' && !document.content.trim()" class="document-meta">无可检索内容。</p>
          <p v-if="document.errorCode === 'DOCUMENT_INDEX_LIMIT_EXCEEDED'" class="document-error" role="status">
            正文或标题超出索引长度限制，请缩短或拆分文档。
          </p>
          <p v-else-if="task?.status === 'failed' || document.status === 'failed'" class="document-error" role="status">
            索引任务失败，正文仍可查看和编辑。
          </p>
        </div>
        <div v-if="!archived" class="document-actions">
          <el-button v-if="document.status === 'failed'" :loading="retrying" :disabled="busy || !document.indexingAvailable"
            @click="retryIndex">重新索引</el-button>
          <el-button :disabled="busy" @click="deleteError = ''; showDelete = true">删除文档</el-button>
          <el-button v-if="!readOnly" type="primary" :loading="saving" :disabled="!dirty || busy || conflict" @click="save">保存</el-button>
        </div>
      </header>
      <p v-if="dirty" class="document-meta save-state">有未保存的修改</p>
      <p v-if="feedback" class="save-state" role="status">{{ feedback }}</p>
      <p v-if="saveError" class="document-error save-state" role="alert">{{ saveError }}</p>
      <p v-if="retryError" class="document-error save-state" role="alert">{{ retryError }}</p>
      <section v-if="conflict" class="conflict" aria-label="版本冲突">
        <p role="alert">服务器已有新版本。你的草稿已保留。</p>
        <el-button :loading="checkingLatest" @click="checkLatest()">查看服务器版本</el-button>
        <p v-if="latestError" class="document-error" role="alert">{{ latestError }}</p>
        <template v-if="latest">
          <p>服务器版本 {{ latest.contentVersion }}</p>
          <pre>{{ latest.content }}</pre>
          <div class="document-actions">
            <el-button @click="useLatest(false)">使用服务器正文</el-button>
            <el-button @click="useLatest(true)">保留草稿并以最新版本继续编辑</el-button>
          </div>
        </template>
      </section>
      <div class="document-actions modes" role="group" aria-label="Markdown 显示方式">
        <button v-for="item in modes" :key="item.key" type="button" :aria-pressed="mode === item.key" @click="mode = item.key">
          {{ item.label }}
        </button>
      </div>
      <div class="editor-panels" :class="{ split: mode === 'split' }">
        <label v-if="mode !== 'preview'" class="panel">
          <span>Markdown 原文</span>
          <textarea v-model="draft" rows="18" :readonly="readOnly || busy" spellcheck="false" />
        </label>
        <section v-if="mode !== 'source'" class="panel" aria-label="Markdown 预览">
          <p>预览</p>
          <MarkdownPreview v-if="draft" :content="draft" />
          <p v-else class="document-meta">暂无正文。</p>
        </section>
      </div>
      <ElDialog v-model="showDelete" title="删除文档" width="min(92vw, 440px)"
        :close-on-click-modal="!deleting" :close-on-press-escape="!deleting" :show-close="!deleting">
        <p>确定删除「{{ document.fileName }}」？删除后无法再访问该文档。</p>
        <p v-if="dirty">未保存的修改也会丢失。</p>
        <p v-if="deleteError" class="document-error" role="alert">{{ deleteError }}</p>
        <div class="document-actions delete-actions">
          <el-button :disabled="deleting" @click="showDelete = false">取消</el-button>
          <el-button type="danger" :loading="deleting" :disabled="archived" @click="remove">确认删除</el-button>
        </div>
      </ElDialog>
    </template>
  </section>
</template>

<style scoped src="./documents.css"></style>
<style scoped>
.save-state { margin-block: 0.55rem; }
.modes { margin-block: 0.85rem; }
.modes button { padding: 0.4rem 0.75rem; border: 1px solid var(--color-border); border-radius: 6px; background: white; color: var(--color-text); cursor: pointer; }
.modes button[aria-pressed='true'] { background: #e4eee4; border-color: #a9c4ae; color: #214934; }
.editor-panels { display: grid; gap: 1rem; }
.editor-panels.split { grid-template-columns: repeat(2, minmax(0, 1fr)); }
.panel { display: flex; min-width: 0; flex-direction: column; gap: 0.55rem; padding: 0.8rem; border: 1px solid var(--color-border); border-radius: 9px; background: white; }
.panel textarea { width: 100%; min-height: 13rem; resize: vertical; font-family: ui-monospace, monospace; line-height: 1.5; }
.conflict { display: grid; gap: 0.5rem; justify-items: start; padding: 0.8rem; border: 1px solid #e4ca96; border-radius: 8px; background: #fff9ec; }
.conflict pre { max-width: 100%; max-height: 14rem; padding: 0.5rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.delete-actions { justify-content: flex-end; margin-block-start: 0.8rem; }
@media (max-width: 860px) { .editor-panels.split { grid-template-columns: minmax(0, 1fr); } }
</style>
