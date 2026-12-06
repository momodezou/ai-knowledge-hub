import type {
  CreateKnowledgeBaseRequest, KnowledgeBaseListQuery, UpdateKnowledgeBaseRequest,
} from '@ai-knowledge-hub/shared';
import { invalid, readObject, readPageLimit, readResourceCursor, type ResourceCursor } from './resource-query.js';

export interface KnowledgeBaseFilters {
  search?: string;
  status: NonNullable<KnowledgeBaseListQuery['status']>;
  limit: number;
  cursor?: ResourceCursor;
}

function readText(value: unknown, field: 'name' | 'description' | 'search', max: number): string {
  if (typeof value !== 'string') invalid(field, value === undefined ? 'required' : 'invalid_type');
  const text = value.trim();
  if (text.includes('\0')) invalid(field);
  if ([...text].length > max) invalid(field, 'too_long');
  if (field === 'name' && !text) invalid(field, 'too_short');
  return text;
}

function readDescription(value: unknown): string | null {
  return value === null ? null : readText(value, 'description', 500) || null;
}

export function readCreateKnowledgeBase(value: unknown): CreateKnowledgeBaseRequest {
  const body = readObject(value, ['name', 'description']);
  const name = readText(body.name, 'name', 100);
  return body.description === undefined ? { name } : { name, description: readDescription(body.description) };
}

export function readUpdateKnowledgeBase(value: unknown): UpdateKnowledgeBaseRequest {
  const body = readObject(value, ['name', 'description', 'archive']);
  if (Object.hasOwn(body, 'archive')) {
    if (body.archive !== true) invalid('archive');
    if (Object.keys(body).length !== 1) invalid('body', 'unexpected_fields');
    return { archive: true };
  }
  if (Object.hasOwn(body, 'name')) return readCreateKnowledgeBase(body);
  if (Object.hasOwn(body, 'description')) return { description: readDescription(body.description) };
  return invalid('body', 'required');
}

export function readKnowledgeBaseList(query: Record<string, unknown>): KnowledgeBaseFilters {
  if (Object.keys(query).some(key => !['search', 'status', 'cursor', 'limit'].includes(key))) {
    invalid('query', 'unexpected_fields');
  }
  const { search, status = 'active', cursor, limit } = query;
  if (status !== 'active' && status !== 'archived') invalid('status');
  return {
    status,
    limit: readPageLimit(limit),
    search: search === undefined ? undefined : readText(search, 'search', 100) || undefined,
    cursor: cursor === undefined ? undefined : readResourceCursor(cursor),
  };
}
