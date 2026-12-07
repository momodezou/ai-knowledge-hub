import '../src/infrastructure/redis/redis-debug.js';
import { spawnSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import { Prisma } from '../src/generated/prisma/client.js';
import { createPrismaClient } from '../src/infrastructure/database/prisma.factory.js';
import type { DatabaseClient } from '../src/infrastructure/database/prisma.types.js';
import { assertDocumentChunkSchema } from '../src/infrastructure/document-queue/capability.js';
import { check, verifyDevelopmentTarget } from './development-db.js';
import { assertMigrationHistory } from './test-document-queue.js';

const previousMigration = '20261206000000_add_markdown_documents';
export const indexMigration = '20261207000000_add_document_chunks';
const migrationNames = ['20261203081534_init', '20261205000000_add_knowledge_bases', previousMigration, indexMigration];
type SnapshotTable = { name: string; count: number; digest: string };

export function summarizeAcceptanceError(error: unknown): string {
  const failure = error as {
    code?: string; message?: string;
    cause?: { code?: string };
    meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string; kind?: string } } };
  } | null;
  const driver = failure?.meta?.driverAdapterError?.cause;
  const safe = /^(?:P\d{4}|[0-9A-Z]{5}|EACCES|ECONNREFUSED|ECONNRESET|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)$/;
  const codes = [failure?.code, failure?.meta?.code, driver?.originalCode, failure?.cause?.code]
    .filter((value): value is string => typeof value === 'string' && safe.test(value));
  const kind = driver?.kind;
  if (kind && ['DatabaseNotReachable', 'SocketTimeout', 'ConnectionClosed', 'TlsConnectionError'].includes(kind)) codes.push(kind);
  if (failure?.message && /(?:timed?\s*out|timeout)/i.test(failure.message)) codes.push('timeout');
  return [...new Set(codes)].join(', ') || 'details withheld';
}

export async function retryDevelopmentRead<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const detail = summarizeAcceptanceError(error);
    if (!/timeout|P1001|P1002|ECONNRESET|ConnectionClosed/i.test(detail)) throw error;
    console.log(`Transient Development read error (${detail}). Retrying once.`);
    await sleep(750);
    return read();
  }
}

export async function snapshotBusiness(db: DatabaseClient, withChunks: boolean, fixtureOwners: string[] = []) {
  const scope = fixtureOwners.length
    ? Prisma.sql`WHERE id NOT IN (${Prisma.join(fixtureOwners.map(id => Prisma.sql`${id}::uuid`))})`
    : Prisma.empty;
  const tables = await db.$queryRaw<SnapshotTable[]>(Prisma.sql`
    WITH b_users AS (SELECT * FROM users ${scope}),
    b_sessions AS (SELECT s.* FROM sessions s JOIN b_users u ON u.id = s.user_id),
    b_bases AS (SELECT b.* FROM knowledge_bases b JOIN b_users u ON u.id = b.owner_id),
    b_docs AS (SELECT d.* FROM documents d JOIN b_bases b ON b.id = d.knowledge_base_id AND b.owner_id = d.owner_id),
    b_versions AS (SELECT v.* FROM document_markdown_versions v JOIN b_docs d ON d.id = v.document_id),
    b_tasks AS (SELECT t.* FROM async_tasks t JOIN b_docs d ON d.id = t.resource_id AND d.owner_id = t.owner_id),
    b_outbox AS (SELECT o.* FROM outbox_events o JOIN b_tasks t ON t.id = o.task_id)
    SELECT 'users' AS name, count(*)::int AS count, coalesce(md5(string_agg(md5(to_jsonb(u)::text), '' ORDER BY id)), '') AS digest FROM b_users u
    UNION ALL SELECT 'sessions', count(*)::int, coalesce(md5(string_agg(md5(to_jsonb(s)::text), '' ORDER BY id)), '') FROM b_sessions s
    UNION ALL SELECT 'knowledge_bases', count(*)::int, coalesce(md5(string_agg(md5(to_jsonb(b)::text), '' ORDER BY id)), '') FROM b_bases b
    UNION ALL SELECT 'documents', count(*)::int, coalesce(md5(string_agg(md5(to_jsonb(d)::text), '' ORDER BY id)), '') FROM b_docs d
    UNION ALL SELECT 'versions', count(*)::int,
      coalesce(md5(string_agg(md5(to_jsonb(v)::text), '' ORDER BY document_id, content_version)), '') FROM b_versions v
    UNION ALL SELECT 'tasks', count(*)::int, coalesce(md5(string_agg(md5(to_jsonb(t)::text), '' ORDER BY id)), '') FROM b_tasks t
    UNION ALL SELECT 'outbox', count(*)::int, coalesce(md5(string_agg(md5(to_jsonb(o)::text), '' ORDER BY id)), '') FROM b_outbox o
    UNION ALL SELECT 'pending', count(*)::int, coalesce(md5(string_agg(md5(to_jsonb(o)::text), '' ORDER BY id)), '')
      FROM b_outbox o WHERE state = 'pending'
    ${withChunks ? Prisma.sql`
        UNION ALL SELECT 'chunks', count(*)::int, coalesce(md5(string_agg(md5(to_jsonb(c)::text), '' ORDER BY c.id)), '')
        FROM document_chunks c JOIN b_docs d ON d.id = c.document_id
      ` : Prisma.empty}
    ORDER BY name
  `);
  return tables;
}

