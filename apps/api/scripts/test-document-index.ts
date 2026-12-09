import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentSearchHit } from '@ai-knowledge-hub/shared';
import { ApiError } from '../src/errors/api-error.js';
import { createPrismaClient } from '../src/infrastructure/database/prisma.factory.js';
import type { PrismaProvider } from '../src/infrastructure/database/prisma.provider.js';
import type { DatabaseClient } from '../src/infrastructure/database/prisma.types.js';
import { assertDocumentChunkSchema } from '../src/infrastructure/document-queue/capability.js';
import { queueName } from '../src/infrastructure/document-queue/handlers.js';
import { embeddingBaseUrl, readEmbeddingConfig, type EmbeddingConfig } from '../src/infrastructure/embedding/config.js';
import { EmbeddingError, SiliconFlowEmbeddingProvider, type EmbeddingProvider } from '../src/infrastructure/embedding/provider.js';
import { DocumentService } from '../src/service/document.service.js';
import { KnowledgeBaseService } from '../src/service/knowledge-base.service.js';
import { chunkMarkdown } from '../src/service/markdown-chunks.js';
import { SemanticSearch } from '../src/service/semantic-search.service.js';
import { createSessionToken, sessionTokenHash } from '../src/utils/session-token.js';
import { createDocumentQueue, type QueueConfig } from '../src/worker/bullmq.js';
import { startDocumentQueue } from '../src/worker/document-runtime.js';
import { createDocumentHandlers } from '../src/worker/reindex-document.js';
import { WorkerRuntime } from '../src/worker/runtime.js';
import { CheckError, check, verifyDevelopmentTarget } from './development-db.js';
import {
  assertBusinessSnapshot, checkDevelopmentMigration, indexMigration, retryDevelopmentRead, runPrismaMigration, snapshotBusiness, summarizeAcceptanceError,
  verifyDevelopmentRedis,
} from './document-index-acceptance-db.js';
import { beforeDeadline, readDocumentQueueTestTargets, verifyMigrationHistory } from './test-document-queue.js';

const topics = [
  { title: 'Vue 计算属性', content: '# Vue 计算属性\n\ncomputed 会缓存计算结果。只要响应式依赖没有变化，多次读取计算属性会复用上一次的结果。',
    query: 'Vue 页面重复读取同一个派生值时，怎样避免每次都重新计算？' },
  { title: 'PostgreSQL 事务', content: '# PostgreSQL 事务\n\n一组 SQL 更新可包含在同一个事务中。执行 COMMIT 后其他数据库连接就能看到已提交的更改，ROLLBACK 会撤销本次修改。',
    query: '我刚写入的修改，要到哪个阶段其他数据库客户端才能看到？' },
  { title: 'BullMQ 异步任务', content: '# BullMQ 异步任务\n\nAPI 可以向 Redis 队列投递作业，由独立 Worker 在后台领取执行。失败的作业按退避策略延迟重试。',
    query: '怎样把耗时工作从 HTTP 请求移到后台，并在执行失败时过一会儿再试？' },
];
const secondContent = '# Vue 计算属性更新版\n\ncomputed 会跟踪响应式依赖。依赖发生变化后，下一次读取派生值才会求出新的结果。';
const ownerFixture = (id: string) => ({ id, email: `task9-${id}@example.invalid`, passwordHash: 'task9-fixture-without-password' });

function fixture() {
  const owner = ownerFixture(randomUUID());
  const outsider = ownerFixture(randomUUID());
  return {
    owner, outsider, baseId: randomUUID(), otherBaseId: randomUUID(), sessionId: randomUUID(),
    prefix: `akh-development-task9-${owner.id}`,
  };
}
type Fixture = ReturnType<typeof fixture>;

function documentScope(f: Fixture) {
  return { ownerId: f.owner.id, knowledgeBaseId: f.baseId, fileName: { in: topics.map(topic => topic.title) } };
}

