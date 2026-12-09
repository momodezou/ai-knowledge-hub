import { randomUUID } from 'node:crypto';
import type { DocumentTaskError, DocumentTaskType } from '@ai-knowledge-hub/shared';
import { Prisma, type OutboxState } from '../generated/prisma/client.js';
import type { DatabaseClient } from '../infrastructure/database/prisma.types.js';
import { batchSize, dispatchAttempts, leaseMs, type DocumentJob } from '../infrastructure/document-queue/handlers.js';
import { failIndexTask, hasRunLease, isCurrent, isTerminal, lockTaskContext, matchesWork, settleTask } from './task-store.js';

export type DispatchMode = 'deliver' | 'reconcile';
type IsolatedOutboxScope = { mode: 'isolated'; ownerId: string; outboxEventIds: readonly string[] };
export type OutboxScope = { mode: 'global' } | IsolatedOutboxScope;

export interface OutboxClaim extends DocumentJob {
  type: DocumentTaskType;
  state: OutboxState;
  leaseToken: string;
  attemptCount: number;
  canAdd: boolean;
}

export type DispatchError = 'QUEUE_UNAVAILABLE' | 'JOB_STATE_UNKNOWN' | 'DELIVERY_EXHAUSTED' |
  'JOB_MISSING' | 'JOB_TERMINATED' | 'TASK_SUPERSEDED' | 'TASK_MISMATCH' | 'TASK_FINISHED';

