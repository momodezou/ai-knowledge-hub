import type { PageResponse } from '@ai-knowledge-hub/shared';
import { Prisma } from '../generated/prisma/client.js';
import { invalid, readPageLimit, readResourceId } from './resource-query.js';

type AdminCursor = { time: string; id: string };
type PageRow = { id: string; sortTime: string };

function decodeCursor(value: unknown): AdminCursor {
  if (typeof value !== 'string' || !/^[\w-]{1,128}$/.test(value)) invalid('cursor');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) invalid('cursor');
  let valuePair: unknown;
  try { valuePair = JSON.parse(bytes.toString('utf8')); } catch { invalid('cursor'); }
  if (!Array.isArray(valuePair) || valuePair.length !== 2) invalid('cursor');
  const [time, id] = valuePair;
  if (typeof time !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(time) ||
    typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) invalid('cursor');
  const millis = time.slice(0, 23) + 'Z';
  const date = new Date(millis);
  if (!Number.isFinite(+date) || date.toISOString() !== millis) invalid('cursor');
  return { time, id };
}

export function readAdminPage(query: Record<string, unknown>, additional: string[] = []) {
  if (Object.keys(query).some(key => !['limit', 'cursor', ...additional].includes(key))) invalid('query', 'unexpected_fields');
  return {
    limit: readPageLimit(query.limit),
    cursor: query.cursor === undefined ? undefined : decodeCursor(query.cursor),
  };
}

export type AdminPage = ReturnType<typeof readAdminPage>;

export function readAuditActor(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') invalid('actorId', 'invalid_type');
  return readResourceId(value, 'actorId');
}

export function sortTime(column: Prisma.Sql) {
  return Prisma.sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

export function beforeCursor(column: Prisma.Sql, cursor: AdminCursor | undefined) {
  return cursor ? Prisma.sql`AND (${column}, id) < (${cursor.time}::timestamptz, ${cursor.id}::uuid)` : Prisma.empty;
}

export function adminPage<Row extends PageRow, T>(rows: Row[], limit: number, toItem: (row: Row) => T): PageResponse<T> {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(toItem),
    nextCursor: rows.length > limit && last
      ? Buffer.from(JSON.stringify([last.sortTime, last.id])).toString('base64url') : null,
  };
}
