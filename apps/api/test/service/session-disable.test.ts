import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mock } from 'node:test';
import { describe, it } from 'mocha';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { SessionService } from '../../src/service/session.service.js';
import { createSessionToken, sessionTokenHash } from '../../src/utils/session-token.js';

type Operation = 'login' | 'disable';
type FixtureSession = { id: string; userId: string; expiresAt: Date; revokedAt: Date | null; tokenHash: string };

function sessionFixture(hold?: Operation) {
  const service = new SessionService();
  service.prismaProvider = new PrismaProvider();
  const user = { id: randomUUID(), email: 'owner@example.invalid', role: 'user', status: 'active', createdAt: new Date() };
  const rows: FixtureSession[] = [];
  const order: Operation[] = [];
  const locked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let lockTail = Promise.resolve();
  let userWrites = 0;
  let failRevocation = false;

  const session = {
    async updateMany({ where, data }: {
      where: { userId: string; revokedAt: null }; data: { revokedAt: Date };
    }) {
      assert.deepEqual(where, { userId: user.id, revokedAt: null });
      for (const row of rows) {
        if (row.userId === where.userId && !row.revokedAt) {
          row.revokedAt = data.revokedAt;
          if (failRevocation) throw new Error('fixture revocation failed');
        }
      }
    },
    async findUnique({ where }: { where: { tokenHash: string } }) {
      const row = rows.find(candidate => candidate.tokenHash === where.tokenHash);
      return row && { ...row, user: { ...user } };
    },
    async create({ data }: { data: FixtureSession }) { rows.push(data); return { id: data.id }; },
  };

  Object.defineProperty(service.prismaProvider, 'client', { value: {
    session,
    async $transaction<T>(work: (tx: unknown) => Promise<T>) {
      const finished = Promise.withResolvers<void>();
      let rollback: (() => void) | undefined;
      try {
        return await work({
          session,
          async $queryRaw(sql: TemplateStringsArray, id: string, hash?: string) {
            assert.match(sql.join('?'), /WHERE id = \?::uuid/i);
            assert.match(sql.join('?'), /FOR UPDATE/i);
            const previous = lockTail;
            lockTail = finished.promise;
            await previous;
            const originalStatus = user.status;
            const originalRows = rows.map(row => ({ ...row }));
            rollback = () => {
              user.status = originalStatus;
              rows.splice(originalRows.length);
              originalRows.forEach((row, index) => Object.assign(rows[index], row));
            };
            const operation = hash === undefined ? 'disable' : 'login';
            order.push(operation);
            if (operation === hold) {
              locked.resolve();
              await resume.promise;
            }
            if (id !== user.id) return [];
            if (operation === 'login' && (user.status !== 'active' || hash !== 'verified-hash')) return [];
            return [{ ...user }];
          },
          user: { async update({ where, data }: { where: { id: string }; data: { status: string; updatedAt: Date } }) {
            assert.equal(where.id, user.id);
            assert.ok(data.updatedAt instanceof Date);
            user.status = data.status;
            userWrites += 1;
          } },
        });
      } catch (error) {
        rollback?.();
        throw error;
      } finally {
        finished.resolve();
      }
    },
  } });

  function addSession({ userId = user.id, expiresAt = new Date(Date.now() + 60_000) } = {}) {
    const token = createSessionToken();
    const row = { id: randomUUID(), tokenHash: sessionTokenHash(token)!, userId, expiresAt, revokedAt: null };
    rows.push(row);
    return { token, row };
  }

  return {
    service, user, rows, order, locked, resume, addSession, userWrites: () => userWrites,
    failRevocation: () => { failRevocation = true; },
  };
}