async function seed(db: DatabaseClient, f: Fixture) {
  await db.$transaction(async tx => {
    const now = new Date();
    await tx.user.createMany({ data: [f.owner, f.outsider].map(owner => ({
      ...owner, role: 'user', status: 'active', createdAt: now, updatedAt: now,
    })) });
    await tx.session.create({ data: {
      id: f.sessionId, userId: f.owner.id, createdAt: now, expiresAt: new Date(+now + 120_000),
      tokenHash: sessionTokenHash(createSessionToken())!,
    } });
    await tx.knowledgeBase.createMany({ data: [f.baseId, f.otherBaseId].map(id => ({
      id, ownerId: f.owner.id, name: 'Task 9 synthetic knowledge base',
    })) });
  });
}

async function removeFixtures(db: DatabaseClient, f: Fixture, confirmedIds: string[]) {
  const ids = new Set(confirmedIds);
  await db.$transaction(async tx => {
    if (await tx.user.count({ where: f.owner })) {
      // Recover IDs even when a fixture creation committed without returning its response.
      const scope = documentScope(f);
      const owned = await tx.document.findMany({ where: scope, select: { id: true } });
      for (const row of owned) ids.add(row.id);
      const inScope = { in: [...ids] };
      const document = { ...scope, id: inScope };
      const task = { ownerId: f.owner.id, resourceId: inScope, document };
      await tx.outboxEvent.deleteMany({ where: { documentId: inScope, task } });
      await tx.asyncTask.deleteMany({ where: task });
      // The version FK cascades to precisely these chunks.
      await tx.documentMarkdownVersion.deleteMany({ where: { documentId: inScope, document } });
      await tx.document.deleteMany({ where: document });
      await tx.knowledgeBase.deleteMany({ where: { id: { in: [f.baseId, f.otherBaseId] }, ownerId: f.owner.id } });
      await tx.session.deleteMany({ where: { id: f.sessionId, userId: f.owner.id } });
      await tx.user.deleteMany({ where: f.owner });
    }
    await tx.user.deleteMany({ where: f.outsider });
  });
  const inScope = { in: [...ids] };
  const [users, sessions, bases, documents, versions, chunks, tasks, outbox] = await db.$transaction([
    db.user.count({ where: { id: { in: [f.owner.id, f.outsider.id] } } }),
    db.session.count({ where: { id: f.sessionId } }),
    db.knowledgeBase.count({ where: { id: { in: [f.baseId, f.otherBaseId] } } }),
    db.document.count({ where: { OR: [{ id: inScope }, { ownerId: f.owner.id }] } }),
    db.documentMarkdownVersion.count({ where: { documentId: inScope } }),
    db.documentChunk.count({ where: { documentId: inScope } }),
    db.asyncTask.count({ where: { OR: [{ resourceId: inScope }, { ownerId: f.owner.id }] } }),
    db.outboxEvent.count({ where: { documentId: inScope } }),
  ]);
  const residuals = { users, sessions, bases, documents, versions, chunks, tasks, outbox };
  console.log('Database fixture residuals: ' + JSON.stringify(residuals));
  check(Object.values(residuals).every(count => count === 0), 'Database fixture residuals remain');
}

