import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { createPrismaClient } from '../src/infrastructure/database/prisma.factory.js';
import type { DatabaseClient } from '../src/infrastructure/database/prisma.types.js';
import { queueName, type DocumentHandlers, type DocumentJob } from '../src/infrastructure/document-queue/handlers.js';
import { createSessionToken, sessionTokenHash } from '../src/utils/session-token.js';
import { createDocumentQueue, type QueueConfig } from '../src/worker/bullmq.js';
import { startDocumentQueue } from '../src/worker/document-runtime.js';
import { WorkerRuntime } from '../src/worker/runtime.js';
import { CheckError, check, readDevelopmentUrl, validateDevelopmentDirectUrl, verifyDevelopmentTarget } from './development-db.js';
import { validateRedisTestTarget } from './redis-integration-config.js';

function fixture() {
  const id = randomUUID();
  return {
    ownerId: randomUUID(), baseId: randomUUID(), sessionId: randomUUID(), prefix: `akh-development-task8-${id}`,
    payload: { documentId: randomUUID(), outboxEventId: randomUUID(), taskId: randomUUID(), contentVersion: 1 } satisfies DocumentJob,
  };
}

export async function readDocumentQueueTestTargets() {
  const env = parseEnv(await readFile(new URL('../../../.env', import.meta.url), 'utf8'));
  check([env.NODE_ENV, process.env.NODE_ENV].every(value => !value || ['development', 'local'].includes(value.trim())),
    'The integration requires development mode');
  check([env.DOCUMENT_QUEUE_ENABLED, process.env.DOCUMENT_QUEUE_ENABLED].every(value => !value || value.trim() === 'false'),
    'The normal document queue must remain disabled');
  const url = await readDevelopmentUrl({ verifyDirect: true });
  const direct = env.DIRECT_URL?.trim();
  check(direct && (!process.env.DIRECT_URL || process.env.DIRECT_URL.trim() === direct), 'Development direct URL mismatch');
  const redisUrl = env.REDIS_URL?.trim();
  check(redisUrl && (!process.env.REDIS_URL || process.env.REDIS_URL.trim() === redisUrl), 'Development Redis URL mismatch');
  return {
    databaseUrl: url,
    directUrl: validateDevelopmentDirectUrl(direct),
    redisUrl: validateRedisTestTarget(['--development'], { REDIS_URL: redisUrl }),
    env,
  };
}

export async function assertMigrationHistory(db: DatabaseClient, expectedLast: string) {
  const directory = new URL('../prisma/migrations/', import.meta.url);
  const local = (await readdir(directory, { withFileTypes: true })).filter(entry => entry.isDirectory())
    .map(entry => entry.name).filter(name => name <= expectedLast).sort();
  check(local.at(-1) === expectedLast, 'Unexpected local migration history');
  const history = await db.$queryRaw<Array<{ name: string; checksum: string; finished: boolean }>>`
    SELECT migration_name AS name, checksum, finished_at IS NOT NULL AS finished
    FROM public._prisma_migrations WHERE rolled_back_at IS NULL ORDER BY migration_name
  `;
  check(history.length === local.length, 'The Development database and local migration counts differ');
  for (const [index, name] of local.entries()) {
    const sql = await readFile(new URL(`${name}/migration.sql`, directory), 'utf8');
    const normalized = sql.replace(/\r\n/g, '\n');
    const checksums = [normalized, normalized.replace(/\n/g, '\r\n')].map(content => createHash('sha256').update(content).digest('hex'));
    const applied = history[index];
    check(applied.name === name && applied.finished && checksums.includes(applied.checksum),
      `Development migration history differs at ${name}`);
  }
  console.log(`Neon Development direct connection and ${local.length} migration checksums verified.`);
}

export async function verifyMigrationHistory(directUrl: string, expectedLast: string, connectionTimeoutMillis = 5_000) {
  const direct = createPrismaClient({ databaseUrl: directUrl, pool: { max: 1, connectionTimeoutMillis, query_timeout: 10_000 } });
  try {
    await assertMigrationHistory(direct, expectedLast);
  } finally { await direct.$disconnect(); }
  console.log('Neon Development direct history connection released.');
}

