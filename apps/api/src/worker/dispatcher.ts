import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentTaskType } from '@ai-knowledge-hub/shared';
import { dispatchAttempts, pollMs, type DocumentJob } from '../infrastructure/document-queue/handlers.js';
import { recheckMs, type DispatchMode, type OutboxClaim, type OutboxStore } from './outbox-store.js';

export type JobPresence = 'missing' | 'pending' | 'failed' | 'completed' | 'unknown';

export interface DispatchQueue {
  add(type: DocumentTaskType, job: DocumentJob): Promise<void>;
  lookup(id: string): Promise<JobPresence>;
}

type DispatcherStore = Pick<OutboxStore, 'claim' | 'review' | 'published' | 'pending' | 'deadLetter' | 'postpone' | 'fail'>;

export class OutboxDispatcher {
  private readonly shutdown = new AbortController();
  private running?: Promise<void>;

  constructor(private readonly store: DispatcherStore, private readonly queue: DispatchQueue,
    private readonly types: readonly DocumentTaskType[], private readonly log: (message: string) => void,
    private readonly clock = Date.now) {}

  start(): void {
    if (!this.running && this.types.length && !this.shutdown.signal.aborted) this.running = this.loop();
  }

  stop(): void { this.shutdown.abort(); }
  async drained(): Promise<void> { await this.running; }

  async runOnce(): Promise<void> {
    if (!this.types.length || this.shutdown.signal.aborted) return;
    for (const mode of ['deliver', 'reconcile'] as const) {
      if (this.shutdown.signal.aborted) break;
      const claims = await this.store.claim(this.types, mode);
      for (const claim of claims) {
        try { await this.process(claim, mode); }
        catch { this.log('Document Outbox state write failed; lease recovery will retry.'); }
      }
    }
  }

  private next(milliseconds: number) { return new Date(this.clock() + milliseconds); }

  private async loop() {
    while (!this.shutdown.signal.aborted) {
      try { await this.runOnce(); }
      catch { this.log('Document Outbox polling failed.'); }
      await sleep(pollMs, undefined, { signal: this.shutdown.signal }).catch(() => undefined);
    }
  }

  private async process(claim: OutboxClaim, mode: DispatchMode) {
    const review = await this.store.review(claim);
    const next = this.next(recheckMs);
    if (review === 'handled') return;
    if (review === 'busy') {
      await this.store.postpone(claim, next);
      return;
    }

    // Query the same job ID before retries and before declaring a published job missing.
    let presence: JobPresence = 'missing';
    const lookedUp = mode === 'reconcile' || claim.attemptCount > 1 || !claim.canAdd;
    if (lookedUp) {
      try { presence = await this.queue.lookup(claim.outboxEventId); }
      catch {
        if (mode === 'deliver') await this.deliveryFailure(claim);
        else await this.store.postpone(claim, next, 'QUEUE_UNAVAILABLE');
        return;
      }
    }

    if (presence === 'unknown') {
      if (mode === 'deliver') await this.deliveryFailure(claim);
      else await this.store.postpone(claim, next, 'JOB_STATE_UNKNOWN');
    } else if (presence === 'pending') {
      await this.store.published(claim, next);
    } else if (presence === 'failed' || presence === 'completed') {
      await this.store.fail(claim, next, 'DOCUMENT_TASK_FAILED', 'JOB_TERMINATED');
    } else if (mode === 'reconcile') {
      if (claim.attemptCount < dispatchAttempts) await this.store.pending(claim, this.next(0), 'JOB_MISSING');
      else await this.store.fail(claim, next,
        claim.state === 'dead_letter' ? 'DOCUMENT_DISPATCH_FAILED' : 'DOCUMENT_JOB_LOST', 'JOB_MISSING');
    } else if (!claim.canAdd) {
      await this.store.deadLetter(claim, next, 'DELIVERY_EXHAUSTED');
      this.log('Document Outbox reached its delivery limit.');
    } else {
      const { outboxEventId, taskId, documentId, contentVersion } = claim;
      // Recheck after the Redis lookup so a new version or archive cannot reuse its result.
      if (lookedUp) {
        const latest = await this.store.review(claim);
        if (latest === 'handled') return;
        if (latest === 'busy') {
          await this.store.postpone(claim, next);
          return;
        }
      }
      try { await this.queue.add(claim.type, { outboxEventId, taskId, documentId, contentVersion }); }
      catch {
        await this.deliveryFailure(claim);
        return;
      }
      // A database error here must leave the delivery lease for same-ID recovery.
      await this.store.published(claim, next);
    }
  }

  private async deliveryFailure(claim: OutboxClaim) {
    if (claim.attemptCount >= dispatchAttempts) {
      await this.store.deadLetter(claim, this.next(recheckMs), 'DELIVERY_EXHAUSTED');
      this.log('Document Outbox reached its delivery limit.');
    } else {
      const delay = pollMs * 2 ** (claim.attemptCount - 1);
      await this.store.pending(claim, this.next(delay + Math.floor(Math.random() * pollMs)), 'QUEUE_UNAVAILABLE');
    }
  }
}
