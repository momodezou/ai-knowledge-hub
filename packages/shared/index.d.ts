export interface KnowledgeBase {
  id: string;
  name: string;
  description: string | null;
  archivedAt: string | null;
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
