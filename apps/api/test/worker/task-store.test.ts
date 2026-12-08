import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { DatabaseClient } from '../../src/infrastructure/database/prisma.types.js';
import { TaskStore, type TaskContext } from '../../src/worker/task-store.js';

const job = {
  outboxEventId: '00000000-0000-4000-8000-000000000001', taskId: '00000000-0000-4000-8000-000000000002',
  documentId: '00000000-0000-4000-8000-000000000003', contentVersion: 1,
};
const now = new Date('2026-12-06T12:00:00Z');
const live: TaskContext = {
  ...job, type: 'reindex_document', eventType: 'reindex_document', ownerId: 'owner', knowledgeBaseId: 'base',
  resourceId: job.documentId, resourceVersion: 1, currentVersion: 1, deletedAt: null, archivedAt: null,
  status: 'running', runToken: 'current-lease', runLeaseExpiresAt: new Date(+now + 1_000), deliveryAttempts: 1, now,
};

function lockedFixture(work: TaskContext) {
  const updated: unknown[] = [];
  const queries: string[] = [];
  const tx = {
    async $queryRaw(statement: { sql?: string }) {
      if (!statement.sql) return [{ id: 'base' }];
      queries.push(statement.sql);
      return [work];
    },
    async $executeRaw() { return 0; },
    asyncTask: { async update({ data }: { data: unknown }) { updated.push(data); } },
    document: { async update() { throw new Error('Stale document status must not change.'); } },
  };
  const db = { async $transaction<T>(callback: (value: typeof tx) => Promise<T>) { return callback(tx); } };
  return { store: new TaskStore(db as unknown as DatabaseClient), updated, queries };
}

describe('Document execution state store', () => {
  it('does not run terminal work or let stale resources change the document status', async () => {
    const terminal = lockedFixture({ ...live, status: 'succeeded' });
    assert.deepEqual(await terminal.store.claim('reindex_document', job), { kind: 'skip' });
    assert.equal(terminal.updated.length, 0);
    for (const change of [{ currentVersion: 2 }, { deletedAt: now }, { archivedAt: now }]) {
      const f = lockedFixture({ ...live, ...change, status: 'queued', runToken: null, runLeaseExpiresAt: null });
      assert.deepEqual(await f.store.claim('reindex_document', job), { kind: 'skip' });
      assert.deepEqual(f.updated, [{ status: 'superseded', errorCode: null, runToken: null, runLeaseExpiresAt: null }]);
    }
  });

  it('does not publish results for replaced or expired tokens even if status still says running', async () => {
    for (const work of [{ ...live }, { ...live, runLeaseExpiresAt: now }]) {
      const f = lockedFixture(work);
      let calls = 0;
      const token = work.runLeaseExpiresAt === now ? 'current-lease' : 'old-lease';
      assert.equal(await f.store.finish(job, token, { status: 'succeeded', publish: async () => { calls++; } }), 'lost');
      assert.match(f.queries.at(-1) ?? '', /FOR NO KEY UPDATE OF d, t/);
      assert.equal(calls, 0);
      assert.equal(f.updated.length, 0);
    }
  });
});
