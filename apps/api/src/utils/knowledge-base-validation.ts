import type {
  CreateKnowledgeBaseRequest, KnowledgeBaseListQuery, UpdateKnowledgeBaseRequest,
} from '@ai-knowledge-hub/shared';
import { ApiError, type ApiErrorDetail } from '../errors/api-error.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface KnowledgeBaseCursor {
  updatedAt: Date;
  id: string;
}

export interface KnowledgeBaseFilters {
  search?: string;
  status: NonNullable<KnowledgeBaseListQuery['status']>;
  limit: number;
  cursor?: KnowledgeBaseCursor;
}

function invalid(field: ApiErrorDetail['field'], reason: ApiErrorDetail['reason'] = 'invalid_format'): never {
  throw new ApiError('VALIDATION_ERROR', [{ field, reason }]);
}

function readObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid('body', 'invalid_type');
  if (Object.keys(value).some(key => !keys.includes(key))) invalid('body', 'unexpected_fields');
  return value as Record<string, unknown>;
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

export function readKnowledgeBaseId(value: string): string {
  if (!uuid.test(value)) invalid('id');
  return value.toLowerCase();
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

export function encodeKnowledgeBaseCursor({ updatedAt, id }: KnowledgeBaseCursor): string {
  return Buffer.from(JSON.stringify([updatedAt.toISOString(), id])).toString('base64url');
}

function readCursor(value: unknown): KnowledgeBaseCursor {
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) invalid('cursor');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) invalid('cursor');
  let tuple: unknown;
  try {
    tuple = JSON.parse(bytes.toString('utf8'));
  } catch {
    return invalid('cursor');
  }
  if (!Array.isArray(tuple) || tuple.length !== 2) invalid('cursor');
  const [timestamp, id] = tuple;
  if (typeof timestamp !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(timestamp) ||
    typeof id !== 'string' || !uuid.test(id)) invalid('cursor');
  const updatedAt = new Date(timestamp);
  if (!Number.isFinite(updatedAt.getTime()) || updatedAt.toISOString() !== timestamp) invalid('cursor');
  return { updatedAt, id: id.toLowerCase() };
}

export function readKnowledgeBaseList(query: Record<string, unknown>): KnowledgeBaseFilters {
  if (Object.keys(query).some(key => !['search', 'status', 'cursor', 'limit'].includes(key))) {
    invalid('query', 'unexpected_fields');
  }
  const { search, status = 'active', cursor, limit = '20' } = query;
  if (status !== 'active' && status !== 'archived') invalid('status');
  if (typeof limit !== 'string' || !/^(?:[1-9]\d?|100)$/.test(limit)) invalid('limit');
  return {
    status,
    limit: Number(limit),
    search: search === undefined ? undefined : readText(search, 'search', 100) || undefined,
    cursor: cursor === undefined ? undefined : readCursor(cursor),
  };
}