async function waitUntilIndexed(db: DatabaseClient, f: Fixture, taskId: string, version: number, model: string, expectedContent: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const task = await db.asyncTask.findUniqueOrThrow({
      where: { id: taskId, ownerId: f.owner.id }, include: { document: true, outboxEvent: true },
    });
    check(task.status !== 'failed' && task.status !== 'superseded', `Fixture indexing ended in ${task.status} (${task.errorCode ?? 'no code'})`);
    if (task.status === 'succeeded' && task.outboxEvent?.state === 'published') {
      check(task.document.status === 'ready' && task.document.indexedVersion === version &&
        task.document.contentVersion === version && !task.runToken && !task.runLeaseExpiresAt &&
        !task.outboxEvent.leaseToken && !task.outboxEvent.leaseExpiresAt && task.outboxEvent.publishedAt &&
        task.outboxEvent.attemptCount === 1,
        'Indexed fixture metadata does not match the completed task');
      const stored = await db.$queryRaw<Array<{ position: number; dimensions: number; model: string; content: string }>>`
        SELECT c.position, vector_dims(c.embedding) AS dimensions, c.embedding_model AS model, c.content
        FROM document_chunks c JOIN documents d ON d.id = c.document_id
        WHERE c.document_id = ${task.document.id}::uuid AND c.content_version = ${version}
          AND d.owner_id = ${f.owner.id}::uuid AND d.knowledge_base_id = ${f.baseId}::uuid
        ORDER BY c.position
      `;
      const expected = chunkMarkdown(expectedContent);
      check(stored.length === expected.length && stored.every((row, i) => row.dimensions === 1024 && row.model === model &&
        row.position === i && row.content === expected[i].content), 'Published chunk count, payload, dimension or model differs');
      console.log(`Indexed ${task.document.fileName} v${version}: ${stored.length} chunk(s), ready/succeeded/published, both leases cleared.`);
      return;
    }
    await sleep(250);
  }
  throw new CheckError('Fixture indexing timed out');
}

function modelMonitor(config: EmbeddingConfig) {
  let calls = 0;
  let tokens = 0;
  let reportedUsage = 0;
  let status: number | undefined;
  const provider = new SiliconFlowEmbeddingProvider(config, metrics => {
    if (metrics.totalTokens !== null) {
      reportedUsage += 1;
      tokens += metrics.totalTokens;
    }
    console.log('SiliconFlow ' + JSON.stringify(metrics));
  }, async (url, init) => {
    calls += 1;
    const response = await fetch(url, init);
    status = response.status;
    console.log(`SiliconFlow HTTP ${status}`);
    return response;
  });
  return {
    provider,
    get status() { return status; },
    report() { console.log(`Embedding calls: ${calls}. Reported tokens: ${tokens}, across ${reportedUsage} calls with usage.`); },
  };
}

async function preflightModel(config: EmbeddingConfig) {
  const monitor = modelMonitor(config);
  try {
    const vectors = await monitor.provider.embedBatch(['计算属性会缓存派生值。', '事务提交后可以读取新数据。'], AbortSignal.timeout(12_000));
    check(vectors.length === 2 && vectors.every(vector => vector.length === 1024) &&
      vectors[0].some((value, i) => value !== vectors[1][i]), 'SiliconFlow returned invalid batch vectors');
    console.log('SiliconFlow validated model, both distinct indexed vectors, dimensions, finite values and nonzero values.');
  } catch (error) {
    if (error instanceof EmbeddingError) {
      const cause = monitor.status === 402 ? 'insufficient balance' : error.code;
      check(false, `SiliconFlow preflight failed (${cause}; HTTP ${monitor.status ?? 'unavailable'})`);
    }
    throw error;
  } finally {
    monitor.report();
  }
}

async function addOrderingFixtures(db: DatabaseClient, f: Fixture, documentId: string, model: string) {
  const same = randomUUID();
  const other = randomUUID();
  const [source] = await db.$queryRaw<{ id: string }[]>`
    SELECT c.id FROM document_chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.document_id = ${documentId}::uuid AND d.owner_id = ${f.owner.id}::uuid AND d.knowledge_base_id = ${f.baseId}::uuid
      AND c.content_version = 1 AND c.position = 0 AND c.embedding_model = ${model}
  `;
  check(source, 'Ordering fixture source does not exist');
  const inserted = await db.$executeRaw`
    INSERT INTO document_chunks (id, document_id, content_version, position, content, embedding, embedding_model)
    SELECT probe.id, c.document_id, c.content_version, probe.position, c.content, c.embedding, probe.model
    FROM document_chunks c JOIN documents d ON d.id = c.document_id
    CROSS JOIN (VALUES (${same}::uuid, 1, ${model}::text), (${other}::uuid, 2, 'fixture:different-model')) AS probe(id, position, model)
    WHERE c.id = ${source.id}::uuid AND d.id = ${documentId}::uuid
      AND d.owner_id = ${f.owner.id}::uuid AND d.knowledge_base_id = ${f.baseId}::uuid AND d.content_version = 1
  `;
  check(inserted === 2, 'Ordering fixtures were not both inserted');
  return { tied: [source.id, same].sort(), different: other };
}

