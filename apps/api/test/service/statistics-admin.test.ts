import assert from 'node:assert/strict';
import { createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { vector } from '@electric-sql/pglite/vector';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { after, before, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { AiLogQueue, writeAiLog } from '../../src/infrastructure/ai-log-queue.js';
import { createPrismaClient } from '../../src/infrastructure/database/prisma.factory.js';
import { AdminService, adminUsersQuery, auditLogsQuery, failedTasksQuery } from '../../src/service/admin.service.js';
import { SessionService } from '../../src/service/session.service.js';
import { activityQuery, overviewQuery, readActivityRange, StatisticsService, systemStatsQuery } from '../../src/service/statistics.service.js';
import { readAdminPage } from '../../src/utils/admin-pagination.js';
import { createCsrfToken, createSessionToken, sessionTokenHash } from '../../src/utils/session-token.js';
import { getApp } from '../setup.js';

const window = { from: '2026-01-07', to: '2026-01-08' };

describe('activity range', () => {
  it('requires both dates and caps a Shanghai calendar range at 90 days', () => {
    const now = new Date('2026-04-01T16:00:00Z');
    assert.deepEqual(readActivityRange({}, now), { from: '2026-03-04', to: '2026-04-02' });
    assert.deepEqual(readActivityRange({ from: '2026-01-01', to: '2026-03-31' }, now),
      { from: '2026-01-01', to: '2026-03-31' });
    for (const query of [
      { from: '2026-01-01' }, { to: '2026-01-01' }, { from: '2026-01-01', to: '2026-04-01' },
      { from: '2026-02-29', to: '2026-03-01' }, { from: '2026-04-02', to: '2026-04-03' },
      { from: '2026-02-03', to: '2026-02-02' }, { ownerId: randomUUID() },
    ]) assert.throws(() => readActivityRange(query, now), { code: 'VALIDATION_ERROR' });
  });
});

describe('Statistics and administration on offline PostgreSQL', function () {
  this.timeout(35_000);
  let postgres: PGlite;
  let socket: PGLiteSocketServer;
  let db: ReturnType<typeof createPrismaClient>;
  let stats: StatisticsService;
  let admin: AdminService;
  let sessions: SessionService;

  before(async () => {
    postgres = await PGlite.create({ extensions: { vector } });
    const migrations = new URL('../../prisma/migrations/', import.meta.url);
    for (const directory of (await readdir(migrations, { withFileTypes: true })).filter(value => value.isDirectory()).map(value => value.name).sort()) {
      await postgres.exec(await readFile(new URL(directory + '/migration.sql', migrations), 'utf8'));
    }
    socket = new PGLiteSocketServer({ db: postgres, host: '127.0.0.1', port: 0 });
    await socket.start();
    db = createPrismaClient({ databaseUrl: 'postgresql://postgres@' + socket.getServerConn() + '/postgres', pool: { max: 1 } });
    sessions = new SessionService();
    stats = new StatisticsService();
    admin = new AdminService();
    sessions.prismaProvider = stats.prisma = admin.prisma = { client: db } as StatisticsService['prisma'];
    admin.sessions = sessions;
  });

  after(async () => {
    try { await db?.$disconnect(); }
    finally {
      try { await socket?.stop(); }
      finally { await postgres?.close(); }
    }
  });

  async function user(role: 'user' | 'admin' = 'user', prefix = 'account') {
    const id = randomUUID();
    return db.user.create({ data: { id, email: prefix + '-' + id + '@example.invalid', passwordHash: 'fixture-only',
      role, status: 'active', createdAt: new Date(), updatedAt: new Date() } });
  }

  async function issue(userId: string, expiresAt = new Date(Date.now() + 60_000)) {
    const id = randomUUID();
    const token = createSessionToken();
    await db.session.create({ data: { id, userId, tokenHash: sessionTokenHash(token)!, createdAt: new Date(), expiresAt } });
    return { id, token };
  }

  async function actor(role: 'user' | 'admin' = 'admin') {
    const account = await user(role);
    const session = await issue(account.id);
    return { account, session, auth: (await sessions.authenticate(session.token))! };
  }

  async function document(ownerId: string, knowledgeBaseId: string, createdAt: string, deletedAt: Date | null = null) {
    const row = await db.document.create({ data: { ownerId, knowledgeBaseId, deletedAt,
      status: 'ready', sourceType: 'markdown_editor', fileName: 'fixture', mimeType: 'text/markdown', sizeBytes: 0, contentVersion: 1 } });
    // Normalize the fixture instant explicitly, independent of the test server's session time zone.
    await db.$executeRaw`UPDATE documents SET created_at = ${createdAt}::timestamptz WHERE id = ${row.id}::uuid`;
    return row;
  }

  async function question(conversationId: string, at: string) {
    const createdAt = new Date(at);
    const row = await db.message.create({ data: { conversationId, createdAt, finishedAt: createdAt, role: 'user',
      status: 'completed', content: 'Fixture question', clientMessageId: randomUUID() } });
    await db.$executeRaw`UPDATE messages SET created_at = ${at}::timestamptz,
      finished_at = ${at}::timestamptz WHERE id = ${row.id}::uuid`;
    return db.message.findUniqueOrThrow({ where: { id: row.id } });
  }

  it('counts visible inventory and historical Shanghai activity without crossing owners', async () => {
    const owner = await user();
    const other = await user();
    const archivedAt = new Date();
    const base = await db.knowledgeBase.create({ data: { ownerId: owner.id, name: 'Archive', archivedAt } });
    const otherBase = await db.knowledgeBase.create({ data: { ownerId: other.id, name: 'Other' } });
    const thread = await db.conversation.create({ data: { ownerId: owner.id, knowledgeBaseId: base.id, deletedAt: archivedAt } });
    const otherThread = await db.conversation.create({ data: { ownerId: other.id, knowledgeBaseId: otherBase.id } });
    const first = '2026-01-06T16:00:00.000Z';
    const before = '2026-01-06T15:59:59.999Z';
    const excluded = '2026-01-08T16:00:00.000Z';
    await document(owner.id, base.id, before);
    await document(owner.id, base.id, first, archivedAt);
    await document(owner.id, base.id, excluded);
    await document(other.id, otherBase.id, first);
    const asked = await question(thread.id, first);
    await question(thread.id, before);
    await question(thread.id, excluded);
    await question(otherThread.id, first);
    await db.message.create({ data: { conversationId: thread.id, role: 'assistant', status: 'cancelled',
      replyToRole: 'user', replyToMessageId: asked.id, createdAt: asked.createdAt, finishedAt: asked.createdAt,
      errorCode: 'RAG_GENERATION_CANCELLED', generationDeadlineAt: new Date(+asked.createdAt + 90_000) } });

    assert.deepEqual(await stats.overview(owner.id), { knowledgeBaseCount: 1, documentCount: 2, questionCount: 3,
      documentStatusCounts: { pending_upload: 0, queued: 0, processing: 0, ready: 2, failed: 0 } });
    assert.deepEqual(await stats.activity(owner.id, window), { ...window, timezone: 'Asia/Shanghai', items: [
      { date: '2026-01-07', questionCount: 1, newDocumentCount: 1 },
      { date: '2026-01-08', questionCount: 0, newDocumentCount: 0 },
    ] });
    const empty = await user();
    assert.equal((await stats.overview(empty.id)).documentCount, 0);
    assert.ok((await stats.activity(empty.id, window)).items.every(row => !row.questionCount && !row.newDocumentCount));
  });

  it('revokes sessions, rejects self and last-admin disable, and audits status transitions once', async () => {
    const operator = await actor();
    const target = await user();
    const old = await issue(target.id);
    const expired = await issue(target.id, new Date(Date.now() - 10_000));
    await assert.rejects(admin.changeUserStatus(operator.auth, operator.account.id, 'disabled'), { code: 'LAST_ACTIVE_ADMIN' });
    const second = await actor();
    await assert.rejects(admin.changeUserStatus(operator.auth, operator.account.id, 'disabled'), { code: 'ADMIN_SELF_DISABLE' });
    assert.equal((await admin.changeUserStatus(operator.auth, second.account.id, 'disabled')).result, 'success');
    await assert.rejects(admin.changeUserStatus(second.auth, operator.account.id, 'disabled'), { code: 'UNAUTHENTICATED' });
    assert.equal((await admin.changeUserStatus(operator.auth, target.id, 'disabled')).result, 'success');
    assert.equal((await admin.changeUserStatus(operator.auth, target.id, 'disabled')).result, 'no_change');
    assert.equal(await sessions.authenticate(old.token), undefined);
    assert.ok((await db.session.findUniqueOrThrow({ where: { id: expired.id } })).revokedAt);
    const leftover = await issue(target.id);
    assert.equal((await admin.changeUserStatus(operator.auth, target.id, 'active')).result, 'success');
    assert.equal(await sessions.authenticate(old.token), undefined);
    assert.equal(await sessions.authenticate(leftover.token), undefined);
    assert.ok(await sessions.authenticate((await sessions.start(target.id, target.passwordHash)).token));
    const logs = await admin.auditLogs(readAdminPage({}), operator.account.id);
    assert.deepEqual(logs.items.filter(row => row.targetId === target.id).map(row => [row.action, row.result]),
      [['enable_user', 'success'], ['disable_user', 'success']]);
  });

  it('rolls back both account status and session revocation if audit insertion fails', async () => {
    const operator = await actor();
    const target = await user();
    const issued = await issue(target.id);
    await db.$executeRaw`CREATE FUNCTION reject_account_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture write failure'; END; $$`;
    await db.$executeRaw`CREATE TRIGGER reject_account_audit BEFORE INSERT ON audit_logs
      FOR EACH ROW EXECUTE FUNCTION reject_account_audit()`;
    try {
      await assert.rejects(admin.changeUserStatus(operator.auth, target.id, 'disabled'));
      assert.equal((await db.user.findUniqueOrThrow({ where: { id: target.id } })).status, 'active');
      assert.ok(await sessions.authenticate(issued.token));
      assert.equal(await db.auditLog.count({ where: { targetId: target.id } }), 0);
    } finally {
      await db.$executeRaw`DROP TRIGGER reject_account_audit ON audit_logs`;
      await db.$executeRaw`DROP FUNCTION reject_account_audit()`;
    }
  });

  it('paginates using microseconds and UUID, escapes search and returns only public task fields', async () => {
    const prefix = 'unique%_' + randomUUID();
    const first = await user('user', prefix);
    const second = await user('user', prefix);
    await user('user', prefix.replace('%_', 'xx'));
    await db.$executeRaw`UPDATE users SET created_at = '2026-01-01T00:00:00.000721Z' WHERE id = ${first.id}::uuid`;
    await db.$executeRaw`UPDATE users SET created_at = '2026-01-01T00:00:00.000720Z' WHERE id = ${second.id}::uuid`;
    const page = await admin.users(readAdminPage({ limit: '1' }), prefix);
    assert.equal(page.items[0].id, first.id);
    assert.deepEqual(Object.keys(page.items[0]).sort(), ['createdAt', 'email', 'id', 'role', 'status']);
    assert.ok(page.nextCursor && Buffer.from(page.nextCursor, 'base64url').toString().includes('.000721Z'));
    const next = await admin.users(readAdminPage({ limit: '1', cursor: page.nextCursor }), prefix);
    assert.equal(next.items[0].id, second.id);
    assert.equal(next.nextCursor, null);

    const base = await db.knowledgeBase.create({ data: { ownerId: first.id, name: 'Tasks' } });
    const file = await document(first.id, base.id, '2026-01-07T00:00:00Z');
    const task = await db.asyncTask.create({ data: { ownerId: first.id, resourceId: file.id, resourceVersion: 1,
      type: 'reindex_document', status: 'failed', errorCode: 'private fixture exception' } });
    const sibling = await db.asyncTask.create({ data: { ownerId: first.id, resourceId: file.id, resourceVersion: 1,
      type: 'embed_document', status: 'failed', errorCode: 'DOCUMENT_TASK_FAILED' } });
    await db.$executeRaw`UPDATE async_tasks SET updated_at = '2026-01-01T00:00:00.000999Z' WHERE id = ${task.id}::uuid`;
    await db.$executeRaw`UPDATE async_tasks SET updated_at = '2026-01-01T00:00:00.000998Z' WHERE id = ${sibling.id}::uuid`;
    const failed = await admin.failedTasks(readAdminPage({ limit: '1' }));
    assert.equal(failed.items[0].id, task.id);
    assert.equal(failed.items[0].errorCode, null);
    assert.equal((await admin.failedTasks(readAdminPage({ cursor: failed.nextCursor }))).items[0].id, sibling.id);
    assert.ok((await stats.system()).failedTaskCount >= 2);

    const events = [randomUUID(), randomUUID()].sort().reverse();
    for (const id of events) await db.auditLog.create({ data: { id, actorId: first.id, targetId: second.id, targetType: 'user',
      action: 'enable_user', result: 'success', createdAt: new Date('2026-01-07T00:00:00Z') } });
    const audit = await admin.auditLogs(readAdminPage({ limit: '1' }), first.id, 'enable_user');
    assert.equal(audit.items[0].id, events[0]);
    assert.equal((await admin.auditLogs(readAdminPage({ cursor: audit.nextCursor }), first.id, 'enable_user')).items[0].id, events[1]);
    assert.deepEqual((await admin.auditLogs(readAdminPage({}), first.id, 'disable_user')).items, []);
  });

  it('applies authentication, administrator privilege, Origin and CSRF on actual HTTP routes', async () => {
    const operator = await actor();
    const ordinary = await actor('user');
    const paths = ['/admin/stats', '/admin/users', '/admin/tasks', '/admin/audit-logs'];
    const token = (value: string) => 'ak_hub_session=' + value;
    const http = () => createHttpRequest(getApp());
    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
    mockClassProperty(SessionService, 'authenticate', sessions.authenticate.bind(sessions));
    mockClassProperty(StatisticsService, 'overview', stats.overview.bind(stats));
    mockClassProperty(StatisticsService, 'system', stats.system.bind(stats));
    mockClassProperty(AdminService, 'users', admin.users.bind(admin));
    mockClassProperty(AdminService, 'failedTasks', admin.failedTasks.bind(admin));
    mockClassProperty(AdminService, 'auditLogs', admin.auditLogs.bind(admin));
    mockClassProperty(AdminService, 'changeUserStatus', admin.changeUserStatus.bind(admin));
    try {
      await http().get('/api/v1/stats/overview').expect(401);
      await http().get('/api/v1/stats/overview').set('Cookie', token(ordinary.session.token)).expect(200);
      for (const path of paths) {
        await http().get('/api/v1' + path).expect(401);
        await http().get('/api/v1' + path).set('Cookie', token(ordinary.session.token)).expect(403);
        await http().get('/api/v1' + path).set('Cookie', token(operator.session.token)).expect(200);
      }
      await http().get('/api/v1/admin/users?cursor=bad').set('Cookie', token(operator.session.token)).expect(400);
      const patch = () => http().patch('/api/v1/admin/users/' + ordinary.account.id).set('Cookie', token(operator.session.token));
      await patch().set('Origin', 'https://invalid.example').send({ status: 'disabled' }).expect(403);
      await patch().set('Origin', appEnv.appOrigin).send({ status: 'disabled' }).expect(403);
      await patch().set('Origin', appEnv.appOrigin).set('X-CSRF-Token', createCsrfToken(operator.session.id))
        .send({ role: 'admin', status: 'disabled' }).expect(400);
      await patch().set('Origin', appEnv.appOrigin).set('X-CSRF-Token', createCsrfToken(operator.session.id))
        .send({ status: 'disabled' }).expect(200);
      await http().get('/api/v1/stats/overview').set('Cookie', token(ordinary.session.token)).expect(401);
    } finally { restoreMocks(); }
  });

  it('writes successful and failed model metadata outside the business transaction', async () => {
    const owner = await user();
    const requestId = randomUUID();
    const failedId = randomUUID();
    const log = new AiLogQueue(row => writeAiLog(db, row), () => undefined);
    const metrics = { provider: 'siliconflow', model: 'fixture', requestId, durationMs: 15,
      inputTokens: null, outputTokens: null, totalTokens: 27, error: null };
    log.observe('query_embedding', metrics, { userId: owner.id });
    log.observe('chat_completion', { ...metrics, requestId: failedId, error: 'timeout', totalTokens: null }, { userId: owner.id });
    await log.close();
    const success = await db.aiLog.findUniqueOrThrow({ where: { requestId } });
    const failure = await db.aiLog.findUniqueOrThrow({ where: { requestId: failedId } });
    assert.equal(success.status, 'success');
    assert.equal(success.userId, owner.id);
    assert.equal(success.inputTokens, null);
    assert.equal(success.totalTokens, 27);
    assert.equal(failure.status, 'failed');
    assert.equal(failure.errorCode, 'timeout');
  });

  it('executes EXPLAIN ANALYZE on the actual activity and keyset queries', async () => {
    const owner = await user();
    const base = await db.knowledgeBase.create({ data: { ownerId: owner.id, name: 'Plan samples' } });
    const thread = await db.conversation.create({ data: { ownerId: owner.id, knowledgeBaseId: base.id } });
    await db.$executeRaw`
      INSERT INTO documents (id, owner_id, knowledge_base_id, source_type, file_name, mime_type, size_bytes,
        content_version, status, created_at, updated_at)
      SELECT md5(${base.id} || i::text)::uuid, ${owner.id}::uuid, ${base.id}::uuid, 'markdown_editor',
        'fixture', 'text/markdown', 0, 1, 'ready', '2026-01-07T00:00:00Z'::timestamptz + i * interval '1 second', now()
      FROM generate_series(1, 1000) i
    `;
    await db.$executeRaw`
      INSERT INTO messages (id, conversation_id, role, status, content, client_message_id, created_at, finished_at)
      SELECT md5(${thread.id} || i::text)::uuid, ${thread.id}::uuid, 'user', 'completed', 'fixture',
        md5('client' || ${thread.id} || i::text)::uuid, '2026-01-07T00:00:00Z', '2026-01-07T00:00:00Z'
      FROM generate_series(1, 1000) i
    `;
    await db.$executeRaw`
      INSERT INTO users (id, email, password_hash, role, status, created_at, updated_at)
      SELECT md5(${owner.id} || 'user' || i::text)::uuid, 'plan-user-' || i::text || '@example.invalid',
        'fixture-only', 'user', 'active', '2026-01-07T00:00:00Z'::timestamptz + i * interval '1 second', now()
      FROM generate_series(1, 1500) i
    `;
    await db.$executeRaw`
      INSERT INTO async_tasks (id, owner_id, resource_id, resource_version, type, status, created_at, updated_at)
      SELECT md5(d.id::text || 'task')::uuid, d.owner_id, d.id, 1, 'reindex_document', 'failed', d.created_at, d.created_at
      FROM documents d WHERE d.knowledge_base_id = ${base.id}::uuid
    `;
    await db.$executeRaw`
      INSERT INTO audit_logs (id, actor_id, target_id, target_type, action, result, created_at)
      SELECT md5(${owner.id} || 'audit' || i::text)::uuid, ${owner.id}::uuid, ${owner.id}::uuid,
        'user', 'enable_user', 'success', '2026-01-07T00:00:00Z'::timestamptz + i * interval '1 second'
      FROM generate_series(1, 1000) i
    `;
    await db.$executeRaw`ANALYZE `;
    const cursor = { limit: 20, cursor: { id: owner.id, time: '2026-12-08T00:00:00.123456Z' } };
    const queries = { overview: overviewQuery(owner.id), activity: activityQuery(owner.id, window), system: systemStatsQuery, users: adminUsersQuery(cursor),
      tasks: failedTasksQuery(cursor), audit: auditLogsQuery(cursor, owner.id, 'enable_user') };
    type PlanNode = { 'Node Type': string; 'Index Name'?: string; Plans?: PlanNode[] };
    function scanIndexes(node: PlanNode): string[] {
      return [...(node['Index Name'] ? [node['Index Name']] : []), ...(node.Plans ?? []).flatMap(scanIndexes)];
    }
    const explanation: string[] = [];
    for (const [name, query] of Object.entries(queries)) {
      const [row] = await db.$queryRaw<{ 'QUERY PLAN': { Plan: PlanNode; 'Execution Time': number }[] }[]>(
        Prisma.sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query}`);
      const [plan] = row['QUERY PLAN'];
      assert.ok(plan.Plan['Node Type'] && Number.isFinite(plan['Execution Time']));
      const indexes = [...new Set(scanIndexes(plan.Plan))];
      explanation.push(name + ' ' + plan['Execution Time'] + 'ms' + (indexes.length ? ' [' + indexes.join(', ') + ']' : ''));
    }
    console.log('Task 12 PGlite EXPLAIN ANALYZE: ' + explanation.join(', '));
  });
});
