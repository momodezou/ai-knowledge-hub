import type { AskConversationRequest } from '@ai-knowledge-hub/shared';
import { invalid, readObject, readPageLimit, readResourceCursor, readResourceId } from './resource-query.js';

export const defaultConversationTitle = '新对话';

function text(value: unknown, field: 'title' | 'content', max: number) {
  if (typeof value !== 'string') invalid(field, value === undefined ? 'required' : 'invalid_type');
  if (!value.isWellFormed() || value.includes('\0')) invalid(field);
  const normalized = value.trim();
  if (!normalized) invalid(field, 'too_short');
  if ([...normalized].length > max) invalid(field, 'too_long');
  return normalized;
}

export function readConversationTitle(value: unknown): string;
export function readConversationTitle(value: unknown, optional: true): string | undefined;
export function readConversationTitle(value: unknown, optional = false) {
  const body = readObject(value, ['title']);
  if (optional && body.title === undefined) return undefined;
  return text(body.title, 'title', 100);
}

function clientId(value: unknown): string {
  if (typeof value !== 'string') invalid('clientMessageId', value === undefined ? 'required' : 'invalid_type');
  return readResourceId(value, 'clientMessageId');
}

export function readConversationPage(query: Record<string, unknown>, withMessageLookup = false) {
  const keys = withMessageLookup ? ['cursor', 'limit', 'clientMessageId'] : ['cursor', 'limit'];
  if (Object.keys(query).some(key => !keys.includes(key))) invalid('query', 'unexpected_fields');
  if (query.clientMessageId !== undefined && (query.cursor !== undefined || query.limit !== undefined)) invalid('query');
  return {
    cursor: query.cursor === undefined ? undefined : readResourceCursor(query.cursor),
    limit: readPageLimit(query.limit),
    clientMessageId: query.clientMessageId === undefined ? undefined : clientId(query.clientMessageId),
  };
}

export type ConversationPage = {
  limit: number;
  cursor?: ReturnType<typeof readResourceCursor>;
  clientMessageId?: string;
};

export function readAskConversation(value: unknown): AskConversationRequest {
  const body = readObject(value, ['content', 'clientMessageId']);
  return { content: text(body.content, 'content', 500), clientMessageId: clientId(body.clientMessageId) };
}
