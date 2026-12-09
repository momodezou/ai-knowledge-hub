import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { after, before, describe, it } from 'mocha';
import type { OutboxEvent } from '../../src/generated/prisma/client.js';
import { createPrismaClient } from '../../src/infrastructure/database/prisma.factory.js';
import type { DatabaseClient } from '../../src/infrastructure/database/prisma.types.js';
import { embeddingDimensions } from '../../src/infrastructure/embedding/config.js';
import { EmbeddingError, type EmbeddingProvider } from '../../src/infrastructure/embedding/provider.js';
import { DocumentService } from '../../src/service/document.service.js';
import { DocumentProcessor } from '../../src/worker/document-processor.js';
import { OutboxStore, type OutboxClaim } from '../../src/worker/outbox-store.js';
import { createDocumentHandlers } from '../../src/worker/reindex-document.js';
import { TaskStore } from '../../src/worker/task-store.js';

const types = ['reindex_document'] as const;
const past = new Date('2000-01-01T00:00:00Z');
const future = new Date('2100-01-01T00:00:00Z');
const markdown = '# Fixture\n\nOutbox isolation test.';

describe('OutboxStore on offline PostgreSQL', function () {
  this.timeout(35_000);
  let postgres: PGlite;
  let socket: PGLiteSocketServer;
  let db: DatabaseClient;

  before(async () => {
    postgres = await PGlite.create({ extensions: { vector } });
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    const directories = (await readdir(migrations, { withFileTypes: true }))
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    for (const directory of directories) {
      await postgres.exec(await readFile(new URL(directory + '/migration.sql', migrations), 'utf8'));
    }
    socket = new PGLiteSocketServer({ db: postgres, host: '127.0.0.1', port: 0 });
    await socket.start();
    db = createPrismaClient({ databaseUrl: `postgresql://postgres@${socket.getServerConn()}/postgres`, pool: { max: 1 } });
  });

  after(async () => {
    try { await db?.$disconnect(); }
    finally { try { await socket?.stop(); } finally { await postgres?.close(); } }
  });

  const event = (id: string) => db.outboxEvent.findUniqueOrThrow({ where: { id } });

  async function pair() {
    const ownerId = randomUUID();
    await db.user.create({ data: {
      id: ownerId, email: `${ownerId}@example.invalid`, passwordHash: 'fixture-only',
      role: 'user', status: 'active', createdAt: new Date(), updatedAt: new Date(),
    } });
    const base = await db.knowledgeBase.create({ data: { ownerId, name: 'Outbox scope' } });
    const documents = new DocumentService();
    documents.prisma = { client: db } as DocumentService['prisma'];
    const a = await documents.createMarkdown(ownerId, base.id, { title: 'A', content: markdown });
    const b = await documents.createMarkdown(ownerId, base.id, { title: 'B', content: markdown });
    const events = await Promise.all([a, b].map(({ taskId }) => db.outboxEvent.findUniqueOrThrow({ where: { taskId } })));
    return { ownerId, a: events[0], b: events[1] };
  }

  function isolated(ownerId: string, ...outboxEventIds: string[]) {
    return new OutboxStore(db, { mode: 'isolated', ownerId, outboxEventIds });
  }

  function lease(where: OutboxEvent, expires: Date, state: 'dispatching' | 'published') {
    return db.outboxEvent.update({ where: { id: where.id }, data: {
      state, attemptCount: 2, leaseToken: randomUUID(), leaseExpiresAt: expires, nextAttemptAt: past,
    } });
  }

  it('claims A, recovers its expired delivery and reconciles it without changing B', async () => {
    const { ownerId, a, b } = await pair();
    const outboxEventIds = [a.id.toUpperCase()];
    const store = new OutboxStore(db, { mode: 'isolated', ownerId, outboxEventIds });
    outboxEventIds.push(b.id);
    assert.equal(store.allowsJob(b.id), false);

    const delivered = await store.claim(types, 'deliver');
    assert.deepEqual(delivered.map(claim => claim.outboxEventId), [a.id]);
    assert.equal((await event(a.id)).state, 'dispatching');
    assert.deepEqual(await event(b.id), b);

    await db.outboxEvent.update({ where: { id: a.id }, data: { leaseExpiresAt: past } });
    const expiredB = await lease(b, past, 'dispatching');
    const recovered = await store.claim(types, 'deliver');
    assert.deepEqual(recovered.map(claim => claim.outboxEventId), [a.id]);
    assert.equal(recovered[0].attemptCount, 2);
    assert.notEqual(recovered[0].leaseToken, delivered[0].leaseToken);
    assert.deepEqual(await event(b.id), expiredB);

    const currentA = await event(a.id);
    assert.equal(await store.review(delivered[0]), 'handled');
    await store.published(delivered[0], future);
    await store.fail(delivered[0], future, 'DOCUMENT_TASK_FAILED', 'JOB_TERMINATED');
    assert.deepEqual(await event(a.id), currentA);
    assert.equal(await store.review(recovered[0]), 'ready');
    await store.published(recovered[0], past);
    const publishedB = await lease(b, past, 'published');

    const reconciled = await store.claim(types, 'reconcile');
    assert.deepEqual(reconciled.map(claim => claim.outboxEventId), [a.id]);
    assert.equal(reconciled[0].attemptCount, 2);
    assert.deepEqual(await event(b.id), publishedB);
    await store.pending(reconciled[0], future, 'JOB_MISSING');
    const retried = await event(a.id);
    assert.equal(retried.state, 'pending');
    assert.equal(retried.leaseToken, null);
    assert.equal(retried.leaseExpiresAt, null);
    assert.deepEqual(await event(b.id), publishedB);
  });

  it('rejects reviews and all writebacks for B even with its current token and the same owner', async () => {
    const { ownerId, a, b } = await pair();
    const store = isolated(ownerId, a.id);
    const leasedB = await lease(b, future, 'dispatching');
    const claim: OutboxClaim = {
      outboxEventId: b.id, taskId: b.taskId, documentId: b.documentId, contentVersion: b.contentVersion,
      type: b.eventType, state: leasedB.state, attemptCount: leasedB.attemptCount, leaseToken: leasedB.leaseToken!, canAdd: true,
    };
    const bTask = await db.asyncTask.findUniqueOrThrow({ where: { id: b.taskId } });
    const bDocument = await db.document.findUniqueOrThrow({ where: { id: b.documentId } });
    assert.equal(await store.review(claim), 'handled');
    for (const writeback of [
      () => store.published(claim, future), () => store.pending(claim, future, 'QUEUE_UNAVAILABLE'),
      () => store.deadLetter(claim, future, 'DELIVERY_EXHAUSTED'), () => store.postpone(claim, future),
      () => store.fail(claim, future, 'DOCUMENT_TASK_FAILED', 'JOB_TERMINATED'),
    ]) {
      await writeback();
      assert.deepEqual(await event(b.id), leasedB);
    }
    assert.deepEqual(await db.asyncTask.findUniqueOrThrow({ where: { id: b.taskId } }), bTask);
    assert.deepEqual(await db.document.findUniqueOrThrow({ where: { id: b.documentId } }), bDocument);

    const wrongOwner = isolated(randomUUID(), b.id);
    assert.deepEqual(await wrongOwner.claim(types, 'deliver'), []);
    assert.equal(await wrongOwner.review(claim), 'handled');
    await wrongOwner.published(claim, future);
    assert.deepEqual(await event(b.id), leasedB);
  });

  it('rejects empty or invalid isolation scopes before querying or claiming anything', async () => {
    const { ownerId, a, b } = await pair();
    const unusedDb = new Proxy({}, { get() { throw new Error('Unexpected database access'); } }) as DatabaseClient;
    for (const outboxEventIds of [[], [a.id, 'invalid-uuid']]) {
      assert.throws(() => new OutboxStore(unusedDb, { mode: 'isolated', ownerId, outboxEventIds }), /Outbox UUIDs/);
    }
    assert.throws(() => isolated('invalid-owner', a.id), /owner UUID/);
    assert.deepEqual(await event(a.id), a);
    assert.deepEqual(await event(b.id), b);
  });

  it('keeps global delivery and reconciliation available for both events', async () => {
    const { a, b } = await pair();
    const store = new OutboxStore(db, { mode: 'global' });
    const pairIds = new Set([a.id, b.id]);
    const claimed = (await store.claim(types, 'deliver')).filter(claim => pairIds.has(claim.outboxEventId));
    assert.deepEqual(new Set(claimed.map(claim => claim.outboxEventId)), pairIds);
    for (const claim of claimed) {
      assert.equal(await store.review(claim), 'ready');
      await store.published(claim, past);
    }
    const reconciled = (await store.claim(types, 'reconcile')).filter(claim => pairIds.has(claim.outboxEventId));
    assert.deepEqual(new Set(reconciled.map(claim => claim.outboxEventId)), pairIds);
  });

  it('retries a synthetic Embedding failure and publishes A through the real TaskStore transaction', async () => {
    const { ownerId, a, b } = await pair();
    const outbox = isolated(ownerId, a.id);
    const [claim] = await outbox.claim(types, 'deliver');
    await outbox.published(claim, future);
    const vector = Array.from({ length: embeddingDimensions }, (_, index) => Number(index === 0));
    let calls = 0;
    const provider: EmbeddingProvider = {
      modelId: 'fixture:deterministic',
      async embedBatch(input) {
        if (++calls === 1) throw new EmbeddingError('upstream');
        return input.map(() => vector);
      },
      async embedQuery() { throw new Error('Unexpected query embedding'); },
    };
    const processor = new DocumentProcessor(new TaskStore(db, ownerId), createDocumentHandlers(db, provider), () => {});
    const delivery = { id: a.id, name: a.eventType, attemptsMade: 0, opts: { attempts: 3 },
      data: { outboxEventId: a.id, taskId: a.taskId, documentId: a.documentId, contentVersion: a.contentVersion },
      async moveToDelayed() { assert.fail('Unexpected lease deferral'); } };
    const task = () => db.asyncTask.findUniqueOrThrow({ where: { id: a.taskId } });
    const doc = () => db.document.findUniqueOrThrow({ where: { id: a.documentId } });
    const chunks = () => db.documentChunk.findMany({ where: { documentId: a.documentId } });

    await assert.rejects(processor.process(delivery), /will retry/);
    assert.equal((await task()).status, 'queued');
    assert.equal((await doc()).indexedVersion, null);
    assert.deepEqual(await chunks(), []);

    await processor.process({ ...delivery, attemptsMade: 1 });
    assert.equal(calls, 2);
    const publishedTask = await task();
    assert.equal(publishedTask.status, 'succeeded');
    assert.equal(publishedTask.runToken, null);
    assert.equal(publishedTask.runLeaseExpiresAt, null);
    const indexed = await doc();
    assert.equal(indexed.status, 'ready');
    assert.equal(indexed.indexedVersion, a.contentVersion);
    const published = await chunks();
    assert.equal(published.length, 1);
    assert.equal(published[0].contentVersion, a.contentVersion);
    assert.equal(published[0].embeddingModel, provider.modelId);

    await processor.process({ ...delivery, attemptsMade: 2 });
    assert.equal(calls, 2);
    assert.deepEqual(await task(), publishedTask);
    assert.deepEqual(await chunks(), published);
    assert.deepEqual(await event(b.id), b);
  });
});
