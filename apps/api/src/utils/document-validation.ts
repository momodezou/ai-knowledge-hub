import type { CreateMarkdownDocumentRequest, SaveMarkdownDocumentRequest } from '@ai-knowledge-hub/shared';
import { ApiError, type ApiErrorDetail } from '../errors/api-error.js';
import { invalid, readObject, readPageLimit, readResourceCursor, type ResourceCursor } from './resource-query.js';

export const maxMarkdownBytes = 512 * 1024;

export interface DocumentFilters {
  search?: string;
  cursor?: ResourceCursor;
  limit: number;
}

function readString(value: unknown, field: ApiErrorDetail['field']): string {
  if (typeof value !== 'string') invalid(field, value === undefined ? 'required' : 'invalid_type');
  if (value.includes('\0') || !value.isWellFormed()) invalid(field);
  return value;
}

function readLabel(value: unknown, field: 'title' | 'search'): string {
  const text = readString(value, field).trim();
  if (field === 'title' && !text) invalid(field, 'too_short');
  if ([...text].length > 200) invalid(field, 'too_long');
  return text;
}

function readContent(value: unknown): string {
  const content = readString(value, 'content');
  if (Buffer.byteLength(content, 'utf8') > maxMarkdownBytes) throw new ApiError('PAYLOAD_TOO_LARGE');
  return content;
}

export function readDocumentList(query: Record<string, unknown>): DocumentFilters {
  if (Object.keys(query).some(key => !['search', 'cursor', 'limit'].includes(key))) invalid('query', 'unexpected_fields');
  return {
    limit: readPageLimit(query.limit),
    search: query.search === undefined ? undefined : readLabel(query.search, 'search') || undefined,
    cursor: query.cursor === undefined ? undefined : readResourceCursor(query.cursor),
  };
}

export function readCreateMarkdown(value: unknown): CreateMarkdownDocumentRequest {
  const body = readObject(value, ['title', 'content']);
  return { title: readLabel(body.title, 'title'), content: readContent(body.content) };
}

export function readSaveMarkdown(value: unknown): SaveMarkdownDocumentRequest {
  const body = readObject(value, ['content', 'expectedContentVersion']);
  const { expectedContentVersion } = body;
  if (typeof expectedContentVersion !== 'number' || !Number.isInteger(expectedContentVersion) ||
    expectedContentVersion < 1 || expectedContentVersion > 2_147_483_646) invalid('expectedContentVersion');
  return { content: readContent(body.content), expectedContentVersion };
}
