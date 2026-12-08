import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { ApiError } from '../src/errors/api-error.js';
import { Prisma } from '../src/generated/prisma/client.js';
import { defaultChatBaseUrl, defaultChatModel, readChatCompletionConfig } from '../src/infrastructure/chat-completion/config.js';
import { ChatCompletionError, SiliconFlowChatProvider, type ChatCompletionMetrics, type ChatCompletionProvider } from '../src/infrastructure/chat-completion/provider.js';
import { createPrismaClient } from '../src/infrastructure/database/prisma.factory.js';
import type { DatabaseClient } from '../src/infrastructure/database/prisma.types.js';
import { embeddingBaseUrl, readEmbeddingConfig } from '../src/infrastructure/embedding/config.js';
import { EmbeddingError, SiliconFlowEmbeddingProvider, type EmbeddingMetrics, type EmbeddingProvider } from '../src/infrastructure/embedding/provider.js';
import { ConversationService } from '../src/service/conversation.service.js';
import { insufficientEvidence, parseRagAnswer } from '../src/service/rag-context.js';
import { RagState } from '../src/service/rag-state.js';
import { RagEngine } from '../src/service/rag.service.js';
import { SemanticSearch } from '../src/service/semantic-search.service.js';
import { CheckError, check, readDevelopmentUrl, validateDevelopmentDirectUrl, verifyDevelopmentTarget } from './development-db.js';
import { assertBusinessSnapshot, indexMigration, retryDevelopmentRead, snapshotBusiness, summarizeAcceptanceError } from './document-index-acceptance-db.js';
import { assertMigrationHistory } from './test-document-queue.js';

const migration = '20261207010000_add_rag_conversations';
const auditDirectory = new URL('../../../dist/task10-neon-audit/', import.meta.url);
const question = 'Which colour does the demo sensor report when water is low?';
const followup = 'And what colour signals an adequate level?';
const missingFact = 'What material is the housing of the demo sensor made from?';
const context = 'Synthetic Task 10 fixture. The demonstration sensor turns purple when the water level is low, and green when it is adequate.';
const title = 'Task 10 synthetic sensor';
const allowedQueries = new Set([question, [followup, question].join('\n'), [missingFact, followup].join('\n'),
  [question, missingFact].join('\n')]);
const signal = () => AbortSignal.timeout(90_000);
const input = (content: string) => ({ content, clientMessageId: randomUUID() });
const fixtureEmail = (id: string) => 'task10-' + id + '@example.invalid';
const fixtureKeys = ['owner', 'otherOwner', 'base', 'emptyBase', 'doc', 'chunk', 'thread', 'emptyThread'] as const;
type FixtureIds = Record<typeof fixtureKeys[number], string>;
type AuditSnapshot = Awaited<ReturnType<typeof snapshotBusiness>>;
const fixtureRecord = new URL('fixture.json', auditDirectory);

async function readEnv() {
  const env = parseEnv(await readFile(new URL('../../../.env', import.meta.url), 'utf8'));
  check([env.NODE_ENV, process.env.NODE_ENV].every(value => !value || ['local', 'development'].includes(value.trim())),
    'RAG integration requires the Development environment.');
  for (const key of ['LLM_PROVIDER', 'LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY', 'DIRECT_URL',
    'EMBEDDING_PROVIDER', 'EMBEDDING_BASE_URL', 'EMBEDDING_MODEL', 'EMBEDDING_API_KEY', 'EMBEDDING_DIMENSIONS']) {
    check(process.env[key] === undefined || process.env[key]?.trim() === env[key]?.trim(), 'Inherited configuration differs from root .env.');
  }
  return env;
}

