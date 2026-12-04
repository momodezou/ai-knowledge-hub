import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { ApiError } from '../../src/errors/api-error.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { AuthService } from '../../src/service/auth.service.js';
import { RegistrationPasswordHasher } from '../../src/service/registration-password-hasher.js';

const email = 'reader+notes@example.invalid';
const password = ' A valid sample phrase 😀 ';
const storedHash = 'private-fixture-hash';
const publicFields = { id: true, email: true, role: true, status: true, createdAt: true };

function duplicate(meta?: Record<string, unknown>, code = 'P2002') {
  return new Prisma.PrismaClientKnownRequestError('private example', { code, clientVersion: '7.10.1', meta });
}

function serviceFixture() {
  const service = new AuthService();
  const calls = { lookups: [] as Prisma.UserFindUniqueArgs[], creates: [] as Prisma.UserCreateArgs[], hashes: [] as string[] };
  const behavior = {
    async find(): Promise<{ id: string } | null> { return null; },
    async create({ data }: Prisma.UserCreateArgs) {
      return { id: data.id, email: data.email, role: data.role, status: data.status, createdAt: data.createdAt };
    },
    async hash(): Promise<string> { return storedHash; },
  };
  const prismaProvider = new PrismaProvider();
  Object.defineProperty(prismaProvider, 'client', { value: { user: {
    findUnique: (args: Prisma.UserFindUniqueArgs) => { calls.lookups.push(args); return behavior.find(); },
    create: (args: Prisma.UserCreateArgs) => { calls.creates.push(args); return behavior.create(args); },
  } } });
  service.prismaProvider = prismaProvider;
  service.passwordHasher = new RegistrationPasswordHasher();
  service.passwordHasher.hash = candidate => { calls.hashes.push(candidate); return behavior.hash(); };
  return { service, calls, behavior };
}

const isDuplicateEmail = (error: unknown) => error instanceof ApiError && error.code === 'EMAIL_ALREADY_REGISTERED';

describe('AuthService registration', () => {
  it('looks up a normalized email, hashes the password and creates only a user with public fields selected', async () => {
    const { service, calls } = serviceFixture();
    const result = await service.register({ email: ' Reader+Notes@Example.INVALID ', password });
    assert.deepEqual(calls.lookups, [{ where: { email }, select: { id: true } }]);
    assert.deepEqual(calls.hashes, [password]);
    assert.equal(calls.creates.length, 1);
    const { data, select } = calls.creates[0];
    assert.match(data.id, /^[\da-f-]{36}$/);
    assert.ok(data.createdAt instanceof Date);
    assert.deepEqual(data, { id: data.id, email, passwordHash: storedHash, role: 'user', status: 'active',
      createdAt: data.createdAt, updatedAt: data.createdAt });
    assert.deepEqual(select, publicFields);
    assert.deepEqual(result, { id: data.id, email, role: 'user', status: 'active', createdAt: data.createdAt });
  });

  it('skips hash and write when the email already exists', async () => {
    const { service, calls, behavior } = serviceFixture();
    behavior.find = async () => ({ id: 'existing' });
    await assert.rejects(() => service.register({ email, password: 'passwordpassword' }), isDuplicateEmail);
    assert.equal(calls.lookups.length, 1);
    assert.deepEqual(calls.hashes, []);
    assert.deepEqual(calls.creates, []);
  });

  it('rejects a weak password before hash and write', async () => {
    const { service, calls } = serviceFixture();
    await assert.rejects(() => service.register({ email, password: 'passwordpassword' }), (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, 'VALIDATION_ERROR');
      assert.deepEqual(error.details, [{ field: 'password', reason: 'weak_password' }]);
      return true;
    });
    assert.equal(calls.lookups.length, 1);
    assert.deepEqual(calls.hashes, []);
    assert.deepEqual(calls.creates, []);
  });

  it('returns a conflict for the losing create when both concurrent lookups find no row', async () => {
    const { service, calls, behavior } = serviceFixture();
    const initialCreate = behavior.create;
    const ready = Promise.withResolvers<void>();
    behavior.find = async () => {
      if (calls.lookups.length === 2) {
        ready.resolve();
      }
      await ready.promise;
      return null;
    };
    let count = 0;
    behavior.create = async args => {
      if (count++ > 0) {
        throw duplicate({ modelName: 'User', driverAdapterError: {
          cause: { kind: 'UniqueConstraintViolation', table: 'users', constraint: { index: 'users_email_key' } },
        } });
      }
      return initialCreate(args);
    };
    const outcomes = await Promise.allSettled([
      service.register({ email, password }),
      service.register({ email: email.toUpperCase(), password }),
    ]);
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
    const loser = outcomes.find(outcome => outcome.status === 'rejected');
    assert.ok(loser && isDuplicateEmail(loser.reason));
    assert.deepEqual(calls.creates.map(call => call.data.email), [email, email]);
  });

  it('recognizes explicit email field or index metadata', async () => {
    for (const meta of [{ target: ['email'] }, { target: 'users_email_key' }, { driverAdapterError: {
      cause: { kind: 'UniqueConstraintViolation', constraint: { fields: ['email'] } },
    } }]) {
      const { service, behavior } = serviceFixture();
      behavior.create = async () => { throw duplicate(meta); };
      await assert.rejects(() => service.register({ email, password }), isDuplicateEmail);
    }
  });

  it('propagates unrelated, ambiguous, wrong-model, and lookalike database errors', async () => {
    const errors = [
      duplicate({ target: ['id'] }), duplicate({ target: ['email', 'id'] }),
      duplicate({ target: ['email'], modelName: 'Session' }), duplicate(), duplicate({ target: ['email'] }, 'P2003'),
      duplicate({ driverAdapterError: { cause: { kind: 'UniqueConstraintViolation', constraint: { index: 'users_pkey' } } } }),
      Object.assign(new Error('users_email_key'), { code: 'P2002', meta: { target: ['email'] } }),
    ];
    for (const error of errors) {
      const { service, behavior } = serviceFixture();
      behavior.create = async () => { throw error; };
      await assert.rejects(() => service.register({ email, password }), received => received === error);
    }
  });

  it('does not create a user if hashing fails', async () => {
    const { service, calls, behavior } = serviceFixture();
    const failure = new Error('hash fixture failure');
    behavior.hash = async () => { throw failure; };
    await assert.rejects(() => service.register({ email, password }), error => error === failure);
    assert.deepEqual(calls.hashes, [password]);
    assert.deepEqual(calls.creates, []);
  });
});
