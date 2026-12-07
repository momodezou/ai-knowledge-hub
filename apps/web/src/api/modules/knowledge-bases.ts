import type {
  CreateKnowledgeBaseRequest, KnowledgeBase, KnowledgeBaseListQuery, KnowledgeBaseListResponse, UpdateKnowledgeBaseRequest,
  KnowledgeBaseSearchRequest, KnowledgeBaseSearchResponse,
} from '@ai-knowledge-hub/shared'
import { http } from '@/api/http'
import type { ApiResponse } from '@/types/http'

const path = '/knowledge-bases'

export async function searchKnowledgeBase(id: string, input: KnowledgeBaseSearchRequest, signal: AbortSignal) {
  const response = await http.post<ApiResponse<KnowledgeBaseSearchResponse>>(
    `${path}/${encodeURIComponent(id)}/search`, input, { signal },
  )
  return response.data.data
}

export async function getKnowledgeBase(id: string, signal: AbortSignal) {
  const response = await http.get<ApiResponse<KnowledgeBase>>(`${path}/${encodeURIComponent(id)}`, { signal })
  return response.data.data
}

export async function listKnowledgeBases(params: KnowledgeBaseListQuery, signal: AbortSignal) {
  const response = await http.get<ApiResponse<KnowledgeBaseListResponse>>(path, { params, signal })
  return response.data.data
}

export async function createKnowledgeBase(input: CreateKnowledgeBaseRequest) {
  await http.post<ApiResponse<KnowledgeBase>>(path, input)
}

export async function updateKnowledgeBase(id: string, input: UpdateKnowledgeBaseRequest) {
  await http.patch<ApiResponse<KnowledgeBase>>(`${path}/${encodeURIComponent(id)}`, input)
}