function reportSearch(query: string, hits: DocumentSearchHit[]) {
  for (const [index, hit] of hits.entries()) {
    check(Object.keys(hit).sort().join(',') === 'chunkId,content,contentVersion,documentId,documentTitle,pageNumber,position,similarity' &&
      hit.content.trim() && hit.pageNumber === null && Number.isInteger(hit.position) && Number.isFinite(hit.similarity) &&
      (index === 0 || hits[index - 1].similarity >= hit.similarity), 'Search returned an unexpected payload or order');
  }
  console.log('Real search ' + JSON.stringify({
    query, hits: hits.map(({ documentTitle, contentVersion, position, similarity }) => ({ documentTitle, contentVersion, position, similarity })),
  }));
}

async function integration(databaseUrl: string, redisUrl: string, config: EmbeddingConfig, f: Fixture) {
  const db = createPrismaClient({ databaseUrl, pool: { connectionTimeoutMillis: 20_000, query_timeout: 15_000 } });
  const queueConfig: QueueConfig = { redisUrl, prefix: f.prefix };
  let worker: WorkerRuntime | undefined;
  let observer: ReturnType<typeof createDocumentQueue> | undefined;
  let baseline: Awaited<ReturnType<typeof snapshotBusiness>> | undefined;
  let seedAttempted = false;
  const confirmedIds: string[] = [];
  const monitor = modelMonitor(config);
  const documentInputs = new Set([...topics.map(topic => topic.content), secondContent].flatMap(
    content => chunkMarkdown(content).map(chunk => chunk.content)));
  const queries = new Set(topics.map(topic => topic.query));
  const queryVectors = new Map<string, readonly number[]>();
  const provider: EmbeddingProvider = {
    modelId: monitor.provider.modelId,
    embedBatch(input, signal) {
      check(input.every(text => documentInputs.has(text)), 'Blocked non-fixture document content before model call');
      return monitor.provider.embedBatch(input, signal);
    },
    async embedQuery(input, signal) {
      check(queries.has(input), 'Blocked non-fixture query before model call');
      const previous = queryVectors.get(input);
      if (previous) return previous;
      const vector = await monitor.provider.embedQuery(input, signal);
      queryVectors.set(input, vector);
      return vector;
    },
  };
  const handlers = createDocumentHandlers(db, provider);
  const searcher = new SemanticSearch(db, provider);
  const documents = new DocumentService();
  const bases = new KnowledgeBaseService();
  documents.prisma = { client: db } as PrismaProvider;
  bases.prisma = documents.prisma;
  const log = (message: string) => console.log(message);

  async function startWorker(outboxEventIds: readonly string[]) {
    worker = new WorkerRuntime(register => {
      startDocumentQueue(register, db, queueConfig, handlers, log, { mode: 'isolated', ownerId: f.owner.id, outboxEventIds });
    });
    await worker.start();
  }

  async function stopWorker() {
    if (!worker) return;
    check((await worker.stop()).length === 0, 'Fixture worker could not be stopped');
    worker = undefined;
  }

  function search(query: string, topK = 3, id = f.baseId, userId = f.owner.id) {
    return searcher.search(userId, id, { query, topK }, AbortSignal.timeout(15_000));
  }

  try {
    await verifyDevelopmentTarget(db);
    await assertDocumentChunkSchema(db);
    baseline = await snapshotBusiness(db, true);
    observer = createDocumentQueue(queueConfig, log);
    await beforeDeadline(observer.queue.waitUntilReady(), 'Fixture queue did not become ready');
    seedAttempted = true;
    log(`Isolated fixture owner and queue suffix: ${f.owner.id}`);
    await seed(db, f);
    const created = [];
    const outboxEventIds = [];
    for (const topic of topics) {
      const record = await documents.createMarkdown(f.owner.id, f.baseId, topic);
      confirmedIds.push(record.id);
      const event = await db.outboxEvent.findUnique({ where: { taskId: record.taskId }, include: { task: true } });
      check(record.status === 'queued' && record.contentVersion === 1 && record.indexingAvailable === false && event?.state === 'pending' &&
        event.documentId === record.id && event.contentVersion === 1 && event.task.status === 'queued' &&
        event.task.ownerId === f.owner.id, 'Document creation did not atomically stage its task and Outbox event');
      created.push(record);
      outboxEventIds.push(event.id);
    }
    await startWorker(outboxEventIds);
    for (const [i, record] of created.entries()) {
      await waitUntilIndexed(db, f, record.taskId, 1, provider.modelId, topics[i].content);
    }
    for (const [i, topic] of topics.entries()) {
      const { items } = await search(topic.query);
      reportSearch(topic.query, items);
      check(items.length === topics.length && items[0].documentId === created[i].id &&
        items.every(hit => confirmedIds.includes(hit.documentId) && hit.contentVersion === 1 && hit.position === 0),
      'The relevant fixture did not rank first or the query scope differed');
    }
    const vue = created[0];
    const query = topics[0].query;
    check(!(await search(query, 3, f.otherBaseId)).items.length, 'Cross-library retrieval returned a hit');
    const access = await search(query, 3, f.baseId, f.outsider.id).then(() => null, error => error);
    check(access instanceof ApiError && access.code === 'KNOWLEDGE_BASE_NOT_FOUND', 'Cross-user isolation failed');
    const probes = await addOrderingFixtures(db, f, vue.id, provider.modelId);
    const full = (await search(query, 5)).items;
    const top = (await search(query, 2)).items;
    check(full.length === 4 && full.every(hit => hit.chunkId !== probes.different) &&
      top.length === 2 && top[0].similarity === top[1].similarity &&
      [top[0].chunkId, top[1].chunkId].every((id, i) => id === probes.tied[i] && id === full[i].chunkId),
    'Top K, equal-distance UUID order or model isolation differed');
    console.log(`Top K and UUID tie order verified at real cosine similarity ${top[0].similarity}; different-model probe excluded.`);

    await stopWorker();
    const saved = await documents.saveMarkdown(f.owner.id, vue.id, { content: secondContent, expectedContentVersion: 1 });
    check(await db.documentChunk.count({ where: { documentId: vue.id, contentVersion: 1 } }) > 0,
      'The fixture needs a retained old vector to verify exclusion');
    check((await search(query)).items.every(hit => hit.documentId !== vue.id), 'An old vector was searchable after save');
    const savedEvent = await db.outboxEvent.findUniqueOrThrow({
      where: { taskId: saved.taskId, documentId: vue.id, contentVersion: 2, task: { ownerId: f.owner.id } },
      select: { id: true },
    });
    await startWorker([savedEvent.id]);
    await waitUntilIndexed(db, f, saved.taskId, 2, provider.modelId, secondContent);
    const after = (await search(query)).items.filter(hit => hit.documentId === vue.id);
    reportSearch(query, after);
    check(after.length === 1 && after[0].contentVersion === 2 && after[0].content === chunkMarkdown(secondContent)[0].content,
      'Vector retrieval did not use the published version 2 content');
    const history = await db.documentMarkdownVersion.findMany({
      where: { documentId: vue.id, document: { ownerId: f.owner.id, knowledgeBaseId: f.baseId } },
      orderBy: { contentVersion: 'asc' }, select: { contentVersion: true, content: true },
    });
    check(await db.documentChunk.count({ where: { documentId: vue.id, contentVersion: 1 } }) === 0 &&
      JSON.stringify(history) === JSON.stringify([
        { contentVersion: 1, content: topics[0].content }, { contentVersion: 2, content: secondContent },
      ]), 'Version replacement did not preserve exact Markdown history and clean old chunks');
    await stopWorker();
    await documents.delete(f.owner.id, vue.id);
    check((await search(query)).items.every(hit => hit.documentId !== vue.id), 'Soft-deleted fixture remained searchable');
    await bases.update(f.owner.id, f.baseId, { archive: true });
    const archived = await search(query).then(() => null, error => error);
    check(archived instanceof ApiError && archived.code === 'KNOWLEDGE_BASE_ARCHIVED', 'Archived library remained searchable');
    log('Version replacement, Markdown history, ownership, deletion and archive isolation passed.');
  } finally {
    try {
      await stopWorker();
      try {
        if (observer) {
          await beforeDeadline(observer.queue.obliterate(), 'Could not clean the isolated fixture queue');
          let cursor = '0';
          do {
            const [next, keys] = await observer.redis.scan(cursor, 'MATCH', `${f.prefix}:${queueName}:*`, 'COUNT', 100);
            check(keys.length === 0, 'Fixture queue residual keys remain');
            cursor = next;
          } while (cursor !== '0');
          log('Isolated BullMQ fixture queue residual keys: 0.');
        }
      } finally {
        if (seedAttempted) await removeFixtures(db, f, confirmedIds);
        if (baseline) {
          assertBusinessSnapshot(baseline, await snapshotBusiness(db, true));
        }
      }
    } finally {
      try { await observer?.close(); }
      finally {
        observer?.disconnect();
        await db.$disconnect();
        log('Fixture Redis and Prisma connections released.');
        monitor.report();
      }
    }
  }
}

