<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import { ElDialog } from 'element-plus'
import type { KnowledgeBase, KnowledgeBaseListQuery } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { createKnowledgeBase, listKnowledgeBases, updateKnowledgeBase } from '@/api/modules/knowledge-bases'

type Dialog = { kind: 'create' } | { kind: 'edit' | 'archive'; item: KnowledgeBase }

const status = ref<NonNullable<KnowledgeBaseListQuery['status']>>('active')
const searchInput = ref('')
const search = ref('')
const items = ref<KnowledgeBase[]>([])
const cursor = ref<string | null>(null)
const loading = ref(false)
const listError = ref('')
let currentLoad: AbortController | undefined

const dialog = ref<Dialog>()
const name = ref('')
const description = ref('')
const saving = ref(false)
const formError = ref('')
const feedback = ref('')
const dialogTitle = computed(() => dialog.value?.kind === 'archive' ? '归档知识库'
  : dialog.value?.kind === 'edit' ? '编辑知识库' : '新建知识库')

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium' })

async function load(append = false) {
  if (append && (loading.value || !cursor.value)) return
  currentLoad?.abort()
  const controller = new AbortController()
  currentLoad = controller
  if (!append) {
    items.value = []
    cursor.value = null
  }
  loading.value = true
  listError.value = ''
  try {
    const page = await listKnowledgeBases({
      status: status.value,
      search: search.value || undefined,
      cursor: append ? cursor.value ?? undefined : undefined,
    }, controller.signal)
    if (controller.signal.aborted) return
    const existing = new Set(items.value.map(item => item.id))
    items.value.push(...page.items.filter(item => !existing.has(item.id)))
    cursor.value = page.nextCursor
  } catch {
    if (!controller.signal.aborted) listError.value = '暂时无法加载知识库，请重试。'
  } finally {
    if (currentLoad === controller) loading.value = false
  }
}

watch([status, search], () => { void load() }, { immediate: true })
onScopeDispose(() => currentLoad?.abort())

function openDialog(next: Dialog) {
  dialog.value = next
  name.value = next.kind === 'edit' ? next.item.name : ''
  description.value = next.kind === 'edit' ? next.item.description ?? '' : ''
  formError.value = ''
  feedback.value = ''
}

function closeDialog() {
  if (!saving.value) dialog.value = undefined
}