export const recheckMs = 60_000;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export class OutboxStore {
  private readonly isolatedScope?: IsolatedOutboxScope;

  constructor(private readonly db: DatabaseClient, scope: OutboxScope) {
    if (scope.mode === 'global') return;
    if (scope.mode !== 'isolated') throw new Error('Unknown Outbox scope.');
    const outboxEventIds = [...scope.outboxEventIds];
    if (typeof scope.ownerId !== 'string' || !uuidPattern.test(scope.ownerId) || !outboxEventIds.length ||
        outboxEventIds.some(id => typeof id !== 'string' || !uuidPattern.test(id))) {
      throw new Error('Isolated Outbox scope requires an owner UUID and a non-empty list of Outbox UUIDs.');
    }
    this.isolatedScope = {
      mode: 'isolated', ownerId: scope.ownerId.toLowerCase(),
      outboxEventIds: [...new Set(outboxEventIds.map(id => id.toLowerCase()))],
    };
  }

  allowsJob(outboxEventId: string): boolean {
    return !this.isolatedScope || this.isolatedScope.outboxEventIds.includes(outboxEventId);
  }

  async claim(types: readonly DocumentTaskType[], mode: DispatchMode): Promise<OutboxClaim[]> {
    if (types.length === 0) return [];
    const deliver = mode === 'deliver';
    const states = deliver
      ? Prisma.sql`(e.state = 'pending' OR (e.state = 'dispatching' AND e.lease_expires_at <= statement_timestamp()))`
      : Prisma.sql`e.state IN ('published', 'dead_letter') AND t.status IN ('queued', 'running')
        AND e.last_error_code IS DISTINCT FROM 'TASK_MISMATCH'`;
    // One statement, one short transaction. The queue is touched only after this statement commits.
    return this.db.$queryRaw<OutboxClaim[]>(Prisma.sql`
      WITH due AS (
        SELECT e.id, e.attempt_count < ${dispatchAttempts} AS can_add FROM outbox_events e
        JOIN async_tasks t ON t.id = e.task_id
        WHERE e.event_type IN (${Prisma.join(types.map(type => Prisma.sql`${type}::"AsyncTaskType"`))})
          AND (${states}) ${this.scopeSql()}
          AND e.next_attempt_at <= statement_timestamp()
          AND (e.lease_expires_at IS NULL OR e.lease_expires_at <= statement_timestamp())
        ORDER BY e.next_attempt_at, e.id
        LIMIT ${batchSize} FOR UPDATE OF e SKIP LOCKED
      ), claimed AS (
        UPDATE outbox_events e SET
          state = ${deliver ? Prisma.sql`'dispatching'::"OutboxState"` : Prisma.sql`e.state`},
          lease_token = ${randomUUID()}::uuid,
          lease_expires_at = statement_timestamp() + ${leaseMs} * INTERVAL '1 millisecond',
          attempt_count = e.attempt_count + CASE WHEN ${deliver} AND due.can_add THEN 1 ELSE 0 END,
          updated_at = statement_timestamp()
        FROM due WHERE e.id = due.id
        RETURNING e.*, due.can_add
      )
      SELECT id AS "outboxEventId", task_id AS "taskId", document_id AS "documentId",
        content_version AS "contentVersion", event_type::text AS type, state::text AS state,
        lease_token AS "leaseToken", attempt_count AS "attemptCount", can_add AS "canAdd"
      FROM claimed ORDER BY next_attempt_at, id
    `);
  }

  async review(claim: OutboxClaim): Promise<'ready' | 'busy' | 'handled'> {
    return this.db.$transaction(async tx => {
      if (!(await this.canAdvance(tx, claim))) return 'handled';
      const work = await lockTaskContext(tx, claim.outboxEventId, this.isolatedScope?.ownerId);
      if (!work || !matchesWork(work, claim.type, claim)) {
        await this.finishReview(tx, claim, 'TASK_MISMATCH');
        return 'handled';
      }
      if (isTerminal(work.status)) {
        if (claim.state === 'published' || work.status === 'succeeded') {
          // A worker may finish before the dispatcher records the Queue.add confirmation.
          await tx.outboxEvent.updateMany({ where: this.leaseWhere(claim), data: {
            state: 'published', leaseToken: null, leaseExpiresAt: null, lastErrorCode: null,
            ...(claim.state === 'published' ? {} : { publishedAt: work.now }),
          } });
        } else {
          await this.finishReview(tx, claim, 'TASK_FINISHED');
        }
        return 'handled';
      }
      if (hasRunLease(work)) return 'busy';
      if (isCurrent(work)) return 'ready';
      await settleTask(tx, work, 'superseded', null);
      await this.finishReview(tx, claim, 'TASK_SUPERSEDED');
      return 'handled';
    });
  }

  async published(claim: OutboxClaim, next: Date): Promise<void> {
    await this.move(claim, 'published', next, null, claim.state === 'published' ? undefined : new Date());
  }

  async pending(claim: OutboxClaim, next: Date, reason: DispatchError): Promise<void> {
    await this.move(claim, 'pending', next, reason, null);
  }

  async deadLetter(claim: OutboxClaim, next: Date, reason: DispatchError): Promise<void> {
    await this.move(claim, 'dead_letter', next, reason);
  }

  async postpone(claim: OutboxClaim, next: Date, reason?: DispatchError): Promise<void> {
    await this.move(claim, claim.state === 'dispatching' ? 'pending' : claim.state, next, reason);
  }

  async fail(claim: OutboxClaim, next: Date, error: DocumentTaskError, reason: DispatchError): Promise<void> {
    await this.db.$transaction(async tx => {
      if (!(await this.canAdvance(tx, claim))) return;
      const work = await lockTaskContext(tx, claim.outboxEventId, this.isolatedScope?.ownerId);
      if (!work || !matchesWork(work, claim.type, claim)) {
        await this.finishReview(tx, claim, 'TASK_MISMATCH');
      } else if (isTerminal(work.status)) {
        await this.finishReview(tx, claim, 'TASK_FINISHED');
      } else if (hasRunLease(work)) {
        await tx.outboxEvent.updateMany({ where: this.leaseWhere(claim), data: {
          nextAttemptAt: next, leaseToken: null, leaseExpiresAt: null,
        } });
      } else if (!isCurrent(work)) {
        await settleTask(tx, work, 'superseded', null);
        await this.finishReview(tx, claim, 'TASK_SUPERSEDED');
      } else {
        await failIndexTask(tx, work, error);
        await this.finishReview(tx, claim, reason);
      }
    });
  }

  private async move(claim: OutboxClaim, state: OutboxState, nextAttemptAt: Date, lastErrorCode?: DispatchError | null,
    publishedAt?: Date | null) {
    await this.db.outboxEvent.updateMany({
      where: { ...this.leaseWhere(claim), leaseExpiresAt: { gt: new Date() } },
      data: { state, leaseToken: null, leaseExpiresAt: null, nextAttemptAt, lastErrorCode, publishedAt },
    });
  }

  private async finishReview(tx: Prisma.TransactionClient, claim: OutboxClaim, lastErrorCode: DispatchError) {
    await tx.outboxEvent.updateMany({ where: this.leaseWhere(claim), data: {
      state: 'dead_letter', leaseToken: null, leaseExpiresAt: null, lastErrorCode,
    } });
  }

  private scopeSql() {
    const scope = this.isolatedScope;
    if (!scope) return Prisma.empty;
    const ids = Prisma.join(scope.outboxEventIds.map(id => Prisma.sql`${id}::uuid`));
    return Prisma.sql`AND e.id IN (${ids}) AND EXISTS (
      SELECT 1 FROM async_tasks scoped_task WHERE scoped_task.id = e.task_id AND scoped_task.owner_id = ${scope.ownerId}::uuid
    )`;
  }

  private leaseWhere(claim: OutboxClaim): Prisma.OutboxEventWhereInput {
    const lease = { id: claim.outboxEventId, state: claim.state, leaseToken: claim.leaseToken };
    const scope = this.isolatedScope;
    if (!scope) return lease;
    return { ...lease, id: { equals: claim.outboxEventId, in: [...scope.outboxEventIds] }, task: { ownerId: scope.ownerId } };
  }

  private async canAdvance(tx: Prisma.TransactionClient, claim: OutboxClaim): Promise<boolean> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT e.id FROM outbox_events e WHERE e.id = ${claim.outboxEventId}::uuid AND e.state = ${claim.state}::"OutboxState"
        AND e.lease_token = ${claim.leaseToken}::uuid AND e.lease_expires_at > clock_timestamp()
        ${this.scopeSql()} FOR UPDATE OF e
    `);
    return rows.length > 0;
  }
}