export async function businessSnapshot(db: DatabaseClient, ownerId: string, otherOwnerId = ownerId) {
  // Return only aggregates. Include complete queue rows so timestamps and leases are also covered.
  const [summary] = await db.$queryRaw<Array<{ documents: number; tasks: number; outbox: number; pending: number; digest: string }>>`
    WITH documents_snapshot AS (
      SELECT id, status, indexed_version, content_version, updated_at FROM documents
      WHERE owner_id NOT IN (${ownerId}::uuid, ${otherOwnerId}::uuid)
    ), tasks_snapshot AS (
      SELECT * FROM async_tasks WHERE owner_id NOT IN (${ownerId}::uuid, ${otherOwnerId}::uuid)
    ), outbox_snapshot AS (
      SELECT e.* FROM outbox_events e JOIN tasks_snapshot t ON t.id = e.task_id
    )
    SELECT (SELECT count(*)::int FROM documents_snapshot) AS documents,
           (SELECT count(*)::int FROM tasks_snapshot) AS tasks,
           (SELECT count(*)::int FROM outbox_snapshot) AS outbox,
           (SELECT count(*)::int FROM outbox_snapshot WHERE state = 'pending') AS pending,
           md5(concat_ws('|',
             (SELECT string_agg(md5(to_jsonb(d)::text), '' ORDER BY id) FROM documents_snapshot d),
             (SELECT string_agg(md5(to_jsonb(t)::text), '' ORDER BY id) FROM tasks_snapshot t),
             (SELECT string_agg(md5(to_jsonb(e)::text), '' ORDER BY id) FROM outbox_snapshot e)
           )) AS digest
  `;
  return summary;
}

export async function beforeDeadline<T>(work: Promise<T>, message: string): Promise<T> {
  const control = new AbortController();
  try {
    return await Promise.race([work, sleep(60_000, undefined, { signal: control.signal }).then(() => {
      throw new CheckError(message);
    })]);
  } finally { control.abort(); }
}

