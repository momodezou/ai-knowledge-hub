import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { ApiError } from '../../src/errors/api-error.js';
import { Prisma } from '../../src/generated/prisma/client.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { RegistrationPasswordHasher } from '../../src/service/registration-password-hasher.js';
import { hashPassword, verifyPassword } from '../../src/utils/password-hash.js';
import { getApp } from '../setup.js';

const route = '/api/v1/auth/register';
const email = 'reader+topic@example.invalid';
const password = ' La bibliothe\u0300que 😀 ';
const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const fixture = { email, password };

function register(body: object | string, path = route) {
  return createHttpRequest(getApp()).post(path).set('Origin', appEnv.appOrigin).type('application/json').send(body);
}

function assertError(
  result: { status: number; body: { error: { code: string }; requestId: string }; headers: Record<string, unknown> },
  status: number,
  code: string,
) {
  assert.equal(result.status, status);
  assert.equal(result.body.error.code, code);
  assert.match(result.body.requestId, uuidPattern);
  assert.equal(result.headers['cache-control'], 'no-store');
  assert.equal(result.headers['set-cookie'], undefined);
}

async function sendChunked(chunks: Buffer[]) {
  const server = createServer(getApp().callback());
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    return await new Promise<{
      status: number; body: { error: { code: string }; requestId: string }; headers: Record<string, unknown>;
    }>((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: (server.address() as AddressInfo).port, path: route, method: 'POST',
        headers: { Origin: appEnv.appOrigin, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' },
      }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', part => { body += part; });
        response.on('error', reject);
        response.on('end', () => {
          try {
            resolve({ status: response.statusCode!, headers: response.headers, body: JSON.parse(body) });
          } catch (error) {
            reject(error);
          }
        });
      });
      req.on('error', reject);
      req.setTimeout(2_000, () => req.destroy(new Error('Chunked request timed out')));
      for (const chunk of chunks) {
        req.write(chunk);
      }
      req.end();
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

describe('AuthController HTTP registration', () => {
  let writes: Prisma.UserCreateArgs[];
  let hashInputs: string[];
  let existing: { id: string } | null;
  let createFailure: Error | undefined;
  let hashFailure: Error | undefined;

  beforeEach(() => {
    writes = [];
    hashInputs = [];
    existing = null;
    createFailure = undefined;
    hashFailure = undefined;
    mockClassProperty(PrismaProvider, 'client', { user: {
      findUnique: async () => existing,
      create: async (args: Prisma.UserCreateArgs) => {
        writes.push(args);
        if (createFailure) {
          throw createFailure;
        }
        return args.data;
      },
    } });
    mockClassProperty(RegistrationPasswordHasher, 'hash', async (input: string) => {
      hashInputs.push(input);
      if (hashFailure) {
        throw hashFailure;
      }
      return 'private hash fixture';
    });
  });
  afterEach(() => restoreMocks());

  it('creates an account with normalized data, a verifiable PHC hash, public fields, and no cookie', async () => {
    mockClassProperty(RegistrationPasswordHasher, 'hash', hashPassword);
    const result = await register({ email: ' Reader+Topic@Example.INVALID ', password });
    assert.equal(result.status, 201);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(writes.length, 1);
    const { data } = writes[0];
    assert.match(data.id, uuidPattern);
    assert.equal(await verifyPassword(password, data.passwordHash), true);
    assert.match(result.body.requestId, uuidPattern);
    assert.ok(data.createdAt instanceof Date);
    assert.deepEqual(result.body, {
      data: { id: data.id, email, role: 'user', status: 'active', createdAt: data.createdAt.toISOString() },
      requestId: result.body.requestId,
    });
    assert.ok(!result.text.includes(data.passwordHash));
  });

  const invalid: Array<[string, object, string, string]> = [
    ['missing email', { password }, 'email', 'required'],
    ['missing password', { email }, 'password', 'required'],
    ['invalid email', { ...fixture, email: 'reader@' }, 'email', 'invalid_format'],
    ['14 code points', { ...fixture, password: '😀'.repeat(14) }, 'password', 'too_short'],
    ['129 code points', { ...fixture, password: '😀'.repeat(129) }, 'password', 'too_long'],
    ['an unpaired surrogate', { ...fixture, password: `${'a'.repeat(15)}\ud800` }, 'password', 'invalid_format'],
    ['extra role and status', { ...fixture, role: 'admin', status: 'disabled' }, 'body', 'unexpected_fields'],
    ['a common password', { ...fixture, password: 'passwordpassword' }, 'password', 'weak_password'],
    ['an array body', [fixture], 'body', 'invalid_type'],
  ];
  for (const [label, body, field, reason] of invalid) {
    it(`rejects ${label} without hashing or writing`, async () => {
      const result = await register(body);
      assertError(result, 400, 'VALIDATION_ERROR');
      assert.deepEqual(result.body.error.details, [{ field, reason }]);
      assert.deepEqual(hashInputs, []);
      assert.deepEqual(writes, []);
    });
  }

  for (const length of [15, 128]) {
    it(`accepts a password of ${length} code points`, async () => {
      const candidate = `${'😀'.repeat(length - 1)}x`;
      assert.equal((await register({ ...fixture, password: candidate })).status, 201);
      assert.deepEqual(hashInputs, [candidate]);
    });
  }

  it('checks origins on the registration path and its trailing slash without affecting other paths', async () => {
    const missing = await createHttpRequest(getApp()).post(route).type('application/json').send('{broken');
    assertError(missing, 403, 'INVALID_ORIGIN');
    const wrong = await createHttpRequest(getApp()).post(`${route}/`).type('application/json')
      .set('Origin', 'https://unrelated.invalid').set('X-Forwarded-Host', new URL(appEnv.appOrigin).host).send('{broken');
    assertError(wrong, 403, 'INVALID_ORIGIN');
    assert.deepEqual(writes, []);
    assert.equal((await register(fixture, `${route}/`)).status, 201);
    const uppercase = await createHttpRequest(getApp()).post('/api/v1/AUTH/register/').send(fixture);
    assert.equal(uppercase.status, 404);
  });

  it('rejects non-JSON and vendor JSON before reading the body', async () => {
    for (const media of ['text/plain', 'application/x-www-form-urlencoded', 'application/vnd.api+json']) {
      const result = await createHttpRequest(getApp()).post(route).set('Origin', appEnv.appOrigin).type(media).send('{broken');
      assertError(result, 415, 'UNSUPPORTED_MEDIA_TYPE');
    }
    assert.deepEqual(writes, []);
  });

  it('maps malformed or invalid UTF-8 JSON to 400 with a safe body detail', async () => {
    const malformed = await register('{"password":"private JSON fixture"');
    assertError(malformed, 400, 'VALIDATION_ERROR');
    assert.deepEqual(malformed.body.error.details, [{ field: 'body', reason: 'invalid_format' }]);
    assert.ok(!malformed.text.includes('private JSON fixture'));
    const invalidUtf8 = await sendChunked([Buffer.from([0x7b, 0xff, 0x7d])]);
    assertError(invalidUtf8, 400, 'VALIDATION_ERROR');
    assert.deepEqual(writes, []);
  });

  it('accepts exactly 8 KiB in a chunked request and rejects the next byte', async () => {
    const body = Buffer.from(JSON.stringify(fixture));
    const padding = Buffer.alloc(8192 - body.length, 0x20);
    assert.equal((await sendChunked([body.subarray(0, 17), body.subarray(17), padding])).status, 201);
    const oversized = await sendChunked([body, padding, Buffer.from(' ')]);
    assertError(oversized, 413, 'PAYLOAD_TOO_LARGE');
    assert.equal(writes.length, 1);
  });

  it('rejects oversized JSON only on the registration route', async () => {
    const oversized = JSON.stringify(fixture).padEnd(9_000, ' ');
    assertError(await register(oversized), 413, 'PAYLOAD_TOO_LARGE');
    const unrelated = await register(oversized, '/api/v1/auth/missing');
    assert.equal(unrelated.status, 404);
    assert.equal(unrelated.body.error.code, 'NOT_FOUND');
    assert.deepEqual(writes, []);
  });

  it('returns a duplicate email conflict without hashing', async () => {
    existing = { id: 'private fixture id' };
    const result = await register(fixture);
    assertError(result, 409, 'EMAIL_ALREADY_REGISTERED');
    assert.ok(!result.text.includes(existing.id));
    assert.deepEqual(hashInputs, []);
    assert.deepEqual(writes, []);
  });

  it('returns one 201 and one 409 when concurrent requests race on the email index', async () => {
    const bothLookedUp = Promise.withResolvers<void>();
    let lookups = 0;
    mockClassProperty(PrismaProvider, 'client', { user: {
      findUnique: async () => {
        if (++lookups === 2) {
          bothLookedUp.resolve();
        }
        await bothLookedUp.promise;
        return null;
      },
      create: async (args: Prisma.UserCreateArgs) => {
        if (writes.length > 0) {
          throw new Prisma.PrismaClientKnownRequestError('private unique constraint fixture', {
            code: 'P2002', clientVersion: '7.10.1', meta: { modelName: 'User', target: ['email'] },
          });
        }
        writes.push(args);
        return args.data;
      },
    } });
    const results = await Promise.all([register(fixture), register({ ...fixture, email: email.toUpperCase() })]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
    const conflict = results.find(result => result.status === 409);
    assert.ok(conflict);
    assertError(conflict, 409, 'EMAIL_ALREADY_REGISTERED');
    assert.deepEqual(writes.map(write => write.data.email), [email]);
  });

  it('returns 429 and Retry-After when the hash queue is full', async () => {
    hashFailure = new ApiError('RATE_LIMITED');
    const result = await register(fixture);
    assertError(result, 429, 'RATE_LIMITED');
    assert.equal(result.headers['retry-after'], '1');
    assert.deepEqual(writes, []);
  });

  it('redacts database errors, submitted passwords, and hashes in its response and correlated log', async () => {
    const marker = 'private database error fixture';
    createFailure = new Error(marker);
    const logs: unknown[][] = [];
    mockProperty(getApp().getLogger(), 'error', (...args: unknown[]) => logs.push(args));
    const result = await register(fixture);
    assertError(result, 500, 'INTERNAL_SERVER_ERROR');
    assert.deepEqual(result.body.error, { code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' });
    assert.ok(!result.text.includes(marker));
    assert.ok(!result.text.includes(password.normalize('NFC')));
    assert.ok(!result.text.includes(writes[0].data.passwordHash));
    assert.deepEqual(logs, [['API request failed %j', { requestId: result.body.requestId, method: 'POST', status: 500 }]]);
  });
});
