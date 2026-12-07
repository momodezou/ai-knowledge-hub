import type {
  DocumentRetryResponse,
  CreateMarkdownDocumentRequest, DocumentListQuery, DocumentListResponse, DocumentMetadata, DocumentTask, MarkdownContentResponse,
  MarkdownWriteResponse, SaveMarkdownDocumentRequest,
} from '@ai-knowledge-hub/shared'
import { http } from '@/api/http'
import type { ApiResponse } from '@/types/http'

function listPath(baseId: string) {
  return `/knowledge-bases/${encodeURIComponent(baseId)}/documents`
}

function documentPath(id: string) {
  return `/documents/${encodeURIComponent(id)}`
}

export async function listDocuments(baseId: string, params: DocumentListQuery, signal: AbortSignal) {
  const response = await http.get<ApiResponse<DocumentListResponse>>(listPath(baseId), { params, signal })
  return response.data.data
}

export async function createMarkdown(baseId: string, input: CreateMarkdownDocumentRequest, signal: AbortSignal) {
  const response = await http.post<ApiResponse<MarkdownWriteResponse>>(`${listPath(baseId)}/markdown`, input, { signal })
  return response.data.data
}

export async function getMarkdown(id: string, signal: AbortSignal) {
  const response = await http.get<ApiResponse<MarkdownContentResponse>>(`${documentPath(id)}/content`, { signal })
  return response.data.data
}

export async function getDocument(id: string, signal: AbortSignal) {
  const response = await http.get<ApiResponse<DocumentMetadata>>(documentPath(id), { signal })
  return response.data.data
}

export async function getDocumentTask(id: string, signal: AbortSignal) {
  const response = await http.get<ApiResponse<DocumentTask>>(`/tasks/${encodeURIComponent(id)}`, { signal })
  return response.data.data
}

export async function saveMarkdown(id: string, input: SaveMarkdownDocumentRequest, signal: AbortSignal) {
  const response = await http.patch<ApiResponse<MarkdownWriteResponse>>(`${documentPath(id)}/content`, input, { signal })
  return response.data.data
}

export async function deleteDocument(id: string, signal: AbortSignal) {
  await http.delete(documentPath(id), { signal })
}

export async function retryDocumentIndex(id: string, signal: AbortSignal) {
  const response = await http.post<ApiResponse<DocumentRetryResponse>>(`${documentPath(id)}/retry`, undefined, { signal })
  return response.data.data
}
