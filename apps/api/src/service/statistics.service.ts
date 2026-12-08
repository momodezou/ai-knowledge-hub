import type { AdminStatistics, StatisticsActivity, StatisticsOverview } from '@ai-knowledge-hub/shared';
import { Inject, Provide } from '@midwayjs/core';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { invalid } from '../utils/resource-query.js';

const timezone = 'Asia/Shanghai';
const dayMs = 86_400_000;
const shanghaiDate = new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });

function readDay(value: unknown, field: 'from' | 'to'): number {
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) invalid(field);
  const day = new Date(value + 'T00:00:00.000Z');
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== value) invalid(field);
  return +day;
}

export function readActivityRange(query: Record<string, unknown>, now = new Date()) {
  if (Object.keys(query).some(key => key !== 'from' && key !== 'to')) invalid('query', 'unexpected_fields');
  const parts = shanghaiDate.formatToParts(now);
  const today = ['year', 'month', 'day'].map(key => parts.find(part => part.type === key)?.value).join('-');
  if (query.from === undefined && query.to === undefined) {
    return { from: new Date(readDay(today, 'to') - 29 * dayMs).toISOString().slice(0, 10), to: today };
  }
  if (query.from === undefined) invalid('from', 'required');
  if (query.to === undefined) invalid('to', 'required');
  const from = readDay(query.from, 'from');
  const to = readDay(query.to, 'to');
  if (to < from || to - from >= 90 * dayMs || to > readDay(today, 'to')) invalid('to');
  return { from: query.from as string, to: query.to as string };
}

const documentCounts = () => ({ pending_upload: 0, queued: 0, processing: 0, ready: 0, failed: 0 });
const taskCounts = () => ({ queued: 0, running: 0, succeeded: 0, failed: 0, superseded: 0 });

export function overviewQuery(ownerId: string) {
  return Prisma.sql`
    WITH files AS (
      SELECT status, COUNT(*)::int AS count FROM documents
      WHERE owner_id = ${ownerId}::uuid AND deleted_at IS NULL GROUP BY status
    )
    SELECT (SELECT COUNT(*)::int FROM knowledge_bases WHERE owner_id = ${ownerId}::uuid) AS "knowledgeBaseCount",
      (SELECT COALESCE(SUM(count), 0)::int FROM files) AS "documentCount",
      (SELECT COALESCE(jsonb_object_agg(status, count), '{}'::jsonb) FROM files) AS "documentStatusCounts",
      (SELECT COUNT(*)::int FROM messages m JOIN conversations c ON c.id = m.conversation_id
       WHERE c.owner_id = ${ownerId}::uuid AND m.role = 'user') AS "questionCount"
  `;
}

export const systemStatsQuery = Prisma.sql`
  WITH accounts AS (SELECT status, COUNT(*)::int AS count FROM users GROUP BY status),
    files AS (SELECT status, COUNT(*)::int AS count FROM documents WHERE deleted_at IS NULL GROUP BY status),
    jobs AS (SELECT status, COUNT(*)::int AS count FROM async_tasks GROUP BY status)
  SELECT (SELECT COALESCE(SUM(count), 0)::int FROM accounts) AS "userCount",
    COALESCE((SELECT count FROM accounts WHERE status = 'active'), 0) AS "activeUserCount",
    COALESCE((SELECT count FROM accounts WHERE status = 'disabled'), 0) AS "disabledUserCount",
    (SELECT COUNT(*)::int FROM knowledge_bases) AS "knowledgeBaseCount",
    (SELECT COALESCE(SUM(count), 0)::int FROM files) AS "documentCount",
    (SELECT COALESCE(jsonb_object_agg(status, count), '{}'::jsonb) FROM files) AS "documentStatusCounts",
    (SELECT COALESCE(jsonb_object_agg(status, count), '{}'::jsonb) FROM jobs) AS "taskStatusCounts",
    COALESCE((SELECT count FROM jobs WHERE status = 'failed'), 0) AS "failedTaskCount"
`;

export function activityQuery(ownerId: string, { from, to }: ReturnType<typeof readActivityRange>) {
  return Prisma.sql`
    WITH bounds AS (
      SELECT ${from}::date AS first_day, ${to}::date AS last_day,
        (${from}::date::timestamp AT TIME ZONE ${timezone}) AS start_at,
        ((${to}::date + 1)::timestamp AT TIME ZONE ${timezone}) AS end_at
    ), questions AS (
      SELECT (m.created_at AT TIME ZONE ${timezone})::date AS day, COUNT(*)::int AS count
      FROM conversations c JOIN messages m ON m.conversation_id = c.id CROSS JOIN bounds b
      WHERE c.owner_id = ${ownerId}::uuid AND m.role = 'user' AND m.created_at >= b.start_at AND m.created_at < b.end_at
      GROUP BY 1
    ), documents_added AS (
      SELECT (d.created_at AT TIME ZONE ${timezone})::date AS day, COUNT(*)::int AS count
      FROM documents d CROSS JOIN bounds b
      WHERE d.owner_id = ${ownerId}::uuid AND d.created_at >= b.start_at AND d.created_at < b.end_at
      GROUP BY 1
    ), days AS (
      SELECT b.first_day + offset_day AS day FROM bounds b CROSS JOIN LATERAL
        generate_series(0, b.last_day - b.first_day) AS offset_day
    )
    SELECT to_char(days.day, 'YYYY-MM-DD') AS date, COALESCE(q.count, 0) AS "questionCount",
      COALESCE(d.count, 0) AS "newDocumentCount"
    FROM days LEFT JOIN questions q ON q.day = days.day LEFT JOIN documents_added d ON d.day = days.day
    ORDER BY days.day
  `;
}

@Provide()
export class StatisticsService {
  @Inject() prisma!: PrismaProvider;

  async overview(ownerId: string): Promise<StatisticsOverview> {
    const [row] = await this.prisma.client.$queryRaw<StatisticsOverview[]>(overviewQuery(ownerId));
    return { ...row, documentStatusCounts: { ...documentCounts(), ...row.documentStatusCounts } };
  }

  async activity(ownerId: string, range: ReturnType<typeof readActivityRange>): Promise<StatisticsActivity> {
    const items = await this.prisma.client.$queryRaw<StatisticsActivity['items']>(activityQuery(ownerId, range));
    return { ...range, timezone, items };
  }

  async system(): Promise<AdminStatistics> {
    const [row] = await this.prisma.client.$queryRaw<AdminStatistics[]>(systemStatsQuery);
    return { ...row, documentStatusCounts: { ...documentCounts(), ...row.documentStatusCounts },
      taskStatusCounts: { ...taskCounts(), ...row.taskStatusCounts } };
  }
}