async function ragSnapshot(db: DatabaseClient, owners: string[]) {
  return db.$queryRaw(Prisma.sql`
    WITH c AS (SELECT * FROM conversations WHERE owner_id NOT IN (${Prisma.join(owners.map(id => Prisma.sql`${id}::uuid`))})),
    m AS (SELECT m.* FROM messages m JOIN c ON c.id = m.conversation_id),
    s AS (SELECT s.* FROM message_citations s JOIN m ON m.id = s.message_id)
    SELECT 'conversations' AS name, count(*)::int, md5(string_agg(md5(to_jsonb(c)::text), '' ORDER BY id)) AS digest FROM c
    UNION ALL SELECT 'messages', count(*)::int, md5(string_agg(md5(to_jsonb(m)::text), '' ORDER BY id)) FROM m
    UNION ALL SELECT 'citations', count(*)::int, md5(string_agg(md5(to_jsonb(s)::text), '' ORDER BY id)) FROM s
    ORDER BY name
  `);
}

async function clearFixture(db: DatabaseClient, ids: FixtureIds) {
  const { owner, otherOwner, base, emptyBase, doc, thread, emptyThread } = ids;
  const owners = [owner, otherOwner];
  try {
    await db.$transaction(async tx => {
      await tx.conversation.deleteMany({ where: { id: { in: [thread, emptyThread] }, ownerId: owner,
        knowledgeBaseId: { in: [base, emptyBase] } } });
      const document = { id: doc, ownerId: owner, knowledgeBaseId: base, fileName: title };
      await tx.documentMarkdownVersion.deleteMany({ where: { documentId: doc, document } });
      await tx.document.deleteMany({ where: document });
      await tx.knowledgeBase.deleteMany({ where: { id: { in: [base, emptyBase] }, ownerId: owner,
        name: { in: ['Task 10 sensor fixture', 'Task 10 empty fixture'] } } });
      await tx.user.deleteMany({ where: { id: { in: owners }, email: { in: owners.map(fixtureEmail) } } });
    }, { timeout: 20_000, maxWait: 10_000 });
  } catch (error) {
    console.error('Cleanup requires review of fixture IDs:', ids);
    throw new CheckError('Fixture cleanup transaction failed (' + summarizeAcceptanceError(error) + ').');
  }
}

async function readFixtureResidue(db: DatabaseClient, ids: FixtureIds) {
  const { owner, otherOwner, base, emptyBase, doc, chunk, thread, emptyThread } = ids;
  const [remaining] = await retryDevelopmentRead(() => db.$queryRaw<Record<string, number>[]>`
    SELECT
      (SELECT count(*)::int FROM users WHERE id IN (${owner}::uuid, ${otherOwner}::uuid)) AS users,
      (SELECT count(*)::int FROM knowledge_bases WHERE id IN (${base}::uuid, ${emptyBase}::uuid)) AS "knowledgeBases",
      (SELECT count(*)::int FROM documents WHERE id = ${doc}::uuid) AS documents,
      (SELECT count(*)::int FROM document_markdown_versions WHERE document_id = ${doc}::uuid) AS "markdownVersions",
      (SELECT count(*)::int FROM document_chunks WHERE id = ${chunk}::uuid OR document_id = ${doc}::uuid) AS chunks,
      (SELECT count(*)::int FROM conversations WHERE id IN (${thread}::uuid, ${emptyThread}::uuid)) AS conversations,
      (SELECT count(*)::int FROM messages WHERE conversation_id IN (${thread}::uuid, ${emptyThread}::uuid)) AS messages,
      (SELECT count(*)::int FROM message_citations WHERE source_document_id = ${doc}::uuid) AS citations,
      (SELECT count(*)::int FROM async_tasks WHERE resource_id = ${doc}::uuid) AS "asyncTasks",
      (SELECT count(*)::int FROM outbox_events WHERE document_id = ${doc}::uuid) AS "outboxEvents",
      (SELECT count(*)::int FROM sessions WHERE user_id IN (${owner}::uuid, ${otherOwner}::uuid)) AS sessions
  `);
  check(remaining, 'Fixture residue query returned no report.');
  return remaining;
}