export function assertBusinessSnapshot(before: SnapshotTable[], after: SnapshotTable[]) {
  check(JSON.stringify(before) === JSON.stringify(after), 'An existing business table count or digest changed');
  console.log('Existing business tables match: ' + before.map(table => `${table.name}=${table.count}`).join(', '));
}

async function identifyTarget(db: DatabaseClient) {
  const [identity] = await db.$queryRaw<Array<{
    databaseId: string; schemaId: string; vectorVersion: string | null; chunkTable: string | null;
  }>>`
    SELECT (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS "databaseId",
      (SELECT oid::text FROM pg_namespace WHERE nspname = current_schema()) AS "schemaId",
      (SELECT e.extversion FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname = 'vector' AND n.nspname = 'public') AS "vectorVersion",
      to_regclass('public.document_chunks')::text AS "chunkTable"
  `;
  check(identity?.databaseId && identity.schemaId && identity.vectorVersion, 'Development target lacks pgvector in public');
  const [probe] = await db.$queryRaw<{ dimensions: number; distance: number }[]>`
    SELECT vector_dims('[1,0]'::vector) AS dimensions, '[1,0]'::vector <=> '[0,1]'::vector AS distance
  `;
  check(probe?.dimensions === 2 && probe.distance === 1, 'Development vector extension did not execute the cosine probe');
  return identity;
}

