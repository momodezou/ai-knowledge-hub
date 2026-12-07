import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { DatabaseClient } from '../../src/infrastructure/database/prisma.types.js';
import { EmbeddingError, type EmbeddingProvider } from '../../src/infrastructure/embedding/provider.js';
import { createDocumentHandlers } from '../../src/worker/reindex-document.js';
import { TaskStore, type TaskContext } from '../../src/worker/task-store.js';

const job = { documentId: 'document-fixture', ownerId: 'owner-fixture', contentVersion: 2,
  taskId: 'task-fixture', outboxEventId: 'outbox-fixture' };
const now = new Date('2026-12-07T12:00:00Z');
const token = 'current-token';
const live: TaskContext = {
  ...job, type: 'reindex_document', eventType: 'reindex_document', knowledgeBaseId: 'base-fixture',
  resourceId: job.documentId, resourceVersion: 2, currentVersion: 2, deletedAt: null, archivedAt: null,
  status: 'running', runToken: token, runLeaseExpiresAt: new Date(+now + 1_000), deliveryAttempts: 1, now,
};
const vector = Array<number>(1024).fill(1);
const signal = new AbortController().signal;

function fixture(content = '# Source\n\nPrivate fixture text', change: Partial<TaskContext> = {}) {
  const events: string[] = [];
  const inserted: unknown[][] = [];
  const attempts: string[][] = [];
  let failure: 'insert' | 'lease' | undefined;
  const work = { ...live, ...change };
  const db = {
    documentMarkdownVersion: {
      async findUnique({ where }: { where: unknown }) {
        assert.deepEqual(where, {
          documentId_contentVersion: { documentId: job.documentId, contentVersion: job.contentVersion },
          document: { is: { ownerId: job.ownerId, deletedAt: null, contentVersion: job.contentVersion,
            knowledgeBase: { is: { ownerId: job.ownerId, archivedAt: null } } } },
        });
        return { content };
      },
    },
    async $transaction<T>(run: (tx: unknown) => Promise<T>) {
      const pending: string[] = [];
      const pendingRows: unknown[][] = [];
      attempts.push(pending);
      const tx = {
        async $queryRaw(statement: { sql?: string }) { return statement.sql ? [work] : [{ id: 'base' }]; },
        async $executeRaw(statement: TemplateStringsArray | { sql: string; values: unknown[] }, ...values: unknown[]) {
          if ('sql' in statement) {
            assert.match(statement.sql, /INSERT INTO document_chunks/);
            assert.ok(!statement.sql.includes('Private fixture text'));
            if (failure === 'insert') throw new Error('simulated insert failure');
            pendingRows.push(statement.values);
            pending.push('insert');
            return 1;
          }
          if (statement[0].includes('DELETE FROM document_chunks')) {
            assert.deepEqual(values, [job.documentId]);
            pending.push('delete');
            return 1;
          }
          assert.match(statement[0], /UPDATE async_tasks/);
          assert.match(statement.join('?'), /run_lease_expires_at > clock_timestamp/);
          assert.ok(values.includes(token));
          pending.push(String(values[0]));
          return failure === 'lease' ? 0 : 1;
        },
        asyncTask: { async update() { pending.push('superseded'); } },
        document: { async update({ where, data }: { where: unknown; data: unknown }) {
          assert.deepEqual(where, { id: job.documentId, ownerId: job.ownerId, deletedAt: null, contentVersion: 2 });
          assert.deepEqual(data, { indexedVersion: 2, status: 'ready', errorCode: null });
          pending.push('ready');
        } },
      };
      const result = await run(tx);
      events.push(...pending);
      inserted.push(...pendingRows);
      return result;
    },
  };
  return {
    db: db as unknown as DatabaseClient, events, attempts, inserted,
    fail(value: typeof failure) { failure = value; },
  };
}

function provider(run: EmbeddingProvider['embedBatch']): EmbeddingProvider {
  return { modelId: 'fixture:model', embedBatch: run, async embedQuery() { throw new Error('Unexpected query embedding'); } };
}

