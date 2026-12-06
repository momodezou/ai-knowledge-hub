export interface KnowledgeBase {
  id: string;
  name: string;
  description: string | null;
  archivedAt: string | null;
  documentCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateKnowledgeBaseRequest {
  name: string;
  description?: string | null;
}

export type UpdateKnowledgeBaseRequest =
  | { name: string; description?: string | null; archive?: never }
  | { name?: never; description: string | null; archive?: never }
  | { name?: never; description?: never; archive: true };

export interface KnowledgeBaseListQuery {
  search?: string;
  status?: 'active' | 'archived';
  cursor?: string;
  limit?: number;
}

export interface KnowledgeBaseListResponse {
  items: KnowledgeBase[];
  nextCursor: string | null;
}

export type DocumentSourceType = 'upload' | 'markdown_editor';
export type DocumentStatus = 'pending_upload' | 'queued' | 'processing' | 'ready' | 'failed';
export type AsyncTaskStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'superseded';

export interface DocumentMetadata {
  id: string;
  knowledgeBaseId: string;
  fileName: string;
  sourceType: DocumentSourceType;
  mimeType: string;
  sizeBytes: number;
  contentVersion: number;
  indexedVersion: number | null;
  status: DocumentStatus;
  errorCode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DocumentListQuery {
  search?: string;
  cursor?: string;
  limit?: number;
}

export interface DocumentListResponse {
  items: DocumentMetadata[];
  nextCursor: string | null;
}

export interface MarkdownContentResponse extends DocumentMetadata {
  content: string;
}

export interface CreateMarkdownDocumentRequest {
  title: string;
  content: string;
}

export interface SaveMarkdownDocumentRequest {
  content: string;
  expectedContentVersion: number;
}

export interface MarkdownWriteResponse extends DocumentMetadata {
  taskId: string;
}
