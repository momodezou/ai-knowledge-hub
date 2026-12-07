import assert from 'node:assert/strict';
import { createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import type { Document, KnowledgeBase } from '../../src/generated/prisma/client.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { readEmbeddingConfig } from '../../src/infrastructure/embedding/config.js';
import { SemanticSearchService, type SemanticSearchInput } from '../../src/service/semantic-search.service.js';
import { createCsrfToken, createSessionToken, sessionTokenHash } from '../../src/utils/session-token.js';
import { sendChunkedRequest } from '../http-chunks.js';
import { getApp } from '../setup.js';

const date = new Date('2026-12-06T08:00:00.123Z');
const fixtureId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const http = () => createHttpRequest(getApp());
const libraryPath = (id: string) => `/api/v1/knowledge-bases/${id}`;
const documentPath = (id: string) => `/api/v1/documents/${id}`;

function account(email: string) {
  return {
    token: createSessionToken(),
    session: {
      id: randomUUID(), expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
      user: { id: randomUUID(), email, role: 'user', status: 'active', createdAt: date },
    },
  };
}

type Account = ReturnType<typeof account>;
type Scope = { id?: string; knowledgeBaseId?: string; ownerId: string; deletedAt?: null; contentVersion?: number };
type Listing = Scope & {
  fileName?: { contains: string; mode: 'insensitive' };
  OR?: [{ updatedAt: { lt: Date } }, { updatedAt: Date; id: { lt: string } }];
};
type Version = { documentId: string; contentVersion: number; content: string };
type Task = { id: string; ownerId: string; resourceId: string; resourceVersion: number; type: string; status: string };
type Event = { taskId: string; documentId: string; contentVersion: number; eventType: string; state: string };
type CountSelection = { _count: { select: { documents: { where: Scope } } } };

function database(alice: Account, bob: Account) {
  const bases = new Map([alice, bob].map((owner, index) => {
    const base: KnowledgeBase = {
      id: fixtureId(index + 1), ownerId: owner.session.user.id, name: `知识库 ${index + 1}`, description: null,
      archivedAt: null, createdAt: date, updatedAt: date,
    };
    return [base.id, base];
  }));
  const sessions = new Map([alice, bob].map(owner => [sessionTokenHash(owner.token), owner.session]));
  let data = { documents: [] as Document[], versions: [] as Version[], tasks: [] as Task[], events: [] as Event[] };
  let failure: 'version' | 'task' | 'outbox' | undefined;
  let chunkSchema = true;
  let previous = Promise.resolve();
  let nextId = 10;

  function findBase(id: string, ownerId: string) {
    const base = bases.get(id);
    return base?.ownerId === ownerId ? base : null;
  }

  function matches(row: Document, where: Scope) {
    assert.ok(where.ownerId);
    assert.equal(where.deletedAt, null);
    return row.ownerId === where.ownerId && row.deletedAt === null && (where.id === undefined || row.id === where.id) &&
      (where.knowledgeBaseId === undefined || row.knowledgeBaseId === where.knowledgeBaseId) &&
      (where.contentVersion === undefined || row.contentVersion === where.contentVersion);
  }

  function delegates(store: typeof data, inTransaction = false) {
    let locked: string | undefined;
    const findDocument = (where: Scope) => store.documents.find(row => matches(row, where));
    function assertLocked(ownerId: string, baseId: string) {
      assert.equal(locked, `${ownerId}:${baseId}`);
    }
    function withDocumentCount(base: KnowledgeBase, include: CountSelection) {
      const criteria = include._count.select.documents.where;
      assert.equal(criteria.ownerId, base.ownerId);
      return { ...base, _count: { documents: store.documents.filter(row => matches(row, { ...criteria, knowledgeBaseId: base.id })).length } };
    }

    return {
      async $queryRaw(sql: TemplateStringsArray, id = '', ownerId = '', baseId = '') {
        const statement = sql.join('?');
        if (statement.includes('FOR SHARE')) {
          assert.ok(inTransaction);
          assert.match(statement, /WHERE id = \?::uuid AND owner_id = \?::uuid/);
          const base = findBase(id, ownerId);
          if (!base) return [];
          locked = `${ownerId}:${id}`;
          return [{ archivedAt: base.archivedAt }];
        }
        if (statement.includes('FOR NO KEY UPDATE')) {
          assertLocked(ownerId, baseId);
          const row = findDocument({ id, ownerId, knowledgeBaseId: baseId, deletedAt: null });
          return row ? [{ status: row.status, contentVersion: row.contentVersion }] : [];
        }
        if (statement.includes('pg_catalog.pg_attribute')) return chunkSchema ? [{ type: 'vector(1024)' }] : [];
        if (statement.includes('FROM public.document_chunks')) return [];
        assert.match(statement, /v\.document_id = d\.id AND v\.content_version = d\.content_version/);
        assert.match(statement, /d\.owner_id = \?::uuid AND d\.deleted_at IS NULL/);
        const row = findDocument({ id, ownerId, deletedAt: null });
        if (!row) return [];
        const version = store.versions.find(v => v.documentId === id && v.contentVersion === row.contentVersion);
        const task = store.tasks.find(candidate => candidate.resourceId === id && candidate.resourceVersion === row.contentVersion);
        return [{ ...row, content: version?.content ?? null, taskId: task?.id ?? null }];
      },
      knowledgeBase: {
        async findMany({ where, include }: {
          where: { ownerId: string; archivedAt: null }; include: CountSelection;
        }) {
          assert.equal(where.archivedAt, null);
          return [...bases.values()].filter(base => base.ownerId === where.ownerId && !base.archivedAt)
            .map(base => withDocumentCount(base, include));
        },
        async findUnique({ where, include }: {
          where: { id: string; ownerId: string };
          include?: CountSelection;
        }) {
          const base = findBase(where.id, where.ownerId);
          return base && include ? withDocumentCount(base, include) : base;
        },
      },
      document: {
        async findUnique({ where }: { where: Scope }) { return findDocument(where) ?? null; },
        async findMany({ where, take, orderBy }: { where: Listing; take: number; orderBy: unknown }) {
          assert.ok(where.knowledgeBaseId);
          assert.deepEqual(orderBy, [{ updatedAt: 'desc' }, { id: 'desc' }]);
          const { fileName, OR: after } = where;
          if (fileName) assert.equal(fileName.mode, 'insensitive');
          const search = fileName?.contains.replace(/\\([\\%_])/g, '$1').toLowerCase();
          return store.documents.filter(row => matches(row, where))
            .filter(row => !search || row.fileName.toLowerCase().includes(search))
            .filter(row => !after || row.updatedAt < after[0].updatedAt.lt ||
              (+row.updatedAt === +after[1].updatedAt && row.id < after[1].id.lt))
            .sort((a, b) => +b.updatedAt - +a.updatedAt || b.id.localeCompare(a.id)).slice(0, take);
        },
        async create({ data: input }: { data: Omit<Document, 'id' | 'objectKey' | 'errorCode' | 'deletedAt' | 'createdAt' | 'updatedAt'> }) {
          assertLocked(input.ownerId, input.knowledgeBaseId);
          const row = { ...input, id: fixtureId(nextId++), objectKey: null, errorCode: null, deletedAt: null, createdAt: date, updatedAt: date };
          store.documents.push(row);
          return row;
        },
        async updateManyAndReturn({ where, data: changes }: {
          where: Scope; data: Pick<Document, 'sizeBytes' | 'status' | 'errorCode'> & { contentVersion: { increment: number } };
        }) {
          assert.ok(where.contentVersion);
          const row = findDocument(where);
          if (!row) return [];
          assertLocked(row.ownerId, row.knowledgeBaseId);
          Object.assign(row, changes, { contentVersion: row.contentVersion + changes.contentVersion.increment });
          return [row];
        },
        async updateMany({ where, data: { deletedAt } }: { where: Scope; data: { deletedAt: Date } }) {
          const row = findDocument(where);
          if (!row) return { count: 0 };
          assertLocked(row.ownerId, row.knowledgeBaseId);
          row.deletedAt = deletedAt;
          return { count: 1 };
        },
        async update({ where, data: changes }: { where: Scope; data: Partial<Document> }) {
          const row = findDocument({ ...where, deletedAt: null })!;
          assertLocked(row.ownerId, row.knowledgeBaseId);
          Object.assign(row, changes);
        },
      },
      documentMarkdownVersion: {
        async create({ data: version }: { data: Version }) {
          assert.ok(inTransaction);
          if (failure === 'version') throw new Error('mock version write failure');
          store.versions.push(version);
        },
        async findUnique({ where: { documentId_contentVersion: scope } }: {
          where: { documentId_contentVersion: Omit<Version, 'content'> };
        }) {
          return store.versions.find(version => version.documentId === scope.documentId && version.contentVersion === scope.contentVersion);
        },
      },
      asyncTask: {
        async create({ data: input }: { data: Omit<Task, 'id'> }) {
          assert.ok(inTransaction);
          if (failure === 'task') throw new Error('mock task write failure');
          const task = { ...input, id: randomUUID() };
          store.tasks.push(task);
          return task;
        },
        async findFirst({ where }: { where: Omit<Task, 'id' | 'type' | 'status'> & { type: { in: string[] }; status: { in: string[] } } }) {
          assert.ok(inTransaction);
          return store.tasks.find(task => task.ownerId === where.ownerId && task.resourceId === where.resourceId &&
            task.resourceVersion === where.resourceVersion && where.type.in.includes(task.type) && where.status.in.includes(task.status));
        },
      },
      outboxEvent: { async create({ data: input }: { data: Event }) {
        assert.ok(inTransaction);
        if (failure === 'outbox') throw new Error('mock outbox write failure');
        store.events.push(input);
      } },
    };
  }

  mockClassProperty(PrismaProvider, 'client', {
    session: { findUnique: async ({ where }: { where: { tokenHash: string } }) => sessions.get(where.tokenHash) },
    get knowledgeBase() { return delegates(data).knowledgeBase; },
    get document() { return delegates(data).document; },
    asyncTask: { async findUnique({ where }: { where: {
      id: string; ownerId: string; document: { is: { ownerId: string; deletedAt: null; knowledgeBase: { is: { ownerId: string } } } };
    } }) {
      assert.deepEqual(where.document.is, { ownerId: where.ownerId, deletedAt: null, knowledgeBase: { is: { ownerId: where.ownerId } } });
      const task = data.tasks.find(row => row.id === where.id && row.ownerId === where.ownerId);
      const document = data.documents.find(row => row.id === task?.resourceId && row.ownerId === where.ownerId && !row.deletedAt);
      return task && document ? {
        id: task.id, type: task.type, resourceId: task.resourceId, resourceVersion: task.resourceVersion, status: task.status,
        errorCode: 'internal fixture error', createdAt: date, updatedAt: date,
      } : null;
    } },
    $queryRaw: (sql: TemplateStringsArray, id: string, ownerId: string) => delegates(data).$queryRaw(sql, id, ownerId),
    async $transaction<T>(fn: (tx: ReturnType<typeof delegates>) => Promise<T>, options: { isolationLevel: string }) {
      assert.equal(options.isolationLevel, 'ReadCommitted');
      const run = previous.then(async () => {
        const candidate = structuredClone(data);
        const result = await fn(delegates(candidate, true));
        data = candidate;
        return result;
      });
      previous = run.then(() => undefined, () => undefined);
      return run;
    },
  });

  return {
    get data() { return data; },
    get base() { return bases.get(fixtureId(1))!; },
    failAt(step?: typeof failure) { failure = step; },
    useChunkSchema(value: boolean) { chunkSchema = value; },
  };
}

describe('Markdown document HTTP API (offline Prisma double)', () => {
  let alice: Account;
  let bob: Account;
  let db: ReturnType<typeof database>;
  const base = fixtureId(1);
  const cookie = (owner: Account) => `ak_hub_session=${owner.token}`;
  const get = (path: string, owner = alice) => http().get(path).set('Cookie', cookie(owner));
  const write = (method: 'patch' | 'post' | 'delete', path: string, owner = alice) => http()[method](path)
    .set('Cookie', cookie(owner)).set('Origin', appEnv.appOrigin).set('X-CSRF-Token', createCsrfToken(owner.session.id));
  const create = (title: string, content = '', owner = alice, baseId = base) =>
    write('post', `${libraryPath(baseId)}/documents/markdown`, owner).send({ title, content });
  const save = (id: string, version: number, content: string, owner = alice) =>
    write('patch', `${documentPath(id)}/content`, owner).send({ expectedContentVersion: version, content });

  beforeEach(() => {
    alice = account('alice@example.invalid');
    bob = account('bob@example.invalid');
    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
    db = database(alice, bob);
  });
  afterEach(() => restoreMocks());

  it('creates an empty Markdown, persists its version/task/event, and serves detail and current content', async () => {
    const response = await create('  Markdown 笔记  ').expect(201);
    const { taskId, ...document } = response.body.data;
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(document.fileName, 'Markdown 笔记');
    assert.equal(document.contentVersion, 1);
    assert.equal(document.indexedVersion, null);
    assert.equal(document.status, 'queued');
    assert.equal(document.sizeBytes, 0);
    assert.deepEqual(db.data.versions, [{ documentId: document.id, contentVersion: 1, content: '' }]);
    assert.deepEqual(db.data.tasks, [{ id: taskId, ownerId: alice.session.user.id, resourceId: document.id,
      resourceVersion: 1, status: 'queued', type: 'reindex_document' }]);
    assert.deepEqual(db.data.events, [{ taskId, documentId: document.id, contentVersion: 1, state: 'pending', eventType: 'reindex_document' }]);
    assert.deepEqual((await get(documentPath(document.id)).expect(200)).body.data, document);
    assert.deepEqual((await get(`${documentPath(document.id)}/content`).expect(200)).body.data, { ...document, content: '', taskId });
  });

  it('returns only an owned task and rejects deleted documents, other owners and anonymous requests', async () => {
    const { id, taskId } = (await create('任务状态').expect(201)).body.data;
    const endpoint = `/api/v1/tasks/${taskId}`;
    const result = await get(endpoint).expect(200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(result.body.data, {
      id: taskId, type: 'reindex_document', resourceId: id, resourceVersion: 1, status: 'queued',
      errorCode: null, createdAt: date.toISOString(), updatedAt: date.toISOString(), processingAvailable: false,
    });
    await http().get(endpoint).expect(401);
    await get(endpoint, bob).expect(404);
    await write('delete', documentPath(id)).expect(204);
    assert.equal((await get(endpoint).expect(404)).body.error.code, 'TASK_NOT_FOUND');
  });

  it('paginates literal names at equal timestamps and excludes another owner', async () => {
    for (const title of ['LAB %_A', 'Lab %_B', 'Lab unmatched']) await create(title).expect(201);
    await create('Lab %_Private', '', bob, fixtureId(2)).expect(201);
    const url = `${libraryPath(base)}/documents?limit=1&search=${encodeURIComponent('lab %_')}`;
    const first = (await get(url).expect(200)).body.data;
    assert.deepEqual(first.items.map((item: Document) => item.fileName), ['Lab %_B']);
    const next = (await get(`${url}&cursor=${first.nextCursor}`).expect(200)).body.data;
    assert.deepEqual(next.items.map((item: Document) => item.fileName), ['LAB %_A']);
    assert.equal(next.nextCursor, null);
  });

  it('publishes one new version for two saves with the same expected version', async () => {
    const id = (await create('并发编辑', '版本一').expect(201)).body.data.id;
    const responses = await Promise.all([save(id, 1, '# 第一份'), save(id, 1, '# 第二份')]);
    assert.deepEqual(responses.map(res => res.status).sort(), [200, 409]);
    assert.equal(responses.find(res => res.status === 409)?.body.error.code, 'DOCUMENT_VERSION_CONFLICT');
    const current = (await get(`${documentPath(id)}/content`).expect(200)).body.data;
    assert.equal(current.contentVersion, 2);
    assert.equal(current.status, 'queued');
    assert.equal(current.sizeBytes, Buffer.byteLength(current.content));
    assert.equal(db.data.versions[0].content, '版本一');
    assert.equal(current.content, db.data.versions[1].content);
    assert.equal(db.data.tasks.length, 2);
    assert.equal(db.data.events.length, 2);
    assert.equal(db.data.events[1].contentVersion, 2);
  });

  it('rolls back both creation and saves on version, task or outbox write failure', async () => {
    const id = (await create('可回滚', '原文').expect(201)).body.data.id;
    const original = structuredClone(db.data);
    for (const step of ['version', 'task', 'outbox'] as const) {
      db.failAt(step);
      await create('不会留下').expect(500);
      await save(id, 1, '不会保存').expect(500);
      assert.deepEqual(db.data, original);
      const content = (await get(`${documentPath(id)}/content`).expect(200)).body.data;
      assert.equal(content.content, '原文');
      assert.equal(content.contentVersion, 1);
    }
    db.failAt();
    await save(id, 1, '可重试').expect(200);
  });

  it('rejects cross-owner requests and makes archived knowledge bases read-only', async () => {
    const id = (await create('私有').expect(201)).body.data.id;
    await get(`${libraryPath(base)}/documents`, bob).expect(404);
    await create('无权限', '', bob).expect(404);
    await get(documentPath(id), bob).expect(404);
    await get(`${documentPath(id)}/content`, bob).expect(404);
    await save(id, 1, '无权限', bob).expect(404);
    await write('delete', documentPath(id), bob).expect(404);
    db.base.archivedAt = new Date();
    await get(`${libraryPath(base)}/documents`).expect(200);
    await get(documentPath(id)).expect(200);
    await get(`${documentPath(id)}/content`).expect(200);
    for (const req of [create('归档后不能创建'), save(id, 1, '不能保存'), write('delete', documentPath(id))]) {
      assert.equal((await req.expect(409)).body.error.code, 'KNOWLEDGE_BASE_ARCHIVED');
    }
    assert.equal(db.data.versions.length, 1);
  });

  it('soft-deletes without removing history or counting the document as active', async () => {
    const id = (await create('删除我').expect(201)).body.data.id;
    await create('另一个账号的文档', '', bob, fixtureId(2)).expect(201);
    const list = '/api/v1/knowledge-bases';
    assert.equal((await get(list).expect(200)).body.data.items[0].documentCount, 1);
    assert.equal((await get(libraryPath(base)).expect(200)).body.data.documentCount, 1);
    const removed = await write('delete', documentPath(id)).expect(204);
    assert.equal(removed.text, '');
    assert.ok(db.data.documents[0].deletedAt);
    assert.equal(db.data.versions.length, 2);
    assert.equal(db.data.events.length, 2);
    assert.equal((await get(list).expect(200)).body.data.items[0].documentCount, 0);
    assert.equal((await get(list, bob).expect(200)).body.data.items[0].documentCount, 1);
    assert.equal((await get(libraryPath(base)).expect(200)).body.data.documentCount, 0);
    assert.deepEqual((await get(`${libraryPath(base)}/documents`).expect(200)).body.data.items, []);
    await get(documentPath(id)).expect(404);
    await get(`${documentPath(id)}/content`).expect(404);
    await save(id, 1, '已删除').expect(404);
    await write('delete', documentPath(id)).expect(404);
  });

  it('enforces authentication, Origin, CSRF, and validation on the HTTP routes', async () => {
    const list = `${libraryPath(base)}/documents`;
    const writePath = `${list}/markdown`;
    await http().get(list).expect(401);
    await http().post(writePath).send({ title: '无身份', content: '' }).expect(401);
    await http().patch(`${documentPath(fixtureId(7))}/content`).send({}).expect(401);
    await http().delete(documentPath(fixtureId(7))).expect(401);
    await write('post', writePath).set('Origin', 'https://foreign.example.invalid').send({}).expect(403);
    await http().post(writePath).set('Cookie', cookie(alice)).set('Origin', appEnv.appOrigin).send({}).expect(403);
    await write('post', writePath).type('text').send('invalid').expect(415);
    await write('post', writePath).type('json').send('{"bad"').expect(400);
    await write('post', writePath).send({ title: '带额外字段', content: '', ownerId: bob.session.user.id }).expect(400);
    await create(' '.repeat(4)).expect(400);
    await create('笔'.repeat(201)).expect(400);
    await create('📚'.repeat(200)).expect(201);
    await create('含空字符', 'a\0b').expect(400);
    await save(fixtureId(10), 0, '').expect(400);
    await get(`${list}?limit=101`).expect(400);
    await get(`${list}?limit=2&limit=3`).expect(400);
    await get(`${list}?cursor=not-a-cursor`).expect(400);
    await get(documentPath('invalid')).expect(400);
  });

  it('enforces UTF-8 size and accepts valid JSON escape expansion above the global parser limit', async () => {
    const writePath = `${libraryPath(base)}/documents/markdown`;
    const boundary = 512 * 1024;
    const payload = '{"title":"boundary","content":"' + '\\u0001'.repeat(boundary) + '"}';
    const response = await write('post', writePath).type('json').send(payload).expect(201);
    assert.equal(response.body.data.sizeBytes, boundary);
    await save(response.body.data.id, 1, '📚'.repeat(boundary / 4)).expect(200);
    await create('过大', '📚'.repeat(boundary / 4) + 'x').expect(413);
    // The header alone exceeds the limit. Sending the whole body can race the early close on Windows.
    await write('post', writePath).type('json').set('Content-Length', String(boundary * 6 + 4097)).send(' ').expect(413);
    const chunk = Buffer.alloc(boundary, ' ');
    const chunked = await sendChunkedRequest(writePath, [...Array<Buffer>(6).fill(chunk), Buffer.alloc(4097, ' ')], {
      headers: { Cookie: cookie(alice), 'X-CSRF-Token': createCsrfToken(alice.session.id) },
    });
    assert.equal(chunked.status, 413);
    assert.equal(JSON.parse(chunked.text).error.code, 'PAYLOAD_TOO_LARGE');
  });

  it('validates and authorizes search requests and reports unavailable configuration without caching', async () => {
    const endpoint = `${libraryPath(base)}/search`;
    const query = { query: '计算属性如何缓存？' };
    const anonymous = await http().post(endpoint).send(query).expect(401);
    assert.equal(anonymous.headers['cache-control'], 'no-store');
    await write('post', endpoint).set('Origin', 'https://other.example.invalid').send(query).expect(403);
    await http().post(endpoint).set('Cookie', cookie(alice)).set('Origin', appEnv.appOrigin).send(query).expect(403);
    await write('post', endpoint, bob).send(query).expect(404);
    await write('post', endpoint).type('text').send('q').expect(415);
    await write('post', endpoint).type('json').send('{').expect(400);
    for (const body of [{ query: ' ' }, { query: '📚'.repeat(501) }, { ...query, topK: 0 }, { ...query, topK: 21 },
      { ...query, topK: 1.5 }, { ...query, ownerId: 'ignored' }]) {
      await write('post', endpoint).send(body).expect(400);
    }
    const disabled = await write('post', endpoint).send(query).expect(503);
    assert.equal(disabled.body.error.code, 'DOCUMENT_INDEX_UNAVAILABLE');
    assert.equal(disabled.headers['cache-control'], 'no-store');
    db.base.archivedAt = new Date();
    assert.equal((await write('post', endpoint).send(query).expect(409)).body.error.code, 'KNOWLEDGE_BASE_ARCHIVED');
    mockProperty(SemanticSearchService.prototype, 'search', async (ownerId: string, baseId: string,
      input: SemanticSearchInput, signal: AbortSignal) => {
      assert.equal(ownerId, alice.session.user.id);
      assert.equal(baseId, base);
      assert.deepEqual(input, { query: '📚'.repeat(500), topK: 5 });
      assert.equal(signal.aborted, false);
      return { items: [] };
    });
    const response = await write('post', endpoint).send({ query: ' ' + '📚'.repeat(500) + ' ' }).expect(200);
    assert.deepEqual(response.body.data, { items: [] });
    assert.equal(response.headers['cache-control'], 'no-store');
  });

  it('retries once under concurrent requests, keeps the current version and rolls back on staging failure', async () => {
    const { id } = (await create('需要重试', '内容').expect(201)).body.data;
    const route = `${documentPath(id)}/retry`;
    const retry = (owner = alice) => write('post', route, owner);
    await http().post(route).expect(401);
    await retry().set('Origin', 'https://other.example.invalid').expect(403);
    await http().post(route).set('Cookie', cookie(alice)).set('Origin', appEnv.appOrigin).expect(403);
    await retry(bob).expect(404);
    await retry().expect(503);
    mockProperty(appEnv, 'documentQueueEnabled', true);
    mockProperty(appEnv, 'databaseUrl', 'postgresql://offline.invalid');
    mockProperty(appEnv, 'redisUrl', 'rediss://offline.invalid');
    mockProperty(appEnv, 'embedding', readEmbeddingConfig({ EMBEDDING_API_KEY: 'offline-fixture-key' }));
    const active = await retry().expect(202);
    assert.equal(active.body.data.taskId, db.data.tasks[0].id);
    db.data.documents[0].status = 'ready';
    db.data.tasks[0].status = 'succeeded';
    await retry().expect(409);
    db.data.documents[0].status = 'failed';
    db.data.tasks[0].status = 'failed';
    db.useChunkSchema(false);
    await retry().expect(503);
    db.useChunkSchema(true);
    const original = structuredClone(db.data);
    db.failAt('outbox');
    await retry().expect(500);
    assert.deepEqual(db.data, original);
    db.failAt();
    const responses = await Promise.all([retry().expect(202), retry().expect(202)]);
    assert.equal(responses[0].body.data.taskId, responses[1].body.data.taskId);
    assert.notEqual(responses[0].body.data.taskId, db.data.tasks[0].id);
    assert.equal(db.data.documents[0].status, 'queued');
    assert.equal(db.data.documents[0].contentVersion, 1);
    assert.equal(db.data.versions.length, 1);
    assert.equal(db.data.tasks.length, 2);
    assert.equal(db.data.events.length, 2);
    db.base.archivedAt = new Date();
    await retry().expect(409);
    db.base.archivedAt = null;
    await write('delete', documentPath(id)).expect(204);
    await retry().expect(404);
  });
});