describe('Account disablement and concurrent login (offline transaction double)', () => {
  it('revokes all unrevoked sessions of the account and prevents reuse after re-enabling', async () => {
    const f = sessionFixture();
    const first = f.addSession();
    const second = f.addSession();
    const expired = f.addSession({ expiresAt: new Date(Date.now() - 1_000) });
    const unrelated = f.addSession({ userId: randomUUID() });
    assert.ok(await f.service.authenticate(first.token));

    assert.equal(await f.service.disableAccount(f.user.id), true);
    assert.equal(f.user.status, 'disabled');
    assert.equal(f.userWrites(), 1);
    assert.ok(f.rows.slice(0, 2).every(row => row.revokedAt instanceof Date));
    assert.ok(f.rows.find(row => row.id === expired.row.id)?.revokedAt instanceof Date);
    assert.equal(unrelated.row.revokedAt, null);
    assert.equal(await f.service.authenticate(first.token), undefined);
    f.user.status = 'active';
    assert.equal(await f.service.authenticate(first.token), undefined);
    assert.equal(await f.service.authenticate(second.token), undefined);
    const fresh = await f.service.start(f.user.id, 'verified-hash');
    assert.ok(await f.service.authenticate(fresh.token));
  });

  it('does not revive an expiration-boundary session on an API with a slower clock', async () => {
    const f = sessionFixture();
    const expiry = new Date(Date.now() - 60_000);
    const old = f.addSession({ expiresAt: expiry });
    const slowClock = mock.method(Date, 'now', () => expiry.getTime() - 1);
    try {
      assert.ok(await f.service.authenticate(old.token));
      assert.equal(await f.service.disableAccount(f.user.id), true);
      f.user.status = 'active';
      assert.equal(await f.service.authenticate(old.token), undefined);
    } finally {
      slowClock.mock.restore();
    }
  });

  it('rolls back the account status and session changes when revocation fails', async () => {
    const f = sessionFixture();
    const session = f.addSession();
    f.failRevocation();
    await assert.rejects(f.service.disableAccount(f.user.id), /fixture revocation failed/);
    assert.equal(f.user.status, 'active');
    assert.equal(f.rows[0].revokedAt, null);
    assert.ok(await f.service.authenticate(session.token));
  });

  it('handles repeat disablement without changing already revoked sessions and ignores a missing account', async () => {
    const f = sessionFixture();
    f.addSession();
    assert.equal(await f.service.disableAccount(f.user.id), true);
    const revokedAt = f.rows[0].revokedAt;
    const legacySession = f.addSession();
    assert.equal(await f.service.disableAccount(f.user.id), true);
    assert.equal(f.rows[0].revokedAt, revokedAt);
    assert.ok(f.rows[1].revokedAt instanceof Date);
    assert.equal(await f.service.authenticate(legacySession.token), undefined);
    assert.equal(f.userWrites(), 1);
    assert.equal(await f.service.disableAccount(randomUUID()), false);
    assert.equal(f.userWrites(), 1);
  });

  it('revokes the new session when login acquires the user lock before disablement', async () => {
    const f = sessionFixture('login');
    const signingIn = f.service.start(f.user.id, 'verified-hash');
    await f.locked.promise;
    const disabling = f.service.disableAccount(f.user.id);
    f.resume.resolve();
    const [session, disabled] = await Promise.all([signingIn, disabling]);
    assert.equal(disabled, true);
    assert.deepEqual(f.order, ['login', 'disable']);
    assert.equal(f.rows.length, 1);
    assert.ok(f.rows[0].revokedAt);
    f.user.status = 'active';
    assert.equal(await f.service.authenticate(session.token), undefined);
  });

  it('rejects a login queued behind disablement before it can create a session', async () => {
    const f = sessionFixture('disable');
    f.addSession();
    const disabling = f.service.disableAccount(f.user.id);
    await f.locked.promise;
    const signingIn = assert.rejects(f.service.start(f.user.id, 'verified-hash'), { code: 'INVALID_CREDENTIALS' });
    f.resume.resolve();
    await Promise.all([disabling, signingIn]);
    assert.deepEqual(f.order, ['disable', 'login']);
    assert.equal(f.rows.length, 1);
    assert.ok(f.rows[0].revokedAt);
  });
});