async function integration(databaseUrl: string, config: QueueConfig, data: ReturnType<typeof fixture>) {
  check(config.prefix === data.prefix, 'Test queue prefix does not belong to this run');
  const db = createPrismaClient({ databaseUrl, pool: { query_timeout: 10_000 } });
  const { ownerId, baseId, sessionId, payload } = data;
  const { documentId, taskId, outboxEventId, contentVersion } = payload;
  const email = `task8-${ownerId}@example.invalid`;
  const passwordHash = 'task8-fixture-without-password';
  const sessionToken = createSessionToken();
  const log = (message: string) => console.log(message);
  let creationAttempted = false;
  let processorCalls = 0;
  let queuedRetry = false;
  let executionLeaseChecks = 0;
  let previousLease: string | null = null;
  let baseline: Awaited<ReturnType<typeof businessSnapshot>> | undefined;
  const handlers: DocumentHandlers = new Map([['reindex_document', async () => {
    const task = await db.asyncTask.findUniqueOrThrow({ where: { id: taskId, ownerId } });
    if (task.status === 'running' && task.runToken && task.runToken !== previousLease &&
        task.runLeaseExpiresAt && +task.runLeaseExpiresAt > Date.now()) {
      executionLeaseChecks += 1;
      previousLease = task.runToken;
    }
    if (++processorCalls === 1) throw new Error('Synthetic retry fixture');
  }]]);
  let runtime: WorkerRuntime | undefined;
  let observer: ReturnType<typeof createDocumentQueue> | undefined;
  try {
    await verifyDevelopmentTarget(db);
    baseline = await businessSnapshot(db, ownerId);
    observer = createDocumentQueue(config, log);
    const queue = observer.queue;
    await beforeDeadline(queue.waitUntilReady(), 'Test queue did not become ready');
    check(await observer.redis.ping() === 'PONG', 'Development Redis TCP TLS PING failed');
    log('Development Redis TCP TLS connection verified.');
    creationAttempted = true;
    await db.$transaction(async tx => {
      const now = new Date();
      await tx.user.create({ data: {
        id: ownerId, email, passwordHash,
        role: 'user', status: 'active', createdAt: now, updatedAt: now,
      } });
      await tx.session.create({ data: {
        id: sessionId, userId: ownerId, tokenHash: sessionTokenHash(sessionToken)!,
        createdAt: now, expiresAt: new Date(+now + 5 * 60_000),
      } });
      await tx.knowledgeBase.create({ data: { id: baseId, ownerId, name: 'Task 8 integration fixture' } });
      await tx.document.create({ data: {
        id: documentId, knowledgeBaseId: baseId, ownerId, sourceType: 'markdown_editor', fileName: 'Queue fixture',
        mimeType: 'text/markdown', sizeBytes: 0, contentVersion, status: 'queued',
      } });
      await tx.documentMarkdownVersion.create({ data: { documentId, contentVersion, content: '' } });
      await tx.asyncTask.create({ data: {
        id: taskId, ownerId, type: 'reindex_document', resourceId: documentId, resourceVersion: contentVersion,
      } });
      await tx.outboxEvent.create({ data: { id: outboxEventId, taskId, eventType: 'reindex_document', documentId, contentVersion } });
    });
    await verifyTaskApi(payload, sessionToken, 'queued');
    runtime = new WorkerRuntime(register => {
      startDocumentQueue(register, db, config, handlers, log, { mode: 'isolated', ownerId, outboxEventIds: [outboxEventId] });
    });
    await runtime.start();
    const deadline = Date.now() + 60_000;
    let duplicateVerified = false;
    for (;;) {
      const task = await db.asyncTask.findUniqueOrThrow({
        where: { id: taskId, ownerId }, include: { document: true, outboxEvent: true },
      });
      if (processorCalls === 1 && task.status === 'queued') queuedRetry = true;
      const job = await queue.getJob(outboxEventId);
      if (job && !duplicateVerified) {
        await queue.add('reindex_document', payload, { jobId: outboxEventId });
        duplicateVerified = true;
      }
      if (task.status === 'succeeded' && task.outboxEvent?.state === 'published' && job && await job.getState() === 'completed') {
        check(task.document.indexedVersion === null && task.document.status !== 'ready', 'Fixture published an index unexpectedly');
        check(queuedRetry && processorCalls === 2 && duplicateVerified && job.attemptsMade === 2,
          'Retry or duplicate behaviour differed');
        check(executionLeaseChecks === 2 && !task.runToken && !task.runLeaseExpiresAt &&
          task.outboxEvent.attemptCount === 1 && task.outboxEvent.publishedAt && !task.outboxEvent.leaseToken &&
          !task.outboxEvent.leaseExpiresAt, 'Execution or Outbox lease state differed');
        break;
      }
      check(Date.now() < deadline, 'Document queue integration timed out');
      await sleep(250);
    }
    await verifyTaskApi(payload, sessionToken, 'succeeded');
    log('Development Queue, Dispatcher, retry, same-ID deduplication and Consumer passed.');
  } finally {
    const workerStopped = !runtime || (await runtime.stop()).length === 0;
    try {
      check(workerStopped, 'Test worker shutdown could not be confirmed; fixture cleanup withheld');
      if (runtime) log('Test Dispatcher and Worker stopped.');
    } finally {
      try {
        if (observer) {
          try {
            if (workerStopped) {
              // config.prefix is generated for this run and cannot be supplied externally.
              await beforeDeadline(observer.queue.obliterate(), 'Could not clean the isolated test queue');
              let cursor = '0';
              do {
                const [next, keys] = await observer.redis.scan(cursor, 'MATCH', `${data.prefix}:${queueName}:*`, 'COUNT', 100);
                check(keys.length === 0, 'Test queue residual keys remain');
                cursor = next;
              } while (cursor !== '0');
              log('Isolated BullMQ test queue residual keys: 0.');
            }
          } finally {
            try { await observer.close(); } finally { observer.disconnect(); }
          }
        }
      } finally {
        try {
          if (workerStopped && baseline) {
            if (creationAttempted) {
              // A lost create acknowledgement does not bypass confirmation of the exact fixture owner.
              const owner = { id: ownerId, email, passwordHash };
              await db.$transaction(async tx => {
                if (!(await tx.user.count({ where: owner }))) return;
                await tx.outboxEvent.deleteMany({ where: { id: outboxEventId, taskId, documentId, contentVersion, task: { ownerId } } });
                await tx.asyncTask.deleteMany({ where: { id: taskId, ownerId, resourceId: documentId, resourceVersion: contentVersion } });
                await tx.documentMarkdownVersion.deleteMany({ where: { documentId, contentVersion, document: { ownerId, knowledgeBaseId: baseId } } });
                await tx.document.deleteMany({ where: { id: documentId, ownerId, knowledgeBaseId: baseId } });
                await tx.knowledgeBase.deleteMany({ where: { id: baseId, ownerId } });
                await tx.session.deleteMany({ where: { id: sessionId, userId: ownerId } });
                await tx.user.deleteMany({ where: owner });
              });
            }
            const residuals = await db.$transaction([
              db.user.count({ where: { id: ownerId } }), db.session.count({ where: { id: sessionId } }),
              db.knowledgeBase.count({ where: { id: baseId } }), db.document.count({ where: { id: documentId } }),
              db.documentMarkdownVersion.count({ where: { documentId } }), db.asyncTask.count({ where: { id: taskId } }),
              db.outboxEvent.count({ where: { id: outboxEventId } }),
            ]);
            log(`Test database residuals (user, Session, knowledge base, document, version, task, Outbox): ${residuals.join(', ')}.`);
            check(residuals.every(count => count === 0), 'Test database residuals remain; only confirmed fixtures may be removed');
            const after = await businessSnapshot(db, ownerId);
            check(JSON.stringify(baseline) === JSON.stringify(after), 'Non-fixture documents, tasks or Outbox changed during acceptance');
            log(`Business snapshot unchanged (${after.documents} documents, ${after.tasks} tasks, ${after.outbox} Outbox, ${after.pending} pending).`);
          }
        } finally { await db.$disconnect(); }
      }
    }
  }
}