async function main() {
  const mode = process.argv[2];
  check(process.argv.length === 3 && ['--dry-run', '--model-preflight', '--preflight', '--migrate', '--verify-migration',
    '--development'].includes(mode), 'Pass --dry-run, --model-preflight, --preflight, --migrate, --verify-migration or --development');
  const { databaseUrl, directUrl, redisUrl, env } = await readDocumentQueueTestTargets();
  check(env.DOCUMENT_QUEUE_ENABLED?.trim() === 'false', 'Set DOCUMENT_QUEUE_ENABLED=false explicitly in the root development .env');
  const config = readEmbeddingConfig(env);
  const expectedEndpoint = `${embeddingBaseUrl}/embeddings`;
  if (mode === '--dry-run') {
    console.log(`Development targets and isolation validated offline. SiliconFlow configured: ${config?.endpoint === expectedEndpoint}.`);
    return;
  }
  check(config?.endpoint === expectedEndpoint, 'Configure the Task 9 SiliconFlow endpoint and key in the root development .env');
  if (mode === '--model-preflight') {
    await preflightModel(config);
    return;
  }
  if (mode === '--preflight') {
    await retryDevelopmentRead(() => checkDevelopmentMigration(databaseUrl, directUrl, false));
    await verifyDevelopmentRedis(redisUrl);
    return;
  }
  if (mode === '--migrate') {
    const baseline = await retryDevelopmentRead(() => checkDevelopmentMigration(databaseUrl, directUrl, false));
    runPrismaMigration(directUrl, 'deploy');
    assertBusinessSnapshot(baseline, await retryDevelopmentRead(() => checkDevelopmentMigration(databaseUrl, directUrl, true)));
    await retryDevelopmentRead(async () => runPrismaMigration(directUrl, 'status'));
    return;
  }
  if (mode === '--verify-migration') {
    const tables = await retryDevelopmentRead(() => checkDevelopmentMigration(databaseUrl, directUrl, true));
    console.log('Post-migration business counts: ' + tables.map(table => `${table.name}=${table.count}`).join(', '));
    await retryDevelopmentRead(async () => runPrismaMigration(directUrl, 'status'));
    return;
  }
  await retryDevelopmentRead(() => verifyMigrationHistory(directUrl, indexMigration, 20_000));
  await integration(databaseUrl, redisUrl, config, fixture());
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error(error instanceof CheckError ? error.message : `Document index integration failed (${summarizeAcceptanceError(error)}).`);
    process.exitCode = 1;
  }
}