async function verifyCleanup(db: DatabaseClient, ids: FixtureIds, business: AuditSnapshot, rag: unknown) {
  let remaining = await readFixtureResidue(db, ids);
  if (Object.values(remaining).some(count => count !== 0)) {
    await clearFixture(db, ids);
    remaining = await readFixtureResidue(db, ids);
  }
  console.log('Fixture rows remaining:', JSON.stringify(remaining));
  check(Object.values(remaining).every(count => count === 0), 'Fixture rows remain. See the local fixture manifest.');
  const owners = [ids.owner, ids.otherOwner];
  assertBusinessSnapshot(business, await retryDevelopmentRead(() => snapshotBusiness(db, true, owners)));
  check(JSON.stringify(rag) === JSON.stringify(await retryDevelopmentRead(() => ragSnapshot(db, owners))),
    'Existing RAG rows changed during the run.');
  console.log('Existing conversation, message, and citation digests match.');
}

export async function runRagFixture(db: DatabaseClient, embed: EmbeddingProvider, chat: ChatCompletionProvider,
  recordAudit = false) {
  const ids = Object.fromEntries(fixtureKeys.map(key => [key, randomUUID()])) as FixtureIds;
  const { owner, otherOwner, base, emptyBase, doc, chunk, thread, emptyThread } = ids;
  const owners = [owner, otherOwner];
  const before = await snapshotBusiness(db, true, owners);
  const beforeRag = await ragSnapshot(db, owners);
  if (recordAudit) {
    await mkdir(auditDirectory, { recursive: true });
    await writeFile(fixtureRecord, JSON.stringify({ ids, business: before, rag: beforeRag }, null, 2), { flag: 'wx' });
  }
  const conversations = new ConversationService();
  conversations.prisma = { client: db } as ConversationService['prisma'];
  let fixtureVector: readonly number[];
  let changeDuringGeneration = false;
  let chatCalls = 0;
  const search = new SemanticSearch(db, {
    modelId: embed.modelId,
    embedBatch: (values, abort) => embed.embedBatch(values, abort),
    async embedQuery(value, abort) {
      abort.throwIfAborted();
      return changeDuringGeneration ? fixtureVector : embed.embedQuery(value, abort);
    },
  });
  const engine = new RagEngine(new RagState(db), async (ownerId, baseId, query, abort) => {
    check(ownerId === owner && (baseId === base || baseId === emptyBase) && allowedQueries.has(query.query), 'Unexpected fixture search scope.');
    return search.search(ownerId, baseId, query, abort);
  }, () => ({
    embeddingId: embed.modelId,
    chat: { async complete(messages, abort) {
      const prompt = JSON.parse(messages.at(-1)?.content ?? '{}') as { question?: string; sources?: { title: string; content: string }[] };
      check([question, followup, missingFact].includes(prompt.question ?? '') && prompt.sources?.length === 1 &&
        prompt.sources[0].title === title && prompt.sources[0].content === context, 'Chat payload contains an unexpected source.');
      if (changeDuringGeneration) {
        await db.$transaction(async tx => {
          await tx.documentMarkdownVersion.create({ data: { documentId: doc, contentVersion: 2, content: 'Synthetic replacement.' } });
          await tx.document.update({ where: { id: doc, ownerId: owner, knowledgeBaseId: base, contentVersion: 1 },
            data: { contentVersion: 2, indexedVersion: null, status: 'queued' } });
        });
        return { content: '{"kind":"answer","answer":"The demonstration sensor turns purple [1]."}',
          model: 'offline-state-probe', usage: { inputTokens: null, outputTokens: null, totalTokens: null } };
      }
      check(++chatCalls <= 3, 'Chat call budget exceeded.');
      return chat.complete(messages, abort);
    } },
  }));

  try {
    const [vector] = await embed.embedBatch([context], signal());
    fixtureVector = vector;
    const at = new Date();
    await db.$transaction(async tx => {
      await tx.user.createMany({ data: owners.map(id => ({
        id, email: fixtureEmail(id), passwordHash: 'synthetic-disabled-login', role: 'user',
        status: 'disabled', createdAt: at, updatedAt: at,
      })) });
      await tx.knowledgeBase.createMany({ data: [{ id: base, ownerId: owner, name: 'Task 10 sensor fixture' },
        { id: emptyBase, ownerId: owner, name: 'Task 10 empty fixture' }] });
      await tx.conversation.createMany({ data: [{ id: thread, ownerId: owner, knowledgeBaseId: base },
        { id: emptyThread, ownerId: owner, knowledgeBaseId: emptyBase }] });
      await tx.document.create({ data: {
        id: doc, ownerId: owner, knowledgeBaseId: base, fileName: title,
        sourceType: 'markdown_editor', mimeType: 'text/markdown', sizeBytes: Buffer.byteLength(context),
        contentVersion: 1, indexedVersion: 1, status: 'ready',
      } });
      await tx.documentMarkdownVersion.create({ data: { documentId: doc, contentVersion: 1, content: context } });
      await tx.$executeRaw`INSERT INTO document_chunks (id, document_id, content_version, position, content, embedding_model, embedding)
        VALUES (${chunk}::uuid, ${doc}::uuid, 1, 0, ${context}, ${embed.modelId}, ${JSON.stringify(vector)}::vector(1024))`;
    });

    await expectCode(() => engine.ask(otherOwner, thread, input(question), signal()), 'CONVERSATION_NOT_FOUND');
    const first = input(question);
    for (const [turn, expectedColour] of [[first, 'purple'], [input(followup), 'green']] as const) {
      const { assistantMessage } = await engine.ask(owner, thread, turn, signal());
      const savedSources = await db.messageCitation.findMany({ where: { messageId: assistantMessage.id }, select: { chunkId: true } });
      check(assistantMessage.status === 'completed' && assistantMessage.citations.length === 1 &&
        savedSources.length === 1 && savedSources[0].chunkId === chunk && assistantMessage.citations[0].sourceContentVersion === 1 &&
        assistantMessage.content?.toLowerCase().includes(expectedColour),
      'Expected a completed cited answer for the synthetic sensor.');
      console.log(JSON.stringify({ question: turn.content, answer: assistantMessage.content, citations: assistantMessage.citations.map(source => ({
        number: source.sourceNumber, version: source.sourceContentVersion, position: source.position,
      })) }));
    }
    const restored = await conversations.messages(owner, thread, { limit: 20, clientMessageId: first.clientMessageId });
    check(restored.items.length === 2 && restored.items[1].citations.length === 1, 'History did not recover the turn.');
    await expectCode(() => conversations.messages(otherOwner, thread, { limit: 20, clientMessageId: first.clientMessageId }), 'CONVERSATION_NOT_FOUND');
    const insufficientWithDocuments = await engine.ask(owner, thread, input(missingFact), signal());
    check(insufficientWithDocuments.assistantMessage.content === insufficientEvidence &&
      !insufficientWithDocuments.assistantMessage.citations.length && chatCalls === 3,
    'Chat did not distinguish insufficient evidence from a cited answer.');
    console.log(JSON.stringify({ question: missingFact, answer: insufficientWithDocuments.assistantMessage.content, citations: [] }));
    const insufficient = await engine.ask(owner, emptyThread, input(question), signal());
    check(insufficient.assistantMessage.content === insufficientEvidence && !insufficient.assistantMessage.citations.length &&
      Number(chatCalls) === 3, 'Empty knowledge base did not use the fixed response.');
    console.log(JSON.stringify({ fixture: 'empty knowledge base', question, answer: insufficient.assistantMessage.content, citations: [] }));

    changeDuringGeneration = true;
    const obsolete = input(question);
    await expectCode(() => engine.ask(owner, thread, obsolete, signal()), 'RAG_CONTEXT_CHANGED');
    const failed = (await conversations.messages(owner, thread, { limit: 20, clientMessageId: obsolete.clientMessageId })).items[1];
    check(failed?.status === 'failed' && failed.content === null && !failed.citations.length, 'Stale answer left partial state.');
    await db.documentChunk.deleteMany({ where: { id: chunk, documentId: doc, contentVersion: 1 } });
    const pastSource = await db.messageCitation.findFirst({ where: { messageId: restored.items[1].id, sourceDocumentId: doc } });
    const visible = (await conversations.messages(owner, thread, { limit: 20, clientMessageId: first.clientMessageId })).items[1].citations[0];
    check(pastSource?.chunkId === null && pastSource.sourceTitle === title && pastSource.sourceContentVersion === 1 &&
      visible?.sourceStatus === 'updated', 'Cleaned chunk did not preserve historical source metadata.');
    console.log('RAG fixture passed: cited turns, insufficient evidence, empty base, restored history, cross-user denial.');
    console.log('PostgreSQL with deterministic model substitutes: stale publication rejected, removed chunk retained its citation metadata.');
  } finally {
    await verifyCleanup(db, ids, before, beforeRag);
  }
}

