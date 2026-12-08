import { randomUUID } from 'node:crypto';
import type { AsyncTaskStatus, DocumentTaskError, DocumentTaskType } from '@ai-knowledge-hub/shared';
import { Prisma } from '../generated/prisma/client.js';
import type { DatabaseClient } from '../infrastructure/database/prisma.types.js';
import { leaseMs, type DocumentJob, type PublishDocumentResult } from '../infrastructure/document-queue/handlers.js';

export interface TaskContext extends DocumentJob {
  type: DocumentTaskType;
  eventType: DocumentTaskType;
  ownerId: string;
  knowledgeBaseId: string;
  resourceId: string;
  resourceVersion: number;
  currentVersion: number;
  deletedAt: Date | null;
  archivedAt: Date | null;
  status: AsyncTaskStatus;
  runToken: string | null;
  runLeaseExpiresAt: Date | null;
  deliveryAttempts: number;
  now: Date;
}

export type RunClaim = { kind: 'skip' | 'invalid' } | { kind: 'busy'; until: Date } |
  { kind: 'run'; token: string; ownerId: string };
export type RunOutcome = { status: 'succeeded'; publish?: PublishDocumentResult } |
  { status: 'queued' | 'failed'; reason: DocumentTaskError };
export type RunFinish = 'updated' | 'superseded' | 'lost';

export function isTerminal(status: AsyncTaskStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'superseded';
}

export function hasRunLease(work: TaskContext): boolean {
  return work.status === 'running' && !!work.runToken && !!work.runLeaseExpiresAt && work.runLeaseExpiresAt > work.now;
}

export function matchesWork(work: TaskContext, type: DocumentTaskType, job: DocumentJob): boolean {
  return work.type === type && work.eventType === type && work.taskId === job.taskId &&
    work.documentId === job.documentId && work.resourceId === job.documentId &&
    work.contentVersion === job.contentVersion && work.resourceVersion === job.contentVersion;
}

export function isCurrent(work: TaskContext): boolean {
  return !work.deletedAt && !work.archivedAt && work.currentVersion === work.contentVersion;
}

async function readWork(tx: Prisma.TransactionClient, id: string, ownerId: string | undefined, lock = false) {
  const [work] = await tx.$queryRaw<TaskContext[]>(Prisma.sql`
    SELECT e.id AS "outboxEventId", t.id AS "taskId", e.document_id AS "documentId", e.content_version AS "contentVersion",
      e.event_type::text AS "eventType", t.type::text AS type, t.owner_id AS "ownerId", d.knowledge_base_id AS "knowledgeBaseId",
      t.resource_id AS "resourceId", t.resource_version AS "resourceVersion", d.content_version AS "currentVersion",
      d.deleted_at AS "deletedAt", b.archived_at AS "archivedAt", t.status::text AS status,
      t.run_token AS "runToken", t.run_lease_expires_at AS "runLeaseExpiresAt",
      e.attempt_count AS "deliveryAttempts", clock_timestamp() AS now
    FROM outbox_events e JOIN async_tasks t ON t.id = e.task_id
    JOIN documents d ON d.id = t.resource_id AND d.owner_id = t.owner_id
    JOIN knowledge_bases b ON b.id = d.knowledge_base_id AND b.owner_id = d.owner_id
    WHERE e.id = ${id}::uuid ${ownerId ? Prisma.sql`AND t.owner_id = ${ownerId}::uuid` : Prisma.empty}
    ${lock ? Prisma.sql`FOR NO KEY UPDATE OF d, t` : Prisma.empty}
  `);
  return work;
}

export async function lockTaskContext(tx: Prisma.TransactionClient, id: string, ownerId?: string) {
  const scope = await readWork(tx, id, ownerId);
  if (!scope) return undefined;
  // Match document saving's lock order so archive and version changes serialize with publication.
  await tx.$queryRaw`SELECT id FROM knowledge_bases WHERE id = ${scope.knowledgeBaseId}::uuid AND owner_id = ${scope.ownerId}::uuid FOR SHARE`;
  // State changes preserve task IDs and can coexist with the AI log foreign-key check.
  return readWork(tx, id, ownerId, true);
}