async function verifyTaskApi(payload: DocumentJob, token: string, status: 'queued' | 'succeeded') {
  const response = await fetch(`http://localhost:5173/api/v1/tasks/${payload.taskId}`, {
    headers: { cookie: `ak_hub_session=${token}` }, signal: AbortSignal.timeout(10_000), redirect: 'error',
  });
  check(response.ok, `Task API through the local Web proxy returned HTTP ${response.status}`);
  const { data } = await response.json();
  check(data?.id === payload.taskId && data.resourceId === payload.documentId && data.resourceVersion === payload.contentVersion &&
    data.status === status && data.processingAvailable === false, 'Task API did not return the persisted fixture state with the gate closed');
  console.log(`Task API through the Web proxy verified persisted ${status} state.`);
}

export async function main() {
  const mode = process.argv[2];
  check(process.argv.length === 3 && (mode === '--dry-run' || mode === '--development'),
    'Pass --dry-run or --development to the isolated integration entry');
  const { databaseUrl, directUrl, redisUrl } = await readDocumentQueueTestTargets();
  const data = fixture();
  if (mode === '--dry-run') {
    console.log('Development target configuration and isolated fixture scope validated offline.');
    return;
  }
  await verifyMigrationHistory(directUrl, '20261206000000_add_markdown_documents');
  await integration(databaseUrl, { redisUrl, prefix: data.prefix }, data);
  console.log('Development fixture queue and database connections released.');
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error(error instanceof CheckError ? error.message : 'Document queue integration failed (details withheld).');
    process.exitCode = 1;
  }
}
