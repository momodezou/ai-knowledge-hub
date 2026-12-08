import type { AskConversationRequest, AskConversationResponse, Conversation, ConversationMessage, PageResponse } from '@ai-knowledge-hub/shared'
import { http } from '@/api/http'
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