describe('Real reindex handler using the TaskStore transaction', () => {
  it('fully generates vectors outside the transaction and commits chunks, document and task together', async () => {
    const f = fixture();
    const embedding = provider(async input => {
      assert.deepEqual(input, ['# Source\n\nPrivate fixture text']);
      assert.deepEqual(f.attempts, []);
      return [vector];
    });
    const publish = await createDocumentHandlers(f.db, embedding).get('reindex_document')!(job, signal);
    assert.equal(typeof publish, 'function');
    assert.equal(await new TaskStore(f.db).finish(job, token, { status: 'succeeded', publish: publish || undefined }), 'updated');
    assert.deepEqual(f.events, ['delete', 'insert', 'ready', 'succeeded']);
    assert.deepEqual(f.inserted[0].slice(1), [job.documentId, 2, 0, '# Source\n\nPrivate fixture text',
      JSON.stringify(vector), embedding.modelId]);
  });

  it('publishes a blank version without requesting embeddings or storing chunks', async () => {
    const f = fixture(' \n\t\u3000');
    const embedding = provider(async () => { throw new Error('Unexpected document embedding'); });
    const publish = await createDocumentHandlers(f.db, embedding).get('reindex_document')!(job, signal);
    assert.equal(await new TaskStore(f.db).finish(job, token, { status: 'succeeded', publish: publish || undefined }), 'updated');
    assert.deepEqual(f.events, ['delete', 'ready', 'succeeded']);
  });

  it('never returns a publisher after a later batch fails and classifies permanent limits', async () => {
    const f = fixture(Array.from({ length: 9 }, (_, index) => '# Heading ' + index).join('\n'));
    const batchSizes: number[] = [];
    const embedding = provider(async input => {
      batchSizes.push(input.length);
      if (batchSizes.length === 2) throw new EmbeddingError('network');
      return input.map(() => vector);
    });
    await assert.rejects(createDocumentHandlers(f.db, embedding).get('reindex_document')!(job, signal), { code: 'network' });
    assert.deepEqual(batchSizes, [8, 1]);
    assert.deepEqual(f.attempts, []);
    const tooLarge = fixture('a'.repeat(120_000));
    await assert.rejects(createDocumentHandlers(tooLarge.db, embedding).get('reindex_document')!(job, signal),
      { code: 'DOCUMENT_INDEX_LIMIT_EXCEEDED' });
    assert.deepEqual(batchSizes, [8, 1]);
  });

  it('rolls back all writes after insert failure or a lease that expires during publication', async () => {
    for (const failure of ['insert', 'lease'] as const) {
      const f = fixture();
      f.fail(failure);
      const publish = await createDocumentHandlers(f.db, provider(async () => [vector])).get('reindex_document')!(job, signal);
      const result = new TaskStore(f.db).finish(job, token, { status: 'succeeded', publish: publish || undefined });
      if (failure === 'insert') await assert.rejects(result, /simulated insert failure/);
      else assert.equal(await result, 'lost');
      assert.deepEqual(f.events, []);
      assert.deepEqual(f.inserted, []);
      assert.ok(f.attempts[0].includes('delete'));
    }
  });

  it('does not start publication for replaced tokens, updated or deleted documents, and archived libraries', async () => {
    for (const change of [{ runToken: 'replaced' }, { currentVersion: 3 }, { deletedAt: now }, { archivedAt: now }]) {
      const f = fixture(undefined, change);
      const publish = await createDocumentHandlers(f.db, provider(async () => [vector])).get('reindex_document')!(job, signal);
      assert.equal(await new TaskStore(f.db).finish(job, token, { status: 'succeeded', publish: publish || undefined }),
        'runToken' in change ? 'lost' : 'superseded');
      assert.deepEqual(f.events, 'runToken' in change ? [] : ['superseded']);
    }
  });
});
