import type { AskConversationRequest, AskConversationResponse, Conversation, ConversationMessage, ConversationStreamEvents, PageResponse } from '@ai-knowledge-hub/shared'
import { readEventStream } from '@ai-knowledge-hub/shared/sse'
import { HttpError, http, postEventStream } from '@/api/http'
import type { ApiResponse } from '@/types/http'

const detailPath = (id: string) => `/conversations/${encodeURIComponent(id)}`
const listPath = (id: string) => `/knowledge-bases/${encodeURIComponent(id)}/conversations`

export async function listConversations(baseId: string, signal: AbortSignal, cursor?: string) {
  const response = await http.get<ApiResponse<PageResponse<Conversation>>>(listPath(baseId), { params: { cursor }, signal })
  return response.data.data
}

export async function createConversation(baseId: string, signal: AbortSignal) {
  const response = await http.post<ApiResponse<Conversation>>(listPath(baseId), {}, { signal })
  return response.data.data
}

export async function getConversation(id: string, signal: AbortSignal) {
  const response = await http.get<ApiResponse<Conversation>>(detailPath(id), { signal })
  return response.data.data
}

export async function renameConversation(id: string, title: string, signal: AbortSignal) {
  const response = await http.patch<ApiResponse<Conversation>>(detailPath(id), { title }, { signal })
  return response.data.data
}

export async function removeConversation(id: string, signal: AbortSignal) {
  await http.delete(detailPath(id), { signal })
}

export async function listMessages(id: string, signal: AbortSignal, params: { cursor?: string; clientMessageId?: string } = {}) {
  const response = await http.get<ApiResponse<PageResponse<ConversationMessage>>>(`${detailPath(id)}/messages`, { params, signal })
  return response.data.data
}

export async function askConversation(id: string, input: AskConversationRequest, signal: AbortSignal) {
  const response = await http.post<ApiResponse<AskConversationResponse>>(`${detailPath(id)}/messages`, input, { signal, timeout: 95_000 })
  return response.data.data
}

interface StreamProgress {
  start(turn: AskConversationResponse): void
  delta(text: string): void
}

function invalidStream() {
  return new HttpError('问答连接中断，正在核对生成状态。', { code: 'RAG_STREAM_INTERRUPTED' })
}

function readTurn(data: Partial<AskConversationResponse>, clientMessageId: string, status: 'generating' | 'completed') {
  const { userMessage, assistantMessage } = data
  if (userMessage?.role !== 'user' || userMessage.status !== 'completed' || userMessage.clientMessageId !== clientMessageId ||
    assistantMessage?.role !== 'assistant' || assistantMessage.status !== status || assistantMessage.replyToMessageId !== userMessage.id ||
    [userMessage, assistantMessage].some(row => typeof row.id !== 'string' || typeof row.createdAt !== 'string' || !Array.isArray(row.citations))) {
    throw invalidStream()
  }
  return { userMessage, assistantMessage }
}

export async function askConversationStream(id: string, input: AskConversationRequest, client: AbortSignal,
  progress: StreamProgress): Promise<AskConversationResponse> {
  const deadline = AbortSignal.timeout(95_000)
  const signal = AbortSignal.any([client, deadline])
  try {
    const response = await postEventStream(`${detailPath(id)}/messages/stream`, input, signal)
    if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => undefined)
      throw invalidStream()
    }
    let assistantId: string | undefined
    for await (const frame of readEventStream(response.body, signal)) {
      switch (frame.event) {
        case 'message.start': {
          if (assistantId) throw invalidStream()
          const turn = readTurn(JSON.parse(frame.data) as ConversationStreamEvents['message.start'], input.clientMessageId, 'generating')
          assistantId = turn.assistantMessage.id
          progress.start(turn)
          break
        }
        case 'message.delta': {
          const data = JSON.parse(frame.data) as ConversationStreamEvents['message.delta']
          if (!assistantId || data?.assistantMessageId !== assistantId || typeof data.delta !== 'string') throw invalidStream()
          progress.delta(data.delta)
          break
        }
        case 'message.done': {
          const result = readTurn(JSON.parse(frame.data) as ConversationStreamEvents['message.done'], input.clientMessageId, 'completed')
          if (!assistantId || result.assistantMessage.id !== assistantId) throw invalidStream()
          return result
        }
        case 'message.error': {
          const data = JSON.parse(frame.data) as ConversationStreamEvents['message.error']
          if (!assistantId || data?.assistantMessageId !== assistantId || typeof data.code !== 'string' || typeof data.message !== 'string') {
            throw invalidStream()
          }
          throw new HttpError(data.message, { code: data.code, requestId: data.requestId })
        }
      }
    }
    throw invalidStream()
  } catch (error) {
    client.throwIfAborted()
    if (deadline.aborted) throw new HttpError('等待问答超时，正在核对生成状态。', { code: 'TIMEOUT' })
    throw error instanceof HttpError ? error : invalidStream()
  }
}