async function expectCode(run: () => Promise<unknown>, code: string) {
  try { await run(); }
  catch (error) {
    check(error instanceof ApiError && error.code === code, 'Unexpected RAG result for guarded fixture.');
    return;
  }
  throw new CheckError('A guarded fixture operation succeeded unexpectedly.');
}

async function identifyDatabase(db: DatabaseClient) {
  const [schema] = await db.$queryRaw<Array<{
    databaseId: string; schemaId: string; vectorVersion: string | null; dimensions: number; ragTables: number;
  }>>`
    SELECT (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS "databaseId",
      (SELECT oid::text FROM pg_namespace WHERE nspname = current_schema()) AS "schemaId",
      (SELECT extversion FROM pg_extension WHERE extname = 'vector') AS "vectorVersion",
      vector_dims(array_fill(1, ARRAY[1024])::vector) AS dimensions,
      (SELECT count(*)::int FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('conversations', 'messages', 'message_citations')) AS "ragTables"
  `;
  return schema;
}

async function assertRagSchema(db: DatabaseClient) {
  const constraints = await db.$queryRaw<{ name: string; kind: string; action: string; definition: string }[]>`
    SELECT conname AS name, contype::text AS kind, confdeltype::text AS action, pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE convalidated AND conrelid IN ('public.conversations'::regclass,
      'public.messages'::regclass, 'public.message_citations'::regclass)
  `;
  const definition = (name: string) => constraints.find(row => row.name === name)?.definition
    .replaceAll('"', '').replaceAll('public.', '');
  for (const [name, expected] of [
    ['conversations_knowledge_base_id_owner_id_fkey', 'FOREIGN KEY (knowledge_base_id, owner_id) REFERENCES knowledge_bases(id, owner_id)'],
    ['messages_conversation_id_fkey', 'FOREIGN KEY (conversation_id) REFERENCES conversations(id)'],
    ['messages_conversation_id_reply_to_message_id_reply_to_role_fkey', 'REFERENCES messages(conversation_id, id, role)'],
    ['message_citations_message_id_message_role_message_status_fkey', 'REFERENCES messages(id, role, status)'],
    ['message_citations_chunk_id_fkey', 'FOREIGN KEY (chunk_id) REFERENCES document_chunks(id)'],
  ]) {
    check(definition(name)?.includes(expected), 'RAG foreign key differs: ' + name);
  }
  check(constraints.some(row => row.name === 'message_citations_chunk_id_fkey' && row.action === 'n'),
    'Citation chunk foreign key must use ON DELETE SET NULL.');
  const checks = constraints.filter(row => row.kind === 'c').map(row => row.name).sort();
  check(JSON.stringify(checks) === JSON.stringify([
    'conversations_title_check', 'message_citations_assistant_check', 'message_citations_source_check',
    'messages_role_check', 'messages_state_check',
  ]), 'RAG CHECK constraints differ.');
  const indexes = await db.$queryRaw<{ name: string; unique: boolean; predicate: string; definition: string }[]>`
    SELECT i.relname AS name, x.indisunique AND x.indisvalid AS "unique",
      pg_get_expr(x.indpred, x.indrelid) AS predicate, pg_get_indexdef(x.indexrelid) AS definition
    FROM pg_index x JOIN pg_class i ON i.oid = x.indexrelid
    WHERE x.indrelid = 'public.messages'::regclass AND x.indpred IS NOT NULL
  `;
  for (const [name, columns, value] of [
    ['messages_client_id_user_key', '(conversation_id, client_message_id)', "'user'"],
    ['messages_one_assistant_per_question_key', '(reply_to_message_id)', "'assistant'"],
    ['messages_one_generating_per_conversation_key', '(conversation_id)', "'generating'"],
  ]) {
    const index = indexes.find(row => row.name === name);
    check(index?.unique && index.definition.includes(columns) && index.predicate.includes(value), 'RAG partial unique index differs: ' + name);
  }
  console.log('RAG catalog verified: 3 tables, 5 foreign keys including chunk SET NULL, 5 CHECKs, 3 partial unique indexes.');
}

