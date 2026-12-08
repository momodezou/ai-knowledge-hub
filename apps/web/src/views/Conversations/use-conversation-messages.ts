import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import type { ConversationMessage } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { askConversationStream, listMessages } from '@/api/modules/conversations'

function message(error: unknown, fallback: string) {
  return error instanceof HttpError ? error.message : fallback
}

export function useConversationMessages(id: string | undefined, onAccepted: () => void) {
  const scope = new AbortController()
  const messages = ref<ConversationMessage[]>([])
  const draft = ref('')
  const loading = ref(false)
  const loaded = ref(false)
  const loadError = ref('')
  const sendError = ref('')
  const preview = ref('')
  const cursor = ref<string | null>(null)
  const post = shallowRef<AbortController>()
  const pending = ref<string>()
  const confirming = ref(false)
  const active = computed(() => messages.value.find(item => item.status === 'generating'))
  const busy = computed(() => Boolean(post.value || pending.value || active.value || confirming.value))
  let timer: ReturnType<typeof setTimeout> | undefined
  let remaining = 32
  let unsavedQuestion: string | undefined
  let uncertainAcceptance = false
  let stopped = false

  function merge(rows: ConversationMessage[]) {
    const byId = new Map(messages.value.map(row => [row.id, row]))
    for (const row of rows) {
      const existing = byId.get(row.id)
      if (!existing || existing.status === 'generating' || row.status !== 'generating') byId.set(row.id, row)
    }
    messages.value = [...byId.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
  }

  async function load(older = false) {
    if (!id || loading.value || (older && !cursor.value)) return
    loading.value = true
    loadError.value = ''
    try {
      const result = await listMessages(id, scope.signal, { cursor: older ? cursor.value ?? undefined : undefined })
      if (scope.signal.aborted) return
      merge(result.items)
      cursor.value = result.nextCursor
      loaded.value = true
    } catch (error) {
      if (!scope.signal.aborted) loadError.value = message(error, '无法读取对话消息。')
    } finally { loading.value = false }
  }

  async function confirmTurn() {
    if (!id || scope.signal.aborted || confirming.value) return
    const current = pending.value ?? messages.value.find(row => row.id === active.value?.replyToMessageId)?.clientMessageId
    if (!current) return load()
    confirming.value = true
    try {
      const { items } = await listMessages(id, scope.signal, { clientMessageId: current })
      if (scope.signal.aborted) return
      if (!items.length && uncertainAcceptance) {
        // A disconnected POST can still be committing its reservation during the first read.
        uncertainAcceptance = false
        return
      }
      merge(items)
      if (!items.some(row => row.status === 'generating')) pending.value = undefined
      if (items.length) {
        uncertainAcceptance = false
        unsavedQuestion = undefined
        onAccepted()
      } else if (unsavedQuestion && !draft.value) {
        draft.value = unsavedQuestion
        unsavedQuestion = undefined
      }
      if (items.some(row => row.role === 'assistant' && row.status === 'completed')) sendError.value = ''
      else if (stopped) sendError.value = items.length ? '' : '请求已停止，可重新提问。'
      return items
    } catch (error) {
      if (!scope.signal.aborted) {
        sendError.value = message(error, '无法确认生成状态，请重新读取状态。')
        if (error instanceof HttpError && [401, 403, 404].includes(error.status ?? 0)) remaining = 0
      }
    } finally { confirming.value = false }
  }

  const watchedTurn = computed(() => pending.value || active.value?.id)
  watch(watchedTurn, () => { remaining = 32 })
  watch([watchedTurn, post, confirming], ([turn, sending, reading]) => {
    clearTimeout(timer)
    if (!turn || sending || reading || scope.signal.aborted || remaining < 1) return
    timer = setTimeout(() => {
      remaining -= 1
      void confirmTurn()
    }, 3000)
  })
  onScopeDispose(() => {
    scope.abort()
    post.value?.abort()
    clearTimeout(timer)
  })

  async function send() {
    const content = draft.value.trim()
    if (!id || !loaded.value || busy.value || !content) return
    if ([...content].length > 500) {
      sendError.value = '问题最多 500 个字符。'
      return
    }
    const clientMessageId = crypto.randomUUID()
    const controller = new AbortController()
    post.value = controller
    sendError.value = ''
    preview.value = ''
    draft.value = ''
    let started = false
    try {
      const answer = await askConversationStream(id, { content, clientMessageId }, controller.signal, {
        start(turn) {
          if (scope.signal.aborted || controller.signal.aborted) return
          started = true
          merge([turn.userMessage, turn.assistantMessage])
        },
        delta(text) {
          if (!scope.signal.aborted && !controller.signal.aborted) preview.value += text
        },
      })
      if (!scope.signal.aborted) {
        merge([answer.userMessage, answer.assistantMessage])
        onAccepted()
      }
    } catch (error) {
      if (scope.signal.aborted) return
      preview.value = ''
      stopped = controller.signal.aborted
      sendError.value = stopped ? '已停止等待，正在核对生成状态。' : message(error, '问答请求失败。')
      unsavedQuestion = content
      uncertainAcceptance = !started && (stopped || !(error instanceof HttpError) || error.status == null)
      pending.value = clientMessageId
      await confirmTurn()
    } finally {
      preview.value = ''
      post.value = undefined
    }
  }

  function retryQuestion(question: string) {
    draft.value = question
    sendError.value = ''
  }

  return {
    messages, draft, loading, loaded, loadError, sendError, preview, cursor, post, busy, active, pending, confirming,
    load, send, confirmTurn, retryQuestion,
    cancel() {
      preview.value = ''
      post.value?.abort()
    },
  }
}
