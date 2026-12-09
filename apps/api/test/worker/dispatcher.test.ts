import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { DatabaseClient } from '../../src/infrastructure/database/prisma.types.js';
import { dispatchAttempts, type DocumentJob } from '../../src/infrastructure/document-queue/handlers.js';
import { OutboxDispatcher, type DispatchQueue, type JobPresence } from '../../src/worker/dispatcher.js';
import { OutboxStore, type DispatchMode, type OutboxClaim } from '../../src/worker/outbox-store.js';

const now = Date.parse('2026-12-06T12:00:00Z');
const task: OutboxClaim = {
  outboxEventId: '00000000-0000-4000-8000-000000000001', taskId: '00000000-0000-4000-8000-000000000002',
  documentId: '00000000-0000-4000-8000-000000000003', contentVersion: 1, type: 'reindex_document',
  state: 'dispatching', attemptCount: 1, canAdd: true,
  leaseToken: '00000000-0000-4000-8000-000000000004',
};

function setup() {
  const changes: { method: string; args: unknown[] }[] = [];
  const jobs: DocumentJob[] = [];
  const claims: Record<DispatchMode, OutboxClaim[]> = { deliver: [{ ...task }], reconcile: [] };
  let review: 'ready' | 'busy' | 'handled' = 'ready';
  let presence: JobPresence | Error = 'missing';
  let addFailure: Error | undefined;
  let confirmFailure: Error | undefined;
  const note = (method: string, args: unknown[]) => { changes.push({ method, args }); };
  const store = {
    async claim(_types: unknown, mode: DispatchMode) { return claims[mode].splice(0); },
    async review() { return review; },
    async published(...args: unknown[]) {
      if (confirmFailure) throw confirmFailure;
      note('published', args);
    },
    async pending(...args: unknown[]) { note('pending', args); },
    async deadLetter(...args: unknown[]) { note('deadLetter', args); },
    async postpone(...args: unknown[]) { note('postpone', args); },
    async fail(...args: unknown[]) { note('fail', args); },
  };
  const queue: DispatchQueue = {
    async add(_type, job) {
      if (addFailure) throw addFailure;
      jobs.push(job);
    },
    async lookup() {
      if (presence instanceof Error) throw presence;
      return presence;
    },
  };
  const messages: string[] = [];
  return {
    changes, jobs, claims, messages,
    dispatcher: new OutboxDispatcher(store, queue, ['reindex_document'], message => messages.push(message), () => now),
    disabled: new OutboxDispatcher(store, queue, [], () => {}),
    setReview(value: typeof review) { review = value; },
    setPresence(value: typeof presence) { presence = value; },
    failAdd(value: Error) { addFailure = value; },
    failConfirm(value?: Error) { confirmFailure = value; },
  };
}

describe('Document Outbox dispatcher', () => {
  it('uses one bounded skip-locked statement and does not query without handlers', async () => {
    const statements: { sql: string; values: unknown[] }[] = [];
    const store = new OutboxStore({
      async $queryRaw(statement: typeof statements[number]) { statements.push(statement); return []; },
    } as unknown as DatabaseClient, { mode: 'global' });
    await store.claim([], 'deliver');
    assert.equal(statements.length, 0);
    await store.claim(['reindex_document'], 'deliver');
    await store.claim(['reindex_document'], 'reconcile');
    assert.match(statements[0].sql, /FOR UPDATE OF e SKIP LOCKED/);
    assert.match(statements[0].sql, /state = 'dispatching' AND e\.lease_expires_at <= statement_timestamp\(\)/);
    assert.match(statements[1].sql, /state IN \('published', 'dead_letter'\)/);
    assert.ok(statements[0].values.includes(10));
  });

  it('sends only IDs/version once and confirms the claimed event', async () => {
    const fixture = setup();
    await fixture.disabled.runOnce();
    assert.equal(fixture.jobs.length, 0);
    await Promise.all([fixture.dispatcher.runOnce(), fixture.dispatcher.runOnce()]);
    assert.deepEqual(fixture.jobs, [{
      outboxEventId: task.outboxEventId, taskId: task.taskId, documentId: task.documentId, contentVersion: 1,
    }]);
    assert.equal(fixture.changes[0].method, 'published');
    assert.equal((fixture.changes[0].args[0] as OutboxClaim).leaseToken, task.leaseToken);
  });

  it('backs off failed add and sends exhausted delivery to dead letter', async () => {
    const fixture = setup();
    fixture.failAdd(new Error('private driver failure'));
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.changes[0].method, 'pending');
    const next = fixture.changes[0].args[1] as Date;
    assert.ok(+next >= now + 5_000 && +next < now + 10_000);
    fixture.claims.deliver.push({ ...task, attemptCount: dispatchAttempts });
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.changes[1].method, 'deadLetter');
    assert.ok(fixture.messages.every(message => !message.includes('private')));
  });

  it('keeps the lease after a failed confirmation, then recovers with the same Redis ID', async () => {
    const fixture = setup();
    fixture.failConfirm(new Error('database unavailable'));
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.jobs.length, 1);
    assert.equal(fixture.changes.length, 0);
    fixture.failConfirm();
    fixture.setPresence('pending');
    fixture.claims.deliver.push({ ...task, leaseToken: 'renewed', attemptCount: 2 });
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.jobs.length, 1);
    assert.equal(fixture.changes[0].method, 'published');
  });

  it('distinguishes Redis query failure from a confirmed missing or terminal job', async () => {
    const fixture = setup();
    fixture.claims.deliver.length = 0;
    const published = { ...task, state: 'published' } as const;
    fixture.claims.reconcile.push(published);
    fixture.setPresence(new Error('Redis unreachable'));
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.changes[0].method, 'postpone');
    fixture.claims.reconcile.push(published);
    fixture.setPresence('missing');
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.changes[1].method, 'pending');
    fixture.claims.reconcile.push({ ...published, attemptCount: dispatchAttempts });
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.changes[2].method, 'fail');
    fixture.claims.reconcile.push(published);
    fixture.setPresence('failed');
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.changes[3].method, 'fail');
  });

  it('does not enqueue work that the store already settled or an execution is holding', async () => {
    const fixture = setup();
    fixture.setReview('handled');
    await fixture.dispatcher.runOnce();
    fixture.claims.deliver.push(task);
    fixture.setReview('busy');
    await fixture.dispatcher.runOnce();
    assert.equal(fixture.jobs.length, 0);
    assert.equal(fixture.changes[0].method, 'postpone');
  });

  it('stops new claims while letting the current delivery and confirmation drain', async () => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const calls: string[] = [];
    const store = {
      async claim(_types: unknown, mode: DispatchMode) { calls.push(mode); return [task]; },
      async review() { return 'ready' as const; },
      async published() { calls.push('confirmed'); },
      async pending() {}, async postpone() {}, async deadLetter() {}, async fail() {},
    };
    const queue: DispatchQueue = {
      async add() { entered.resolve(); await gate.promise; },
      async lookup() { return 'missing'; },
    };
    const dispatcher = new OutboxDispatcher(store, queue, ['reindex_document'], () => {});
    dispatcher.start();
    await entered.promise;
    dispatcher.stop();
    gate.resolve();
    await dispatcher.drained();
    assert.deepEqual(calls, ['deliver', 'confirmed']);
  });
});