export async function checkDevelopmentMigration(databaseUrl: string, directUrl: string, applied: boolean) {
  const local = (await readdir(new URL('../prisma/migrations/', import.meta.url), { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  check(JSON.stringify(local) === JSON.stringify(migrationNames), 'Unexpected local migration list');
  const pool = { max: 1, connectionTimeoutMillis: 20_000, query_timeout: 15_000 };
  const db = createPrismaClient({ databaseUrl, pool });
  const direct = createPrismaClient({ databaseUrl: directUrl, pool });
  try {
    console.log('Checking Neon Development direct migration history.');
    await assertMigrationHistory(direct, applied ? indexMigration : previousMigration);
    await verifyDevelopmentTarget(db);
    await verifyDevelopmentTarget(direct);
    const pooledTarget = await identifyTarget(db);
    const directTarget = await identifyTarget(direct);
    check(JSON.stringify(pooledTarget) === JSON.stringify(directTarget), 'Pooled and direct database identities differ');
    const before = await snapshotBusiness(db, false);
    const fromDirect = await snapshotBusiness(direct, false);
    check(JSON.stringify(before) === JSON.stringify(fromDirect), 'Pooled and direct business snapshots differ');
    check(Boolean(pooledTarget.chunkTable) === applied, 'Document chunk table state does not match migration history');
    console.log(`Development pooled/direct targets match. pgvector ${pooledTarget.vectorVersion} passed the SQL probe.`);
    if (applied) {
      await verifyInstalledChunkSchema(db);
      check(await db.documentChunk.count() === 0, 'The newly migrated table should have no chunks before fixture indexing');
    } else {
      console.log(`Sole pending migration: ${indexMigration}`);
    }
    return before;
  } finally {
    await Promise.all([db.$disconnect(), direct.$disconnect()]);
    console.log('Neon pooled and direct check connections released.');
  }
}

async function verifyInstalledChunkSchema(db: DatabaseClient) {
  await assertDocumentChunkSchema(db);
  const constraints = await db.$queryRaw<Array<{ name: string; definition: string }>>`
    SELECT conname AS name, pg_get_constraintdef(oid) AS definition FROM pg_constraint
    WHERE conrelid = 'public.document_chunks'::regclass AND convalidated
  `;
  const indexes = await db.$queryRaw<Array<{ name: string; definition: string }>>`
    SELECT indexname AS name, indexdef AS definition FROM pg_indexes
    WHERE schemaname = 'public' AND tablename = 'document_chunks'
  `;
  const columns = await db.$queryRaw<Array<{ name: string; type: string }>>`
    SELECT attname AS name, format_type(atttypid, atttypmod) AS type FROM pg_attribute
    WHERE attrelid = 'public.document_chunks'::regclass AND attname IN ('id', 'embedding') AND attnotnull
  `;
  const constraint = (suffix: string) => constraints.find(row => row.name === 'document_chunks_' + suffix)
    ?.definition.replaceAll('"', '').replaceAll('public.', '');
  check(columns.some(column => column.name === 'id' && column.type === 'uuid') &&
    columns.some(column => column.name === 'embedding' && column.type === 'vector(1024)') &&
    constraint('pkey') === 'PRIMARY KEY (id)', 'Document chunk primary key or vector type differs');
  const foreignKey = constraint('document_id_content_version_fkey');
  check(foreignKey?.includes('FOREIGN KEY (document_id, content_version) REFERENCES document_markdown_versions(document_id, content_version)') &&
    foreignKey.includes('ON UPDATE CASCADE') && foreignKey.includes('ON DELETE CASCADE'),
  'Document chunk composite Markdown version foreign key differs');
  for (const [suffix, expression] of [['position', 'position >= 0'], ['page_number', 'page_number > 0'], ['token_count', 'token_count >= 0']]) {
    check(constraint(suffix + '_check')?.includes(expression), `Document chunk ${suffix} check differs`);
  }
  check(indexes.some(row => row.name === 'document_chunks_document_id_content_version_position_key' &&
    /^CREATE UNIQUE INDEX .* USING btree \(document_id, content_version, "?position"?\)$/.test(row.definition)),
  'Document chunk position unique index differs');
  console.log('document_chunks verified: UUID primary key, vector(1024), composite version FK, unique B-tree and three checks.');
}

export async function verifyDevelopmentRedis(redisUrl: string) {
  const redis = new Redis(redisUrl, {
    lazyConnect: true, connectTimeout: 5_000, commandTimeout: 5_000, maxRetriesPerRequest: 0, retryStrategy: () => null,
  });
  redis.on('error', () => {});
  try {
    await redis.connect();
    check(await redis.ping() === 'PONG', 'Approved Development Upstash returned an unexpected PING response');
    console.log('Approved Development Upstash TLS PING passed.');
  } finally {
    redis.disconnect();
  }
}

export function runPrismaMigration(directUrl: string, action: 'deploy' | 'status') {
  const require = createRequire(import.meta.url);
  const cli = join(dirname(require.resolve('prisma/package.json')), 'build', 'index.js');
  const result = spawnSync(process.execPath, [cli, 'migrate', action, '--config', 'prisma.config.ts'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { ...process.env, DIRECT_URL: directUrl },
    encoding: 'utf8', timeout: 90_000, windowsHide: true,
  });
  // Prisma output can include a connection target. Only emit the exit status and safe Prisma codes.
  const diagnostic = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const code = diagnostic.match(/\bP\d{4}\b/)?.[0];
  const reason = code ?? (/(?:timed?\s*out|timeout|can't reach database server)/i.test(diagnostic) ? 'connection timeout' :
    /schema engine error/i.test(diagnostic) ? 'schema engine error' : result.status ?? result.error?.name ?? 'unknown');
  check(result.status === 0, `Prisma migrate ${action} failed (${reason})`);
  console.log(`Prisma migrate ${action} passed.`);
}
