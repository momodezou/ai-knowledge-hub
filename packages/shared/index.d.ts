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
export type DocumentTaskType = 'parse_document' | 'embed_document' | 'reindex_document' | 'summarize_document' | 'cleanup_document';
export type DocumentTaskError = 'DOCUMENT_TASK_FAILED' | 'DOCUMENT_DISPATCH_FAILED' | 'DOCUMENT_JOB_LOST' |
  'DOCUMENT_INDEX_LIMIT_EXCEEDED';

export interface StatisticsOverview {
  knowledgeBaseCount: number;
  documentCount: number;
  questionCount: number;
  documentStatusCounts: Record<DocumentStatus, number>;
}

export interface StatisticsActivity {
  from: string;
  to: string;
  timezone: 'Asia/Shanghai';
  items: { date: string; questionCount: number; newDocumentCount: number }[];
}

export interface AdminStatistics {
  userCount: number;
  activeUserCount: number;
  disabledUserCount: number;
  knowledgeBaseCount: number;
  documentCount: number;
  documentStatusCounts: Record<DocumentStatus, number>;
  taskStatusCounts: Record<AsyncTaskStatus, number>;
  failedTaskCount: number;
}

export interface AdminUser {
  id: string;
  email: string;
  role: 'user' | 'admin';
  status: 'active' | 'disabled';
  createdAt: string;
}

export interface AdminUserStatusResult {
  user: AdminUser;
  result: 'success' | 'no_change';
}

export interface AdminFailedTask {
  id: string;
  type: DocumentTaskType;
  resourceId: string;
  resourceVersion: number;
  status: 'failed';
  errorCode: DocumentTaskError | null;
  createdAt: string;
  updatedAt: string;
}

export type AdminAuditAction = 'enable_user' | 'disable_user';

export interface AdminAuditEntry {
  id: string;
  actorId: string;
  action: AdminAuditAction;
  targetType: 'user';
  targetId: string;
  result: AdminUserStatusResult['result'];
  createdAt: string;
}

export interface DocumentTask {
  id: string;
  type: DocumentTaskType;
  resourceId: string;
  resourceVersion: number;
  status: AsyncTaskStatus;
  errorCode: DocumentTaskError | null;
  processingAvailable: boolean;
  createdAt: string;
  updatedAt: string;
}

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
  indexingAvailable?: boolean;
  hasSearchableContent?: boolean;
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
  taskId?: string | null;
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

export interface DocumentRetryResponse {
  taskId: string;
}

export interface KnowledgeBaseSearchRequest {
  query: string;
  topK?: number;
}

export interface DocumentSearchHit {
  chunkId: string;
  documentId: string;
  documentTitle: string;
  contentVersion: number;
  position: number;
  content: string;
  pageNumber: number | null;
  similarity: number;
}

export interface KnowledgeBaseSearchResponse {
  items: DocumentSearchHit[];
}

export interface Conversation {
  id: string;
  knowledgeBaseId: string;
  title: string;
  archivedAt: string | null;
  generationAvailable: boolean;
  createdAt: string;
  updatedAt: string;
}

export type MessageRole = 'user' | 'assistant';
export type MessageStatus = 'generating' | 'completed' | 'failed' | 'cancelled';

export interface MessageCitation {
  id: string;
  sourceNumber: number;
  sourceDocumentId: string;
  sourceContentVersion: number;
  sourceTitle: string;
  pageNumber: number | null;
  position: number;
  sourceStatus: 'current' | 'updated' | 'removed';
}

export interface ConversationMessage {
  id: string;
  role: MessageRole;
  status: MessageStatus;
  content: string | null;
  clientMessageId: string | null;
  replyToMessageId: string | null;
  generationDeadlineAt: string | null;
  finishedAt: string | null;
  errorCode: string | null;
  createdAt: string;
  citations: MessageCitation[];
}

export interface PageResponse<T> {
  items: T[];
  nextCursor: string | null;
}

export interface AskConversationRequest {
  content: string;
  clientMessageId: string;
}

export interface AskConversationResponse {
  userMessage: ConversationMessage;
  assistantMessage: ConversationMessage;
}

export interface ConversationStreamEvents {
  'message.start': AskConversationResponse & { requestId: string };
  'message.delta': { assistantMessageId: string; delta: string };
  'message.done': AskConversationResponse & { requestId: string };
  'message.error': { requestId: string; assistantMessageId: string; code: string; message: string };
}