async function submit() {
  const action = dialog.value
  if (!action || saving.value) return

  const title = name.value.trim()
  const summary = description.value.trim()
  if (action.kind !== 'archive') {
    if (!title || [...title].length > 100) {
      formError.value = '请输入 1–100 个字符的名称。'
      return
    }
    if ([...summary].length > 500) {
      formError.value = '简介最多 500 个字符。'
      return
    }
  }

  saving.value = true
  formError.value = ''
  try {
    if (action.kind === 'archive') {
      await updateKnowledgeBase(action.item.id, { archive: true })
      feedback.value = '已归档知识库。'
    } else {
      const input = { name: title, description: summary || null }
      if (action.kind === 'create') await createKnowledgeBase(input)
      else await updateKnowledgeBase(action.item.id, input)
      feedback.value = action.kind === 'create' ? '已创建知识库。' : '已保存修改。'
    }
    dialog.value = undefined
    if (currentLoad?.signal.aborted === false) void load()
  } catch (error) {
    formError.value = error instanceof HttpError ? error.message : '操作未完成，请重试。'
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="library" aria-labelledby="library-title">
    <header class="library-header">
      <h1 id="library-title">知识库</h1>
      <el-button type="primary" @click="openDialog({ kind: 'create' })">新建知识库</el-button>
    </header>

    <div class="toolbar">
      <div class="filters" role="group" aria-label="归档状态">
        <button type="button" :aria-pressed="status === 'active'" @click="status = 'active'">未归档</button>
        <button type="button" :aria-pressed="status === 'archived'" @click="status = 'archived'">已归档</button>
      </div>
      <form class="search" role="search" @submit.prevent="search = searchInput.trim()">
        <input v-model="searchInput" type="search" aria-label="搜索知识库名称" placeholder="搜索知识库名称" />
        <el-button native-type="submit">搜索</el-button>
      </form>
    </div>

    <p v-if="feedback" class="feedback" role="status">{{ feedback }}</p>

    <div :aria-busy="loading" class="results">
      <ul v-if="items.length" class="library-grid">
        <li v-for="item in items" :key="item.id" class="library-card">
          <span class="book-icon" aria-hidden="true"></span>
          <h2><RouterLink :to="{ name: 'documents', params: { knowledgeBaseId: item.id } }">{{ item.name }}</RouterLink></h2>
          <p v-if="item.description" class="description">{{ item.description }}</p>
          <footer>
            <p class="document-count">{{ item.documentCount }} 篇文档</p>
            <time :datetime="item.archivedAt ?? item.updatedAt">
              {{ item.archivedAt ? '归档于' : '更新于' }} {{ dateFormat.format(new Date(item.archivedAt ?? item.updatedAt)) }}
            </time>
            <div v-if="!item.archivedAt" class="card-actions">
              <el-button text :aria-label="`编辑 ${item.name}`" @click="openDialog({ kind: 'edit', item })">编辑</el-button>
              <el-button text :aria-label="`归档 ${item.name}`" @click="openDialog({ kind: 'archive', item })">归档</el-button>
            </div>
          </footer>
        </li>
      </ul>
      <div v-if="listError" class="state">
        <p role="alert">{{ listError }}</p>
        <el-button @click="load(items.length > 0)">重试</el-button>
      </div>
      <p v-else-if="loading && !items.length" class="state" role="status">正在加载知识库…</p>
      <p v-else-if="!items.length" class="state">
        {{ search ? '没有匹配的知识库。' : status === 'archived' ? '没有已归档的知识库。' : '还没有知识库。' }}
      </p>
      <div v-else-if="cursor" class="more">
        <el-button :loading="loading" @click="load(true)">加载更多</el-button>
      </div>
    </div>

    <ElDialog
      :model-value="!!dialog"
      :title="dialogTitle"
      width="min(92vw, 440px)"
      :close-on-click-modal="!saving"
      :close-on-press-escape="!saving"
      :show-close="!saving"
      @update:model-value="value => { if (!value) closeDialog() }"
    >
      <form v-if="dialog" class="editor" novalidate :aria-busy="saving" @submit.prevent="submit">
        <p v-if="dialog.kind === 'archive'">确认归档「{{ dialog.item.name }}」？归档后仍可在「已归档」中查看。</p>
        <template v-else>
          <label for="knowledge-base-name">名称</label>
          <input id="knowledge-base-name" v-model="name" :disabled="saving" aria-required="true" />
          <label for="knowledge-base-description">简介</label>
          <textarea id="knowledge-base-description" v-model="description" rows="4" :disabled="saving" />
        </template>
        <p v-if="formError" class="form-error" role="alert">{{ formError }}</p>
        <div class="dialog-actions">
          <el-button :disabled="saving" @click="closeDialog">取消</el-button>
          <el-button type="primary" native-type="submit" :loading="saving">
            {{ dialog.kind === 'archive' ? '确认归档' : '保存' }}
          </el-button>
        </div>
      </form>
    </ElDialog>
  </section>
</template>

<style scoped lang="scss">
.library-header, .toolbar, .search, .card-actions, .dialog-actions {
  display: flex;
  align-items: center;
  gap: 0.75rem;
}

.library-header, .toolbar { justify-content: space-between; }
.library-header { padding-block-end: 1.3rem; }
h1 { font-size: clamp(1.8rem, 4vw, 2.6rem); line-height: 1.12; letter-spacing: -0.035em; }
.toolbar { flex-wrap: wrap; padding-block: 1rem; border-block-start: 1px solid var(--color-border); }
.filters { display: flex; gap: 0.2rem; padding: 0.2rem; border-radius: 8px; background: #edf0e9; }
.filters button {
  padding: 0.45rem 0.78rem;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-muted);
  cursor: pointer;
}
.filters button[aria-pressed='true'] { background: white; color: var(--color-text); box-shadow: 0 1px 3px #172e2020; }
.search input, .editor input, .editor textarea {
  width: 100%;
  min-width: 0;
  padding: 0.48rem 0.65rem;
  border: 1px solid #c8d9cf;
  border-radius: 7px;
  background: white;
  color: var(--color-text);
  font: inherit;
}
.search input { width: min(12rem, 45vw); }
.library-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(14rem, 100%), 1fr)); gap: 1rem; padding: 0; list-style: none; }
.library-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  padding: 1.15rem;
  border: 1px solid var(--color-border);
  border-radius: 12px;
  background: white;
}
.book-icon {
  width: 13px;
  height: 17px;
  margin: 4px 0 17px 5px;
  border: 1px solid #347052;
  border-radius: 2px;
  background: linear-gradient(90deg, transparent 3px, #347052 3px 4px, transparent 4px) #ecf5ec;
  box-shadow: 0 0 0 6px #ecf5ec;
}
.library-card h2 { margin: 0; font-size: 1.1rem; overflow-wrap: anywhere; }
.library-card h2 a { color: inherit; text-underline-offset: 0.2em; }
.library-card h2 a:hover { color: #296245; }
.document-count { margin-block-end: 0.25rem; }
.description { margin-block: 0.45rem 0; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--color-muted); }
.library-card footer { margin-block-start: auto; padding-block-start: 1rem; color: var(--color-muted); font-size: 0.8rem; }
.card-actions { gap: 0.35rem; margin-block-start: 0.3rem; }
.card-actions .el-button { margin: 0; padding-inline: 0.4rem; }
.state { padding: 2.25rem 1rem; border: 1px dashed #ccd9cd; border-radius: 12px; text-align: center; color: var(--color-muted); }
.state .el-button { margin-block-start: 0.65rem; }
.more { margin-block-start: 1.25rem; text-align: center; }
.feedback, .form-error { margin-block-end: 0.7rem; color: #296245; }
.form-error { color: #962f26; }
.editor { display: grid; gap: 0.6rem; color: var(--color-text); }
.editor label { margin-block-start: 0.35rem; font-weight: 650; }
.editor textarea { resize: vertical; }
.dialog-actions { justify-content: flex-end; margin-block-start: 0.8rem; }
</style>
