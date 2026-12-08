<script setup lang="ts">
import { ElDialog } from 'element-plus'
import { computed, onScopeDispose, ref } from 'vue'
import { useRouter } from 'vue-router'
import type { Conversation, ConversationMessage, KnowledgeBase } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { createConversation, getConversation, listConversations, removeConversation, renameConversation } from '@/api/modules/conversations'
import { getKnowledgeBase } from '@/api/modules/knowledge-bases'
import MarkdownPreview from '@/views/Documents/MarkdownPreview.vue'
import { useConversationMessages } from './use-conversation-messages'

const props = defineProps<{ knowledgeBaseId: string; conversationId?: string }>()
const router = useRouter()
const page = new AbortController()
const knowledgeBase = ref<KnowledgeBase>()
const conversation = ref<Conversation>()
const conversations = ref<Conversation[]>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const pageError = ref('')
const listError = ref('')
const actionError = ref('')
const working = ref(false)
const dialog = ref<'rename' | 'remove'>()
const title = ref('')
const selectedId = props.conversationId
const query = useConversationMessages(selectedId, () => { void updateTitle() })
const {
  messages, draft, loading: messagesLoading, loaded, loadError, sendError, preview, cursor, post, busy, active, pending, confirming,
} = query
const archived = computed(() => Boolean(knowledgeBase.value?.archivedAt || conversation.value?.archivedAt))
const canAsk = computed(() => !!conversation.value?.generationAvailable && !archived.value && loaded.value && !busy.value)

function route(id?: string) {
  return { name: 'conversations', params: { knowledgeBaseId: props.knowledgeBaseId, conversationId: id ?? '' } }
}

function problem(error: unknown, fallback: string) {
  return error instanceof HttpError ? error.message : fallback
}

async function readSelected(id: string) {
  const result = await getConversation(id, page.signal)
  if (result.knowledgeBaseId !== props.knowledgeBaseId) throw new Error('Conversation scope mismatch')
  return result
}

function retainSelected() {
  const selected = conversation.value
  if (!selected || conversations.value.some(item => item.id === selected.id)) return
  conversations.value.push(selected)
}

async function loadList(append = false) {
  if (loading.value || (append && !nextCursor.value)) return
  loading.value = true
  listError.value = ''
  try {
    const result = await listConversations(props.knowledgeBaseId, page.signal, append ? nextCursor.value ?? undefined : undefined)
    if (page.signal.aborted) return
    const byId = new Map((append ? conversations.value : []).map(item => [item.id, item]))
    for (const item of result.items) byId.set(item.id, item)
    conversations.value = [...byId.values()]
    nextCursor.value = result.nextCursor
    retainSelected()
  } catch (error) {
    if (!page.signal.aborted) listError.value = problem(error, '无法加载对话列表。')
  } finally { loading.value = false }
}

async function openPage() {
  pageError.value = ''
  try {
    const base = await getKnowledgeBase(props.knowledgeBaseId, page.signal)
    if (page.signal.aborted) return
    knowledgeBase.value = base
    if (selectedId) {
      const selected = await readSelected(selectedId)
      if (page.signal.aborted) return
      conversation.value = selected
      retainSelected()
      void query.load()
    }
  } catch (error) {
    if (!page.signal.aborted) pageError.value = problem(error, '无法打开此对话。')
  }
}

async function updateTitle() {
  if (!selectedId || page.signal.aborted) return
  try {
    const selected = await readSelected(selectedId)
    if (page.signal.aborted) return
    if (conversation.value && conversation.value.updatedAt > selected.updatedAt) return
    conversation.value = selected
    const next = conversations.value.filter(item => item.id !== selected.id)
    conversations.value = [selected, ...next]
  } catch {
    // The thread still contains the durable messages. Refreshing the workspace will reload its title.
  }
}

async function create() {
  if (working.value || archived.value || !knowledgeBase.value) return
  working.value = true
  actionError.value = ''
  try {
    const next = await createConversation(props.knowledgeBaseId, page.signal)
    if (!page.signal.aborted) await router.push(route(next.id))
  } catch (error) {
    if (!page.signal.aborted) actionError.value = problem(error, '无法新建对话。')
  } finally { working.value = false }
}

function edit(action: 'rename' | 'remove') {
  if (!conversation.value || working.value) return
  title.value = conversation.value.title
  actionError.value = ''
  dialog.value = action
}

