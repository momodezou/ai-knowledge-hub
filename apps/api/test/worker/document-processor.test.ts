import assert from 'node:assert/strict';
import { DelayedError, UnrecoverableError } from 'bullmq';
import { describe, it } from 'mocha';
import type { DocumentHandlers } from '../../src/infrastructure/document-queue/handlers.js';
import { DocumentProcessor, PermanentDocumentTaskError } from '../../src/worker/document-processor.js';
import type { RunClaim, RunFinish, RunOutcome } from '../../src/worker/task-store.js';

const payload = {
  outboxEventId: '00000000-0000-4000-8000-000000000001', taskId: '00000000-0000-4000-8000-000000000002',
  documentId: '00000000-0000-4000-8000-000000000003', contentVersion: 1,
};

function fixture() {
  let claim: RunClaim = { kind: 'run', token: 'database-token', ownerId: 'fixture-owner' };
  let result: RunFinish = 'updated';
  let handlerFailure: Error | undefined;
  let handled = 0;
  const outcomes: RunOutcome[] = [];
  const delayed: Array<{ when: number; token?: string }> = [];
  const logs: string[] = [];
  const store = {
    async claim() { return claim; },
    async renew() { return true; },
    async finish(_job: unknown, token: string, outcome: RunOutcome) {
      assert.equal(token, 'database-token');
      outcomes.push(outcome);
      return result;
    },
  };
  const handlers: DocumentHandlers = new Map([['reindex_document', async job => {
    assert.equal(job.ownerId, 'fixture-owner');
    handled++;
    if (handlerFailure) throw handlerFailure;
  }]]);
  const processor = new DocumentProcessor(store, handlers, message => logs.push(message));
  const job = {
    id: payload.outboxEventId, name: 'reindex_document', data: payload, opts: { attempts: 3 }, attemptsMade: 0,
    async moveToDelayed(when: number, token?: string) { delayed.push({ when, token }); },
  };
  return {
    job, processor, store, outcomes, delayed, logs, get handled() { return handled; },
    setClaim(value: RunClaim) { claim = value; },
    setResult(value: RunFinish) { result = value; },
    fail(value: Error) { handlerFailure = value; },
  };
}

describe('Document queue processor', () => {
  it('validates the job ID and never claims an unsupported handler', async () => {
    const f = fixture();
    await assert.rejects(f.processor.process({ ...f.job, id: 'wrong-id' }), UnrecoverableError);
    await new DocumentProcessor(f.store, new Map(), () => {}).process(f.job);
    assert.equal(f.handled, 0);
    assert.equal(f.outcomes.length, 0);
  });

  it('acknowledges terminal or superseded work and delays duplicate leases without a handler call', async () => {
    const f = fixture();
    f.setClaim({ kind: 'skip' });
    await f.processor.process(f.job);
    const until = new Date(Date.now() + 10_000);
    f.setClaim({ kind: 'busy', until });
    await assert.rejects(f.processor.process(f.job, 'redis-lease'), DelayedError);
    assert.equal(f.handled, 0);
    assert.deepEqual(f.outcomes, []);
    assert.deepEqual(f.delayed, [{ when: +until + 250, token: 'redis-lease' }]);
  });

  it('releases for retry and ends on the final or permanent failure using safe errors', async () => {
    const f = fixture();
    f.fail(new Error('private fixture content'));
    await assert.rejects(f.processor.process(f.job), /^Error: Document task will retry\.$/);
    await assert.rejects(f.processor.process({ ...f.job, attemptsMade: 2 }), UnrecoverableError);
    f.fail(new PermanentDocumentTaskError('private fixture content'));
    await assert.rejects(f.processor.process(f.job), UnrecoverableError);
    assert.deepEqual(f.outcomes.map(outcome => outcome.status), ['queued', 'failed', 'failed']);
    assert.ok(f.logs.every(message => !message.includes('private')));
  });

  it('does not acknowledge a success when the database lease was lost', async () => {
    const f = fixture();
    f.setResult('lost');
    await assert.rejects(f.processor.process(f.job, 'redis-lease'), DelayedError);
    assert.equal(f.delayed.length, 1);
  });
});