async function verifyTargets(env: NodeJS.Dict<string>, expectedLast: string) {
  const migrations = await readdir(new URL('../prisma/migrations/', import.meta.url), { withFileTypes: true });
  const pending = migrations.filter(entry => entry.isDirectory() && entry.name > indexMigration).map(entry => entry.name);
  check(pending.length === 1 && pending[0] === migration, 'Expected exactly one local migration after Task 9.');
  const databaseUrl = await readDevelopmentUrl();
  check(env.DIRECT_URL, 'Development DIRECT_URL is required.');
  const directUrl = validateDevelopmentDirectUrl(env.DIRECT_URL.trim());
  const pool = { max: 1, connectionTimeoutMillis: 20_000, query_timeout: 15_000 };
  const direct = createPrismaClient({ databaseUrl: directUrl, pool });
  const db = createPrismaClient({ databaseUrl, pool });
  try {
    await assertMigrationHistory(direct, expectedLast);
    await verifyDevelopmentTarget(db);
    await assertMigrationHistory(db, expectedLast);
    const [pooledSchema, directSchema] = await Promise.all([identifyDatabase(db), identifyDatabase(direct)]);
    check(pooledSchema?.dimensions === 1024 && pooledSchema.vectorVersion &&
      pooledSchema.ragTables === (expectedLast === migration ? 3 : 0) &&
      JSON.stringify(pooledSchema) === JSON.stringify(directSchema), 'Pooled and direct database identity or schema differs.');
    console.log('Development pooled/direct identities match. pgvector ' + pooledSchema.vectorVersion + '.');
    if (expectedLast === migration) await assertRagSchema(db);
    return db;
  } catch (error) {
    await db.$disconnect();
    throw error;
  } finally {
    await direct.$disconnect();
    console.log('Development direct connection released.');
  }
}

