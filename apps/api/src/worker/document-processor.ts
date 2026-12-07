import { DelayedError, UnrecoverableError } from 'bullmq';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentTaskError, DocumentTaskType } from '@ai-knowledge-hub/shared';
import {
  jobAttempts, leaseMs, parseDocumentJob, PermanentDocumentTaskError, pollMs, type DocumentHandlers, type DocumentJob, type PublishDocumentResult,
} from '../infrastructure/document-queue/handlers.js';
import type { RunOutcome, TaskStore } from './task-store.js';

export { PermanentDocumentTaskError } from '../infrastructure/document-queue/handlers.js';

interface Execution {
  id?: string;
  name: string;
  data: unknown;
  attemptsMade: number;
  opts: { attempts?: number };
  moveToDelayed(timestamp: number, token?: string): Promise<void>;
}

type ExecutionStore = Pick<TaskStore, 'claim' | 'renew' | 'finish'>;

function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Document handler deadline or lease expired.'));
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    void work.then(resolve, reject).then(() => signal.removeEventListener('abort', abort));
  });
}

export class DocumentProcessor {
  constructor(private readonly store: ExecutionStore, private readonly handlers: DocumentHandlers,
    private readonly log: (message: string) => void) {}

  async process(delivery: Execution, queueToken?: string): Promise<void> {
    const job = parseDocumentJob(delivery.data);
    if (!job || delivery.id !== job.outboxEventId) throw new UnrecoverableError('Invalid document job.');
    const type = delivery.name as DocumentTaskType;
    const handler = this.handlers.get(type);
    if (!handler) {
      if (!this.handlers.size) return;
      // A shared queue can still contain work from an earlier deployment's enabled types.
      return this.defer(delivery, queueToken, Date.now() + leaseMs);
    }

    let claim;
    try { claim = await this.store.claim(type, job); }
    catch { throw new Error('Document task claim unavailable.'); }
    if (claim.kind === 'invalid') throw new UnrecoverableError('Document job association mismatch.');
    if (claim.kind === 'skip') return;
    if (claim.kind === 'busy') return this.defer(delivery, queueToken, +claim.until + 250);
    if (claim.kind !== 'run') return;

    const control = new AbortController();
    const stopRenewal = new AbortController();
    const deadline = AbortSignal.any([control.signal, AbortSignal.timeout(5 * 60_000)]);
    const heartbeat = this.renew(job, claim.token, control, stopRenewal.signal);
    let publish: void | PublishDocumentResult = undefined;
    let failure: 'retry' | 'terminal' | undefined;
    let reason: DocumentTaskError = 'DOCUMENT_TASK_FAILED';
    try {
      publish = await untilAborted(Promise.resolve().then(() => handler({ ...job, ownerId: claim.ownerId }, deadline)), deadline);
    } catch (error) {
      failure = error instanceof PermanentDocumentTaskError ? 'terminal' : 'retry';
      if (error instanceof PermanentDocumentTaskError) reason = error.code;
    } finally {
      stopRenewal.abort();
      await heartbeat;
    }

    if (control.signal.aborted) return this.defer(delivery, queueToken, Date.now() + pollMs);
    if (!failure) {
      try {
        const result = await this.store.finish(job, claim.token, { status: 'succeeded', publish: publish || undefined });
        if (result === 'lost') return this.defer(delivery, queueToken, Date.now() + pollMs);
        return;
      } catch { failure = 'retry'; }
    }

    const attempts = Math.min(delivery.opts.attempts ?? jobAttempts, jobAttempts);
    const terminal = failure === 'terminal' || delivery.attemptsMade + 1 >= attempts;
    const outcome: RunOutcome = { status: terminal ? 'failed' : 'queued', reason };
    let result;
    try { result = await this.store.finish(job, claim.token, outcome); }
    catch { throw new Error('Document task finalization unavailable.'); }
    if (result === 'lost') return this.defer(delivery, queueToken, Date.now() + pollMs);
    if (result === 'superseded') return;
    this.log(terminal ? 'Document task failed.' : 'Document task will retry.');
    if (terminal) throw new UnrecoverableError('Document task failed.');
    throw new Error('Document task will retry.');
  }

  private async defer(delivery: Execution, token: string | undefined, until: number): Promise<never> {
    if (!token) throw new Error('Document queue lease unavailable.');
    try { await delivery.moveToDelayed(Math.max(Date.now() + 1_000, until), token); }
    catch {
      // BullMQ's stalled recovery owns the job when its Redis token no longer matches.
      throw new DelayedError();
    }
    throw new DelayedError();
  }

  private async renew(job: DocumentJob, token: string, control: AbortController, done: AbortSignal) {
    while (!done.aborted) {
      await sleep(leaseMs / 3, undefined, { signal: done }).catch(() => undefined);
      if (done.aborted) return;
      try { if (await this.store.renew(job.taskId, token)) continue; }
      catch { this.log('Document execution lease renewal unavailable.'); }
      control.abort();
      return;
    }
  }
}