export async function settleTask(tx: Prisma.TransactionClient, work: TaskContext, status: AsyncTaskStatus, errorCode: DocumentTaskError | null) {
  await tx.asyncTask.update({ where: { id: work.taskId, ownerId: work.ownerId }, data: {
    status, errorCode, runToken: null, runLeaseExpiresAt: null,
  } });
}

async function indexStatus(tx: Prisma.TransactionClient, work: TaskContext, status: 'queued' | 'processing' | 'failed',
  errorCode: DocumentTaskError | null) {
  if (work.type !== 'reindex_document' && work.type !== 'embed_document') return;
  await tx.document.update({ where: { id: work.documentId, ownerId: work.ownerId }, data: { status, errorCode } });
}

export async function failIndexTask(tx: Prisma.TransactionClient, work: TaskContext, reason: DocumentTaskError) {
  await settleTask(tx, work, 'failed', reason);
  await indexStatus(tx, work, 'failed', reason);
}

class ExpiredExecution extends Error {}

export class TaskStore {
  constructor(private readonly db: DatabaseClient, private readonly ownerId?: string) {}

  async claim(type: DocumentTaskType, job: DocumentJob): Promise<RunClaim> {
    return this.db.$transaction(async tx => {
      const work = await lockTaskContext(tx, job.outboxEventId, this.ownerId);
      if (!work) return { kind: 'skip' };
      if (!matchesWork(work, type, job) || work.deliveryAttempts < 1) return { kind: 'invalid' };
      if (isTerminal(work.status)) return { kind: 'skip' };
      if (hasRunLease(work)) return { kind: 'busy', until: work.runLeaseExpiresAt! };
      if (!isCurrent(work)) {
        await settleTask(tx, work, 'superseded', null);
        return { kind: 'skip' };
      }
      const token = randomUUID();
      await tx.asyncTask.update({ where: { id: work.taskId, ownerId: work.ownerId }, data: {
        status: 'running', errorCode: null, runToken: token, runLeaseExpiresAt: new Date(+work.now + leaseMs),
      } });
      await indexStatus(tx, work, 'processing', null);
      return { kind: 'run', token, ownerId: work.ownerId };
    });
  }

  async renew(taskId: string, token: string): Promise<boolean> {
    return await this.db.$executeRaw`
      UPDATE async_tasks SET run_lease_expires_at = clock_timestamp() + ${leaseMs} * interval '1 millisecond',
        updated_at = clock_timestamp()
      WHERE id = ${taskId}::uuid AND run_token = ${token}::uuid AND status = 'running' AND run_lease_expires_at > clock_timestamp()
    ` === 1;
  }

  async finish(job: DocumentJob, token: string, outcome: RunOutcome): Promise<RunFinish> {
    try {
      return await this.db.$transaction(async tx => {
        const work = await lockTaskContext(tx, job.outboxEventId, this.ownerId);
        if (!work || work.runToken !== token || !hasRunLease(work) || !matchesWork(work, work.type, job)) return 'lost';
        const current = isCurrent(work);
        const status = current ? outcome.status : 'superseded';
        const code = current && outcome.status === 'failed' ? outcome.reason : null;
        if (current && outcome.status === 'succeeded') await outcome.publish?.(tx);
        const updated = await tx.$executeRaw`
          UPDATE async_tasks SET status = ${status}::"AsyncTaskStatus", error_code = ${code}::text,
            run_token = NULL, run_lease_expires_at = NULL, updated_at = clock_timestamp()
          WHERE id = ${job.taskId}::uuid AND owner_id = ${work.ownerId}::uuid AND run_token = ${token}::uuid
            AND status = 'running' AND run_lease_expires_at > clock_timestamp()
        `;
        if (updated !== 1) throw new ExpiredExecution();
        if (current && outcome.status !== 'succeeded') await indexStatus(tx, work, outcome.status, code);
        return current ? 'updated' : 'superseded';
      });
    } catch (error) {
      if (error instanceof ExpiredExecution) return 'lost';
      throw error;
    }
  }
}