async function main() {
  const args = process.argv.slice(2);
  const mode = args[0];
  check(args.length === 1 && ['--dry-run', '--model-preflight', '--preflight', '--post-migration', '--development', '--cleanup-fixture'].includes(mode),
    'Choose --dry-run, --model-preflight, --preflight, --post-migration, --development or --cleanup-fixture explicitly.');
  if (mode === '--dry-run') {
    const sql = await readFile(new URL('../prisma/migrations/' + migration + '/migration.sql', import.meta.url), 'utf8');
    check(sql.includes('message_citations') && parseRagAnswer('{"kind":"insufficient"}', []).content === insufficientEvidence,
      'Dry-run fixture or migration invalid.');
    console.log('Offline dry-run passed. Development flow uses synthetic sources, at most 4 Embedding and 3 chat calls, and exact-ID cleanup.');
    return;
  }
  const env = await readEnv();
  if (mode === '--cleanup-fixture') {
    const { ids, business, rag } = JSON.parse(await readFile(fixtureRecord, 'utf8')) as {
      ids: FixtureIds; business: AuditSnapshot; rag: unknown;
    };
    const values = fixtureKeys.map(key => ids[key]);
    check(values.every(value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)) &&
      new Set(values).size === values.length, 'The local fixture manifest contains invalid or duplicate IDs.');
    check(Array.isArray(business) && business.length > 0 &&
      business.every(row => typeof row.name === 'string' && Number.isSafeInteger(row.count) && typeof row.digest === 'string'),
    'The local fixture manifest must contain the saved business snapshot array.');
    const db = await retryDevelopmentRead(() => verifyTargets(env, migration));
    try {
      const knownRag = rag ?? await retryDevelopmentRead(() => ragSnapshot(db, [ids.owner, ids.otherOwner]));
      await verifyCleanup(db, ids, business, knownRag);
    } finally { await db.$disconnect(); console.log('Development pooled connection released.'); }
    return;
  }
  if (mode === '--preflight' || mode === '--post-migration') {
    const preflight = mode === '--preflight';
    const db = await retryDevelopmentRead(() => verifyTargets(env, preflight ? indexMigration : migration));
    try {
      const snapshot = await retryDevelopmentRead(() => snapshotBusiness(db, true));
      const before = new URL('before.json', auditDirectory);
      await mkdir(auditDirectory, { recursive: true });
      if (preflight) {
        await writeFile(before, JSON.stringify(snapshot, null, 2), { flag: 'wx' });
        console.log('Sole pending migration: ' + migration + '. Pre-migration row counts and digests saved in dist/task10-neon-audit/before.json.');
      } else {
        const baseline = JSON.parse(await readFile(before, 'utf8')) as typeof snapshot;
        await writeFile(new URL('after.json', auditDirectory), JSON.stringify(snapshot, null, 2));
        assertBusinessSnapshot(baseline, snapshot);
      }
    } finally { await db.$disconnect(); console.log('Development pooled connection released.'); }
    return;
  }
  const chatConfig = readChatCompletionConfig(env);
  check(chatConfig?.endpoint === defaultChatBaseUrl + '/chat/completions' && chatConfig.model === defaultChatModel,
    'RAG acceptance requires the approved SiliconFlow endpoint and model.');
  const chatMetrics: ChatCompletionMetrics[] = [];
  const embeddingMetrics: EmbeddingMetrics[] = [];
  const chat = new SiliconFlowChatProvider(chatConfig, item => chatMetrics.push(item), async (...request) => {
    const response = await fetch(...request);
    if (!response.ok) console.error('SiliconFlow Chat HTTP status:', response.status);
    return response;
  });
  try {
    if (mode === '--model-preflight') {
      const result = await chat.complete([{ role: 'user', content: 'Return only this JSON object: {"kind":"insufficient"}' }], signal());
      check(parseRagAnswer(result.content, []).content === insufficientEvidence, 'Unexpected chat preflight response.');
      console.log('SiliconFlow non-streaming preflight passed.');
      return;
    }
    const embeddingConfig = readEmbeddingConfig(env);
    check(embeddingConfig?.endpoint === embeddingBaseUrl + '/embeddings', 'RAG acceptance requires the approved Embedding endpoint.');
    const provider = new SiliconFlowEmbeddingProvider(embeddingConfig, item => embeddingMetrics.push(item));
    const embed = {
      modelId: provider.modelId,
      embedBatch(values: readonly string[], abort: AbortSignal) {
        check(!embeddingMetrics.length && values.length === 1 && values[0] === context, 'Unexpected fixture embedding batch.');
        return provider.embedBatch(values, abort);
      },
      embedQuery(value: string, abort: AbortSignal) {
        check(embeddingMetrics.length < 4 && allowedQueries.has(value), 'Unexpected fixture embedding query.');
        return provider.embedQuery(value, abort);
      },
    };
    const db = await retryDevelopmentRead(() => verifyTargets(env, migration));
    try { await runRagFixture(db, embed, chat, true); }
    finally { await db.$disconnect(); console.log('Development pooled connection released.'); }
  } finally {
    console.log(JSON.stringify({ chatCalls: chatMetrics.length, embeddingCalls: embeddingMetrics.length, chatMetrics, embeddingMetrics }));
  }
}

if (import.meta.main) {
  try { await main(); }
  catch (error) {
    console.error(error instanceof CheckError || error instanceof ChatCompletionError || error instanceof EmbeddingError
      ? error.message : 'RAG validation failed (' + summarizeAcceptanceError(error) + ').');
    process.exitCode = 1;
  }
}
