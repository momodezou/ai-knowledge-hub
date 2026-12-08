import { ApiError, type ApiErrorDetail } from '../errors/api-error.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export interface ResourceCursor {
  updatedAt: Date;
  id: string;
}

export function invalid(field: ApiErrorDetail['field'], reason: ApiErrorDetail['reason'] = 'invalid_format'): never {
  throw new ApiError('VALIDATION_ERROR', [{ field, reason }]);
}

export function readObject(value: unknown, keys: string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid('body', 'invalid_type');
  if (Object.keys(value).some(key => !keys.includes(key))) invalid('body', 'unexpected_fields');
  return value as Record<string, unknown>;
}

export function readResourceId(value: string, field: 'id' | 'clientMessageId' | 'actorId' = 'id'): string {
  if (!uuid.test(value)) invalid(field);
  return value.toLowerCase();
}

export function readPageLimit(value: unknown = '20'): number {
  if (typeof value !== 'string' || !/^(?:[1-9]\d?|100)$/.test(value)) invalid('limit');
  return Number(value);
}

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export function encodeResourceCursor({ updatedAt, id }: ResourceCursor): string {
  return Buffer.from(JSON.stringify([updatedAt.toISOString(), id])).toString('base64url');
}

export function readResourceCursor(value: unknown): ResourceCursor {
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