async function saveAction() {
  const selected = conversation.value
  if (!selected || working.value || !dialog.value) return
  const value = title.value.trim()
  if (dialog.value === 'rename' && (!value || [...value].length > 100)) {
    actionError.value = '请输入 1–100 个字符的标题。'
    return
  }
  working.value = true
  actionError.value = ''
  try {
    if (dialog.value === 'rename') {
      const renamed = await renameConversation(selected.id, value, page.signal)
      if (!page.signal.aborted) {
        conversation.value = renamed
        conversations.value = [renamed, ...conversations.value.filter(item => item.id !== renamed.id)]
      }
    } else {
      await removeConversation(selected.id, page.signal)
      if (!page.signal.aborted) await router.replace(route())
    }
    dialog.value = undefined
  } catch (error) {
    if (!page.signal.aborted) actionError.value = problem(error, '对话操作失败。')
  } finally { working.value = false }
}

function onEnter(event: KeyboardEvent) {
  if (event.shiftKey || event.isComposing) return
  event.preventDefault()
  if (canAsk.value) void query.send()
}

function questionFor(answer: ConversationMessage) {
  return messages.value.find(item => item.id === answer.replyToMessageId)?.content ?? ''
}

const failureMessages: Record<string, string> = {
  RAG_CONTEXT_CHANGED: '回答依据已变更，请重新提问。',
  RAG_GENERATION_TIMEOUT: '生成超时。',
  RAG_INVALID_ANSWER: '模型返回的回答或引用无法校验。',
  RAG_UNAVAILABLE: '智能问答暂不可用。',
  RATE_LIMITED: '请求过于频繁，请稍后再试。',
}

void loadList()
void openPage()
onScopeDispose(() => page.abort())
</script>

<template>
  <section aria-labelledby="qa-heading">
    <header class="page-heading">
      <h1 id="qa-heading">智能问答</h1>
      <RouterLink :to="{ name: 'documents', params: { knowledgeBaseId } }">{{ knowledgeBase?.name ?? '返回文档' }}</RouterLink>
    </header>
    <p v-if="pageError" role="alert">{{ pageError }} <button type="button" @click="openPage()">重试</button></p>
    <p v-else-if="!knowledgeBase" role="status">正在加载知识库…</p>

    <div v-if="knowledgeBase" class="qa-layout">
      <aside class="conversations" aria-label="对话列表">
        <el-button type="primary" :loading="working && !dialog" :disabled="archived || working" @click="create">新建对话</el-button>
        <p v-if="listError" role="alert">{{ listError }} <button type="button" @click="loadList()">重试</button></p>
        <p v-else-if="loading && !conversations.length" role="status">正在加载对话…</p>
        <p v-else-if="!conversations.length">暂无对话。</p>
        <ul v-if="conversations.length">
          <li v-for="item in conversations" :key="item.id">
            <RouterLink :to="route(item.id)" :aria-current="item.id === conversation?.id ? 'page' : undefined">
              {{ item.title }}
            </RouterLink>
          </li>
        </ul>
        <el-button v-if="nextCursor" :loading="loading" @click="loadList(true)">更多对话</el-button>
      </aside>

      <article class="thread" aria-label="对话">
        <p v-if="actionError && !dialog" role="alert">{{ actionError }}</p>
        <template v-if="conversation">
          <header class="thread-header">
            <h2>{{ conversation.title }}</h2>
            <div v-if="!archived" class="actions">
              <el-button :disabled="working" @click="edit('rename')">重命名</el-button>
              <el-button :disabled="working || busy" @click="edit('remove')">删除</el-button>
            </div>
          </header>
          <p v-if="archived">知识库已归档，可以查看历史。</p>
          <p v-else-if="!conversation.generationAvailable">智能问答暂不可用，请检查模型及索引配置。</p>
          <p v-else-if="knowledgeBase.documentCount === 0">此知识库还没有文档。</p>
          <p v-if="loadError" role="alert">{{ loadError }} <button type="button" @click="query.load()">重试</button></p>
          <p v-else-if="messagesLoading && !loaded" role="status">正在加载消息…</p>
          <p v-else-if="loaded && !messages.length">还没有消息。</p>
          <el-button v-if="cursor" :loading="messagesLoading" @click="query.load(true)">加载更早消息</el-button>
          <ol v-if="messages.length" class="messages" aria-label="历史消息">
            <li v-for="item in messages" :key="item.id" :class="['message', item.role]">
              <strong>{{ item.role === 'user' ? '你' : '助手' }}</strong>
              <p v-if="item.role === 'user'" class="question">{{ item.content }}</p>
              <MarkdownPreview v-else-if="item.status === 'completed' && item.content" :content="item.content" />
              <template v-else-if="item.status === 'generating'">
                <p role="status">正在生成回答…</p>
                <p v-if="preview && active?.id === item.id" class="answer-preview">{{ preview }}</p>
              </template>
              <template v-else>
                <p>{{ item.status === 'cancelled' ? '生成已取消。' : failureMessages[item.errorCode ?? ''] ?? '未能生成完整回答。' }}</p>
                <el-button v-if="!archived && questionFor(item)" :disabled="busy" @click="query.retryQuestion(questionFor(item))">重新提问</el-button>
              </template>
              <ul v-if="item.citations.length" class="citations" aria-label="知识来源">
                <li v-for="citation in item.citations" :key="citation.id">
                  <RouterLink v-if="citation.sourceStatus !== 'removed'" :to="{
                    name: 'document-editor', params: { knowledgeBaseId, documentId: citation.sourceDocumentId },
                  }">[{{ citation.sourceNumber }}] {{ citation.sourceTitle }}</RouterLink>
                  <span v-else>[{{ citation.sourceNumber }}] {{ citation.sourceTitle }}</span>
                  <small>
                    版本 {{ citation.sourceContentVersion }} · {{ citation.pageNumber === null ? `片段 ${citation.position + 1}` : `第 ${citation.pageNumber} 页` }}
                    <span v-if="citation.sourceStatus === 'updated'"> · 来源已更新</span>
                    <span v-if="citation.sourceStatus === 'removed'"> · 来源已移除</span>
                  </small>
                </li>
              </ul>
            </li>
          </ol>
          <p v-if="post && !active" role="status">正在生成回答…</p>
          <p v-if="sendError" role="alert">{{ sendError }}</p>
          <el-button v-if="pending" :loading="confirming" @click="query.confirmTurn()">重新读取状态</el-button>
          <form v-if="!archived" class="composer" @submit.prevent="canAsk && query.send()">
            <label for="rag-question">问题</label>
            <textarea id="rag-question" v-model="draft" :disabled="!conversation.generationAvailable" rows="3" @keydown.enter="onEnter" />
            <div class="actions">
              <el-button v-if="post" @click="query.cancel()">停止生成</el-button>
              <el-button native-type="submit" type="primary" :disabled="!canAsk || !draft.trim()">发送</el-button>
            </div>
          </form>
        </template>
        <p v-else-if="!pageError">{{ selectedId ? '正在打开对话…' : '从列表选择对话，或新建一个对话。' }}</p>
      </article>
    </div>

    <ElDialog :model-value="!!dialog" :title="dialog === 'remove' ? '删除对话' : '重命名对话'"
      width="min(92vw, 440px)" :close-on-click-modal="!working" :close-on-press-escape="!working"
      @update:model-value="value => { if (!value && !working) dialog = undefined }">
      <form v-if="dialog" @submit.prevent="saveAction">
        <template v-if="dialog === 'rename'">
          <label for="conversation-title">标题</label>
          <input id="conversation-title" v-model="title" :disabled="working" />
        </template>
        <p v-else>删除「{{ conversation?.title }}」及其历史对话？</p>
        <p v-if="actionError" role="alert">{{ actionError }}</p>
        <div class="actions">
          <el-button :disabled="working" @click="dialog = undefined">取消</el-button>
          <el-button native-type="submit" :type="dialog === 'remove' ? 'danger' : 'primary'" :loading="working">确认</el-button>
        </div>
      </form>
    </ElDialog>
  </section>
