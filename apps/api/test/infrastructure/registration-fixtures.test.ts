import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { validateDevelopmentDirectUrl, validateDevelopmentUrl } from '../../scripts/development-db.js';
import { RegistrationFixtures } from '../../scripts/registration-fixtures.js';
import type { DatabaseClient } from '../../src/infrastructure/database/prisma.types.js';

const emails = ['reg@example.invalid', 'race@example.invalid'];

function databaseFixture({ deletionFails = false } = {}) {
  const users = new Map([['regular-id', emails[0]], ['race-id', emails[1]], ['unverified-id', emails[1].toUpperCase()]]);
  const sessions = new Set(['race-id', 'unverified-id']);
  const deletions: [string, { in: string[] }][] = [];
  const deleteRows = (kind: string, rows: Set<string> | Map<string, string>, ids: { in: string[] }) => {
    deletions.push([kind, ids]);
    if (deletionFails) {
      return { count: 0 };
    }
    return { count: ids.in.filter(id => rows.delete(id)).length };
  };
  let transactions = 0;
  const client = {
    session: {
      deleteMany: ({ where }: { where: { userId: { in: string[] } } }) => deleteRows('sessions', sessions, where.userId),
      count: ({ where }: { where: { userId: { in: string[] } } }) => where.userId.in.filter(id => sessions.has(id)).length,
    },
    user: {
      deleteMany: ({ where }: { where: { id: { in: string[] } } }) => deleteRows('users', users, where.id),
      count: ({ where }: { where: { id: { in?: string[]; notIn?: string[] }; email?: { in: string[] } } }) => {
        if (where.email) {
          return [...users].filter(([id, email]) => !where.id.notIn?.includes(id) && where.email?.in.includes(email.toLowerCase())).length;
        }
        return where.id.in?.filter(id => users.has(id)).length;
      },
    },
    $transaction: async (operations: unknown[]) => {
      if (++transactions === 1 && deletionFails) {
        throw new Error('test transaction failed');
      }
      return operations;
    },
  } as unknown as DatabaseClient;
  return { client, deletions, users, sessions };
}

describe('Registration fixture cleanup', () => {
  it('deduplicates confirmed IDs, deletes sessions before users, and preserves an unverified email match', async () => {
    const database = databaseFixture();
    const fixtures = new RegistrationFixtures(emails);
    await fixtures.recordCreate(emails[0], async () => ({ id: 'regular-id' }));
    await fixtures.recordCreate(emails[0], async () => ({ id: 'regular-id' }));
    await fixtures.recordCreate(emails[1], async () => ({ id: 'race-id' }));
    assert.deepEqual(await fixtures.clean(database.client, assert.fail), {
      trackedUsers: 2, deletedUsers: 2, deletedSessions: 1, remainingUsers: 0, remainingSessions: 0, suspectedUsers: 1,
    });
    assert.deepEqual(database.deletions, [
      ['sessions', { in: ['regular-id', 'race-id'] }], ['users', { in: ['regular-id', 'race-id'] }],
    ]);
    assert.deepEqual([...database.users.keys()], ['unverified-id']);
    assert.deepEqual([...database.sessions], ['unverified-id']);
  });

  it('does not delete email matches after a create fails without returning a committed ID', async () => {
    const database = databaseFixture();
    const fixtures = new RegistrationFixtures(emails);
    await assert.rejects(fixtures.recordCreate(emails[0], async () => { throw new Error('database response lost'); }));
    await assert.rejects(fixtures.recordCreate('other@example.invalid', async () => assert.fail('unexpected write')));
    const result = await fixtures.clean(database.client, assert.fail);
    assert.equal(result.trackedUsers, 0);
    assert.equal(result.suspectedUsers, 3);
    assert.deepEqual(database.deletions, []);
  });

  it('drains active HTTP handlers and records a successful write even when the HTTP response is lost', async () => {
    const database = databaseFixture();
    const fixtures = new RegistrationFixtures(emails);
    const create = Promise.withResolvers<{ id: string }>();
    const pending = fixtures.runRequest(async () => {
      await fixtures.recordCreate(emails[1], () => create.promise);
      throw new Error('HTTP response lost');
    });
    const response = assert.rejects(pending, /HTTP response lost/);
    const cleanup = fixtures.clean(database.client, assert.fail);
    assert.throws(() => fixtures.runRequest(async () => assert.fail('late handler entered')));
    await Promise.resolve();
    assert.deepEqual(database.deletions, []);
    create.resolve({ id: 'race-id' });
    await response;
    assert.equal((await cleanup).deletedUsers, 1);
    assert.equal(database.users.has('race-id'), false);
  });

  it('reports a failed deletion and still verifies owned-user and session residuals', async () => {
    const database = databaseFixture({ deletionFails: true });
    const fixtures = new RegistrationFixtures(emails);
    await fixtures.recordCreate(emails[1], async () => ({ id: 'race-id' }));
    let failures = 0;
    const result = await fixtures.clean(database.client, () => { failures += 1; });
    assert.equal(failures, 1);
    assert.equal(result.remainingUsers, 1);
    assert.equal(result.remainingSessions, 1);
    assert.equal(result.suspectedUsers, 2);
  });
});

describe('Registration development target validation', () => {
  const endpoint = 'ep-noisy-dream-bi6irmmq';
  const suffix = '.c-5.ap-southeast-1.aws.neon.tech';
  const pooled = `postgresql://fixture:fixture@${endpoint}-pooler${suffix}/neondb?sslmode=require`;
  const direct = `postgresql://fixture:fixture@${endpoint}${suffix}/neondb?sslmode=require`;

  it('permits only the approved pooled and direct endpoints and database', () => {
    assert.doesNotThrow(() => validateDevelopmentUrl(pooled));
    assert.doesNotThrow(() => validateDevelopmentDirectUrl(direct));
    assert.throws(() => validateDevelopmentUrl(direct));
    assert.throws(() => validateDevelopmentDirectUrl(pooled));
    assert.throws(() => validateDevelopmentUrl(pooled.replace(endpoint, 'ep-other')));
    assert.throws(() => validateDevelopmentUrl(pooled.replace('/neondb', '/otherdb')));
    assert.throws(() => validateDevelopmentUrl(`${pooled}&host=other.example.invalid`));
    assert.throws(() => validateDevelopmentUrl(`${pooled}&options=endpoint%3Dep-other`));
  });
});
