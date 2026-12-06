import assert from 'node:assert/strict';
import { createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import type { KnowledgeBase } from '../../src/generated/prisma/client.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { createCsrfToken, createSessionToken, sessionTokenHash } from '../../src/utils/session-token.js';
import { getApp } from '../setup.js';

const path = '/api/v1/knowledge-bases';
const http = () => createHttpRequest(getApp());
const now = new Date('2026-12-05T08:00:00.000Z');
const idAt = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const missingId = idAt(999);

function sessionFor(email: string) {
  const token = createSessionToken();
  return {
    token,
    row: {
      id: randomUUID(), expiresAt: new Date(Date.now() + 60_000), revokedAt: null,
      user: { id: randomUUID(), email, role: 'user', status: 'active', createdAt: now },
    },
  };
}

type SessionFixture = ReturnType<typeof sessionFor>;
type OwnedId = { id: string; ownerId: string };
type ListWhere = {
  ownerId: string;
  archivedAt: null | { not: null };
  name?: { contains: string; mode: 'insensitive' };
  OR?: [{ updatedAt: { lt: Date } }, { updatedAt: Date; id: { lt: string } }];
};

const cookie = (session: SessionFixture) => `ak_hub_session=${session.token}`;
const csrf = (session: SessionFixture) => createCsrfToken(session.row.id);
const list = (session: SessionFixture, query = '') => http().get(path + query).set('Cookie', cookie(session));
const read = (session: SessionFixture, id: string) => http().get(`${path}/${id}`).set('Cookie', cookie(session));
const create = (session: SessionFixture, input: object) =>
  http().post(path).set('Cookie', cookie(session)).set('Origin', appEnv.appOrigin).set('X-CSRF-Token', csrf(session)).send(input);
const update = (session: SessionFixture, id: string, input: object) =>
  http().patch(`${path}/${id}`).set('Cookie', cookie(session)).set('Origin', appEnv.appOrigin)
    .set('X-CSRF-Token', csrf(session)).send(input);

describe('Knowledge base HTTP API (offline Prisma double)', () => {
  let alice: SessionFixture;
  let bob: SessionFixture;
  let rows: Map<string, KnowledgeBase>;
  let writeCount: number;

  beforeEach(() => {
    alice = sessionFor('alice@example.invalid');
    bob = sessionFor('bob@example.invalid');
    rows = new Map();
    writeCount = 0;
    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));

    const sessions = new Map([alice, bob].map(session => [sessionTokenHash(session.token), session.row]));
    const lookup = ({ id, ownerId }: OwnedId) => {
      assert.ok(ownerId);
      const row = rows.get(id);
      return row?.ownerId === ownerId ? row : null;
    };
    mockClassProperty(PrismaProvider, 'client', {
      session: { findUnique: async ({ where }: { where: { tokenHash: string } }) => sessions.get(where.tokenHash) },
      document: { count: async () => 0 },
      knowledgeBase: {
        create: async ({ data }: { data: Pick<KnowledgeBase, 'name' | 'description' | 'ownerId'> }) => {
          assert.ok(data.ownerId);
          const row = { ...data, id: idAt(rows.size + 1), archivedAt: null, createdAt: now, updatedAt: now };
          rows.set(row.id, row);
          return row;
        },
        findUnique: async ({ where }: { where: OwnedId }) => {
          const row = lookup(where);
          return row && { ...row, _count: { documents: 0 } };
        },
        findMany: async ({ where, orderBy, take }: { where: ListWhere; orderBy: unknown; take: number }) => {
          assert.ok(where.ownerId);
          assert.deepEqual(orderBy, [{ updatedAt: 'desc' }, { id: 'desc' }]);
          const { name, OR: after, archivedAt } = where;
          assert.ok(archivedAt === null || archivedAt.not === null);
          if (name) assert.equal(name.mode, 'insensitive');
          const pattern = name?.contains.replace(/\\([\\%_])/g, '$1').toLowerCase();
          return [...rows.values()]
            .filter(row => row.ownerId === where.ownerId)
            .filter(row => (row.archivedAt === null) === (archivedAt === null))
            .filter(row => !pattern || row.name.toLowerCase().includes(pattern))
            .filter(row => !after || row.updatedAt < after[0].updatedAt.lt ||
              (+row.updatedAt === +after[1].updatedAt && row.id < after[1].id.lt))
            .sort((a, b) => +b.updatedAt - +a.updatedAt || (a.id < b.id ? 1 : -1))
            .slice(0, take)
            .map(row => ({ ...row, _count: { documents: 0 } }));
        },
        updateManyAndReturn: async ({ where, data }: {
          where: OwnedId & { archivedAt: null };
          data: Partial<Pick<KnowledgeBase, 'name' | 'description' | 'archivedAt'>>;
        }) => {
          assert.equal(where.archivedAt, null);
          const row = lookup(where);
          if (!row || row.archivedAt !== null) return [];
          writeCount += 1;
          const result = { ...row, updatedAt: new Date(+now + writeCount) };
          if (data.archivedAt !== undefined) result.archivedAt = data.archivedAt;
          if (data.name !== undefined) result.name = data.name;
          if (data.description !== undefined) result.description = data.description;
          rows.set(result.id, result);
          return [result];
        },
      },
    });
  });

  afterEach(() => restoreMocks());

  it('creates, reads and edits an owned library, allowing duplicate names and nullable descriptions', async () => {
    const created = await create(alice, { name: '  学习笔记  ', description: '  第一版  ' }).expect(201);
    const entry = created.body.data;
    assert.deepEqual(entry, {
      id: idAt(1), name: '学习笔记', description: '第一版', archivedAt: null, documentCount: 0,
      createdAt: now.toISOString(), updatedAt: now.toISOString(),
    });
    assert.match(created.body.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(created.headers['cache-control'], 'no-store');
    const duplicate = await create(alice, { name: '学习笔记' }).expect(201);
    assert.notEqual(duplicate.body.data.id, entry.id);
    const detail = await read(alice, entry.id).expect(200);
    assert.deepEqual(detail.body.data, entry);
    const renamed = await update(alice, entry.id, { name: '  精选笔记 ' }).expect(200);
    assert.equal(renamed.body.data.name, '精选笔记');
    assert.equal(renamed.body.data.description, '第一版');
    const cleared = await update(alice, entry.id, { description: null }).expect(200);
    assert.equal(cleared.body.data.description, null);
    assert.equal(cleared.body.data.archivedAt, null);
  });

  it('uses case-insensitive literal search and stable pagination across identical timestamps', async () => {
    const candidates = ['Lab %_Alpha', 'Lab %_Beta', 'Lab another', 'Lab %_Gamma'];
    for (const name of candidates) await create(alice, { name }).expect(201);
    await create(bob, { name: 'Lab %_Private' }).expect(201);
    const search = encodeURIComponent('lab %_');
    const first = await list(alice, `?search=${search}&limit=2`).expect(200);
    assert.deepEqual(first.body.data.items.map((item: KnowledgeBase) => item.name), ['Lab %_Gamma', 'Lab %_Beta']);
    assert.equal(typeof first.body.data.nextCursor, 'string');
    await update(alice, first.body.data.items[1].id, { description: 'Moved above cursor' }).expect(200);
    const second = await list(alice, `?search=${search}&limit=2&cursor=${first.body.data.nextCursor}`).expect(200);
    assert.deepEqual(second.body.data.items.map((item: KnowledgeBase) => item.name), ['Lab %_Alpha']);
    assert.equal(second.body.data.nextCursor, null);
    const backslash = await create(alice, { name: 'Notes \\ Folder' }).expect(201);
    const literal = await list(alice, '?search=%5C').expect(200);
    assert.deepEqual(literal.body.data.items.map((item: KnowledgeBase) => item.id), [backslash.body.data.id]);
  });

  it('archives idempotently and keeps archived knowledge bases readable and out of the default list', async () => {
    const id = (await create(alice, { name: '可归档' }).expect(201)).body.data.id;
    const archive = (await update(alice, id, { archive: true }).expect(200)).body.data;
    assert.match(archive.archivedAt, /Z$/);
    assert.deepEqual((await update(alice, id, { archive: true }).expect(200)).body.data, archive);
    assert.equal(writeCount, 1);
    assert.deepEqual((await list(alice).expect(200)).body.data, { items: [], nextCursor: null });
    assert.deepEqual((await list(alice, '?status=archived').expect(200)).body.data.items, [archive]);
    assert.deepEqual((await read(alice, id).expect(200)).body.data, archive);
    assert.equal((await update(alice, id, { name: '不可编辑' }).expect(409)).body.error.code, 'KNOWLEDGE_BASE_ARCHIVED');
  });

  it('requires an active session on all routes', async () => {
    const requests = [
      http().get(path), http().get(`${path}/${missingId}`),
      http().post(path).send({ name: 'blocked' }), http().patch(`${path}/${missingId}`).send({ archive: true }),
    ];
    for (const request of requests) {
      assert.equal((await request.expect(401)).body.error.code, 'UNAUTHENTICATED');
    }
    alice.row.expiresAt = new Date(0);
    await list(alice).expect(401);
  });

  it('rejects missing, invalid and cross-session CSRF tokens and rejects a foreign Origin', async () => {
    const id = (await create(alice, { name: '原内容' }).expect(201)).body.data.id;
    const noToken = http().post(path).set('Cookie', cookie(alice)).set('Origin', appEnv.appOrigin).send({ name: 'blocked' });
    assert.equal((await noToken.expect(403)).body.error.code, 'INVALID_CSRF_TOKEN');
    assert.equal((await update(alice, id, { archive: true }).set('X-CSRF-Token', 'invalid').expect(403)).body.error.code,
      'INVALID_CSRF_TOKEN');
    assert.equal((await update(alice, id, { archive: true }).set('X-CSRF-Token', csrf(bob)).expect(403)).body.error.code,
      'INVALID_CSRF_TOKEN');
    assert.equal((await create(alice, { name: 'blocked' }).set('Origin', 'https://foreign.example.invalid').expect(403)).body.error.code,
      'INVALID_ORIGIN');
    assert.equal(writeCount, 0);
    assert.equal(rows.size, 1);
  });

  it('isolates two owners across list, detail, edit and archive', async () => {
    const first = (await create(alice, { name: 'Alice private' }).expect(201)).body.data;
    const second = (await create(bob, { name: 'Bob private' }).expect(201)).body.data;
    assert.deepEqual((await list(alice).expect(200)).body.data.items, [first]);
    assert.deepEqual((await list(bob).expect(200)).body.data.items, [second]);
    const attempts = [
      read(bob, first.id), update(bob, first.id, { name: 'blocked' }), update(bob, first.id, { archive: true }),
    ];
    for (const request of attempts) {
      assert.equal((await request.expect(404)).body.error.code, 'KNOWLEDGE_BASE_NOT_FOUND');
    }
    await create(bob, { name: 'blocked', ownerId: alice.row.user.id }).expect(400);
    assert.deepEqual((await read(alice, first.id).expect(200)).body.data, first);
    assert.equal(writeCount, 0);
  });

  it('returns validation errors for invalid inputs and 404 for valid unused IDs', async () => {
    for (const [input, field] of [
      [{ name: '   ' }, 'name'], [{ name: '📚'.repeat(101) }, 'name'],
      [{ name: '有效', description: '另'.repeat(501) }, 'description'], [{ name: 'a\0b' }, 'name'],
    ] as const) {
      const response = await create(alice, input).expect(400);
      assert.equal(response.body.error.code, 'VALIDATION_ERROR');
      assert.equal(response.body.error.details[0].field, field);
    }
    const id = (await create(alice, { name: '📚'.repeat(100) }).expect(201)).body.data.id;
    const wrongMedia = http().post(path).set('Cookie', cookie(alice)).set('Origin', appEnv.appOrigin)
      .set('X-CSRF-Token', csrf(alice)).type('text').send('name=ignored');
    assert.equal((await wrongMedia.expect(415)).body.error.code, 'UNSUPPORTED_MEDIA_TYPE');
    for (const input of [{}, { archive: false }, { archive: true, name: 'blocked' }, { ownerId: bob.row.user.id }]) {
      await update(alice, id, input).expect(400);
    }
    for (const query of ['?limit=0', '?limit=101', '?limit=2&limit=3', '?cursor=not-a-cursor', '?status=all']) {
      await list(alice, query).expect(400);
    }
    await read(alice, 'missing').expect(400);
    await read(alice, missingId).expect(404);
    await update(alice, missingId, { archive: true }).expect(404);
  });
});