</template>

<style scoped>
.page-heading, .thread-header, .actions { display: flex; align-items: center; gap: 0.75rem; flex-wrap: wrap; }
.page-heading, .thread-header { justify-content: space-between; }
.qa-layout { display: grid; grid-template-columns: minmax(11rem, 0.8fr) minmax(0, 3fr); gap: 1rem; }
.conversations, .thread { min-width: 0; border: 1px solid var(--color-border); background: white; border-radius: 10px; padding: 1rem; }
.conversations ul, .messages, .citations { padding: 0; list-style: none; }
.conversations a { display: block; padding: 0.55rem; overflow-wrap: anywhere; border-radius: 6px; }
.conversations a[aria-current="page"] { background: #e4eee4; color: #214934; font-weight: 650; }
.messages { display: grid; gap: 0.75rem; }
.message { padding: 0.7rem 0.9rem; border: 1px solid var(--color-border); border-radius: 8px; min-width: 0; overflow-wrap: anywhere; }
.message.user { background: #edf3eb; margin-inline-start: clamp(0rem, 4vw, 2rem); }
.question, .answer-preview { white-space: pre-wrap; }
.citations { display: grid; gap: 0.4rem; border-block-start: 1px solid var(--color-border); padding-block-start: 0.5rem; }
.citations small { display: block; color: var(--color-muted); }
.composer { display: grid; gap: 0.55rem; border-block-start: 1px solid var(--color-border); padding-block-start: 0.8rem; }
.composer textarea, input { width: 100%; box-sizing: border-box; padding: 0.5rem; font: inherit; border: 1px solid var(--color-border); border-radius: 6px; }
.composer textarea { resize: vertical; }
.actions { margin-block: 0.45rem; }
[role="alert"] { color: #962f26; }
@media (max-width: 680px) {
  .qa-layout { grid-template-columns: minmax(0, 1fr); }
  .conversations ul { max-height: 9rem; overflow: auto; }
}
</style>
