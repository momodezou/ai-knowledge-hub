import assert from 'node:assert/strict';
import { createHash, createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, before, beforeEach, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { ApiError } from '../../src/errors/api-error.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { LoginRateLimiter } from '../../src/service/login-rate-limiter.js';
import { hashPassword } from '../../src/utils/password-hash.js';
import { getApp } from '../setup.js';

const path = '/api/v1/auth';
const credentials = { email: ' Reader@Example.INVALID ', password: '  Cafe\u0301 has space  ' };
const time = new Date('2025-01-01T00:00:00Z');
const account = { id: randomUUID(), email: 'reader@example.invalid', role: 'user', status: 'active', createdAt: time };
type Row = { id: string; userId: string; tokenHash: string; createdAt: Date; expiresAt: Date; revokedAt: Date | null };
type Where = Partial<Row> & { user?: { status: string } };

const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const http = () => createHttpRequest(getApp());
const login = (body: object = credentials) => http().post(`${path}/login`).set('Origin', appEnv.appOrigin).send(body);
const me = (cookie: string) => http().get(`${path}/me`).set('Cookie', cookie);
const logout = (cookie: string, token?: string) => {
  const request = http().post(`${path}/logout`).set('Origin', appEnv.appOrigin).set('Cookie', cookie);
  return token === undefined ? request : request.set('X-CSRF-Token', token);
};

function cookieValue(response: { headers: Record<string, unknown> }): string {
  const headers = response.headers['set-cookie'];
  assert.ok(Array.isArray(headers) && headers.length === 1);
  return headers[0];
}

describe('Authentication HTTP and Session persistence', () => {
  let savedHash: string;
  let passwordHash: string;
  let userStatus: string;
  let userExists: boolean;
  let rows: Map<string, Row>;
  let lookedUp: number;
  let sourceIps: string[];
  let failCommit: boolean;
  let failSessionQuery: boolean;

  before(async () => { savedHash = await hashPassword(credentials.password); });
  beforeEach(() => {
    userExists = true;
    userStatus = 'active';
    passwordHash = savedHash;
    failCommit = false;
    failSessionQuery = false;
    rows = new Map();
    lookedUp = 0;
    sourceIps = [];
    mockClassProperty(LoginRateLimiter, 'reserve', async (email: string, ip: string) => {
      assert.equal(email, email.toLowerCase().trim());
      sourceIps.push(ip);
      return { accountKey: 'fixture', epoch: 'fixture', reservationId: 'fixture-id' };
    });
    mockClassProperty(LoginRateLimiter, 'release', async () => {});

    const session = {
      create: async ({ data, select }: { data: Row; select: unknown }) => {
        assert.deepEqual(select, { id: true });
        assert.deepEqual(Object.keys(data).sort(), ['createdAt', 'expiresAt', 'id', 'revokedAt', 'tokenHash', 'userId']);
        rows.set(data.tokenHash, { ...data });
        return { id: data.id };
      },
      findUnique: async ({ where, select }: { where: { tokenHash: string }; select: Record<string, unknown> }) => {
        lookedUp += 1;
        if (failSessionQuery) throw new Error('session fixture failure');
        assert.deepEqual(select, {
          id: true, expiresAt: true, revokedAt: true,
          user: { select: { id: true, email: true, role: true, status: true, createdAt: true } },
        });
        const row = rows.get(where.tokenHash);
        return row && {
          id: row.id, expiresAt: row.expiresAt, revokedAt: row.revokedAt,
          user: row.userId === account.id ? { ...account, status: userStatus } : { ...account, id: row.userId },
        };
      },
      updateMany: async ({ where, data }: { where: Where; data: { revokedAt: Date } }) => {
        const row = where.tokenHash ? rows.get(where.tokenHash) : [...rows.values()].find(value => value.id === where.id);
        if (row && !row.revokedAt && row.expiresAt > data.revokedAt &&
          (!where.userId || row.userId === where.userId) && (!where.user || where.user.status === userStatus)) {
          row.revokedAt = data.revokedAt;
        }
      },
    };
    mockClassProperty(PrismaProvider, 'client', {
      user: { findUnique: async ({ where }: { where: { email: string } }) => userExists && where.email === account.email
        ? { id: account.id, status: userStatus, passwordHash } : null },
      session,
      $transaction: async (execute: (args: unknown) => Promise<unknown>) => {
        const snapshot = new Map([...rows].map(([key, value]) => [key, { ...value }]));
        try {
          const result = await execute({
            session,
            $queryRaw: async (sql: TemplateStringsArray, id: string, hash: string) => {
              assert.ok(sql.join('').includes('FOR UPDATE'));
              return id === account.id && hash === passwordHash && userStatus === 'active' ? [account] : [];
            },
          });
          if (failCommit) throw new Error('fixture transaction failure');
          return result;
        } catch (error) {
          rows = snapshot;
          throw error;
        }
      },
    });
  });
  afterEach(() => restoreMocks());

  it('normalizes the credentials, persists only a digest, and returns public user and CSRF fields', async () => {
    const response = await login().set('X-Forwarded-For', '203.0.113.123');
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const cookie = cookieValue(response);
    const token = /^ak_hub_session=([a-z\d_-]+);/i.exec(cookie)?.[1];
    assert.ok(token);
    assert.equal(Buffer.from(token, 'base64url').length, 32);
    const row = rows.get(digest(token));
    assert.ok(row);
    assert.equal(row.userId, account.id);
    assert.equal(row.expiresAt.getTime() - row.createdAt.getTime(), appEnv.sessionTtlSeconds * 1000);
    for (const attribute of [/; path=\//i, /; httponly/i, /; samesite=lax/i, /; expires=/i, /; max-age=\d+/i]) {
      assert.match(cookie, attribute);
    }
    assert.equal(Date.parse(/; expires=([^;]+)/i.exec(cookie)?.[1] ?? ''), Math.floor(row.expiresAt.getTime() / 1000) * 1000);
    assert.doesNotMatch(cookie, /; domain=/i);
    assert.equal(sourceIps.length, 1);
    assert.notEqual(sourceIps[0], '203.0.113.123');
    assert.deepEqual(response.body.data.user, { ...account, createdAt: time.toISOString() });
    assert.deepEqual(Object.keys(response.body.data).sort(), ['csrfToken', 'user']);
    assert.equal(rows.size, 1);
    assert.ok(!response.text.includes(token) && !response.text.includes(row.tokenHash) && !response.text.includes(savedHash));

    const later = await me(cookie.split(';')[0]);
    assert.equal(later.status, 200);
    assert.equal(later.headers['cache-control'], 'no-store');
    assert.equal(later.headers['set-cookie'], undefined);
    assert.deepEqual(later.body.data, response.body.data);
    assert.equal(rows.get(row.tokenHash)?.expiresAt, row.expiresAt);
    assert.equal(rows.size, 1);
  });

  it('uses a generic failure for a wrong password, missing account, disabled user and loses no cookie', async () => {
    const wrong = await login({ ...credentials, password: credentials.password.trim() });
    userExists = false;
    const unknown = await login();
    userExists = true;
    userStatus = 'disabled';
    const disabled = await login();
    for (const result of [wrong, unknown, disabled]) {
      assert.equal(result.status, 401);
      assert.deepEqual(result.body.error, { code: 'INVALID_CREDENTIALS', message: '邮箱或密码错误' });
      assert.equal(result.headers['set-cookie'], undefined);
      assert.equal(result.headers['cache-control'], 'no-store');
    }
    assert.equal(rows.size, 0);
  });

  it('does not enforce the registration denylist at login', async () => {
    passwordHash = await hashPassword('passwordpassword');
    assert.equal((await login({ ...credentials, password: 'passwordpassword' })).status, 200);
  });

  it('rejects invalid email, extra fields, missing or wrong Origin and non-JSON before rate limiting', async () => {
    for (const body of [{ ...credentials, email: 'invalid' }, { ...credentials, status: 'active' }, { ...credentials, password: 'a'.repeat(129) }]) {
      assert.equal((await login(body)).status, 400);
    }
    assert.equal((await http().post(`${path}/login`).send(credentials)).status, 403);
    assert.equal((await login().set('Origin', 'https://wrong.invalid')).status, 403);
    assert.equal((await http().post(`${path}/login`).set('Origin', appEnv.appOrigin).type('text/plain').send('fixture')).status, 415);
    assert.deepEqual(sourceIps, []);
  });

  it('rotates the presented session atomically and keeps cookies unchanged on a failed commit', async () => {
    const first = await login();
    const firstCookie = cookieValue(first).split(';')[0];
    failCommit = true;
    const failed = await login().set('Cookie', firstCookie);
    assert.equal(failed.status, 500);
    assert.equal(failed.headers['set-cookie'], undefined);
    assert.equal(rows.size, 1);
    assert.equal((await me(firstCookie)).status, 200);
    failCommit = false;
    const second = await login().set('Cookie', firstCookie);
    const secondCookie = cookieValue(second).split(';')[0];
    assert.notEqual(secondCookie, firstCookie);
    assert.notEqual(second.body.data.csrfToken, first.body.data.csrfToken);
    assert.equal((await me(firstCookie)).status, 401);
    assert.equal((await me(secondCookie)).status, 200);
  });

  it('rejects missing, malformed, unknown, revoked, expired and disabled sessions', async () => {
    assert.equal((await http().get(`${path}/me`)).status, 401);
    assert.equal((await me('ak_hub_session=short')).status, 401);
    assert.equal(lookedUp, 0);
    assert.equal((await me(`ak_hub_session=${randomBytes(32).toString('base64url')}`)).status, 401);
    const result = await login();
    const cookie = cookieValue(result).split(';')[0];
    const row = [...rows.values()][0];
    userStatus = 'disabled';
    assert.equal((await me(cookie)).status, 401);
    assert.equal(row.revokedAt, null);
    userStatus = 'active';
    const expiresAt = row.expiresAt;
    row.expiresAt = new Date();
    assert.equal((await me(cookie)).status, 401);
    assert.equal((await logout(cookie)).status, 204);
    row.expiresAt = expiresAt;
    row.revokedAt = new Date();
    assert.equal((await me(cookie)).status, 401);
    failSessionQuery = true;
    assert.equal((await me(cookie)).status, 500);
  });

  it('checks Origin and CSRF, revokes only the current session and clears scope on repeated logout', async () => {
    const first = await login();
    const second = await login();
    const firstHeader = cookieValue(first);
    const firstCookie = firstHeader.split(';')[0];
    const secondCookie = cookieValue(second).split(';')[0];
    const otherToken = randomBytes(32).toString('base64url');
    const otherUserId = randomUUID();
    rows.set(digest(otherToken), { id: randomUUID(), userId: otherUserId, tokenHash: digest(otherToken),
      createdAt: new Date(), expiresAt: new Date(Date.now() + 60_000), revokedAt: null });
    const csrf = first.body.data.csrfToken;
    assert.equal((await http().post(`${path}/logout`).set('Cookie', firstCookie).set('X-CSRF-Token', csrf)).status, 403);
    assert.equal((await logout(firstCookie, csrf).set('Origin', 'https://wrong.invalid')).status, 403);
    assert.equal((await logout(firstCookie)).body.error.code, 'INVALID_CSRF_TOKEN');
    assert.equal((await logout(firstCookie, second.body.data.csrfToken)).body.error.code, 'INVALID_CSRF_TOKEN');

    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
    assert.equal((await logout(firstCookie, csrf)).status, 403);
    const refreshed = (await me(firstCookie)).body.data.csrfToken;
    const ended = await logout(firstCookie, refreshed);
    assert.equal(ended.status, 204);
    assert.equal(ended.text, '');
    const expired = cookieValue(ended);
    assert.match(expired, /^ak_hub_session=;/);
    for (const attribute of [/; path=\//i, /; httponly/i, /; samesite=lax/i, /; max-age=0/i]) assert.match(expired, attribute);
    assert.equal(/; secure/i.test(expired), /; secure/i.test(firstHeader));
    assert.doesNotMatch(expired, /; domain=/i);
    assert.equal((await me(firstCookie)).status, 401);
    assert.equal((await me(secondCookie)).status, 200);
    const other = await me(`ak_hub_session=${otherToken}`);
    assert.equal(other.status, 200);
    assert.equal(other.body.data.user.id, otherUserId);
    assert.equal(rows.get(digest(otherToken))?.revokedAt, null);
    assert.equal((await logout(firstCookie)).status, 204);
  });

  it('revokes a disabled account’s presented session only on explicit logout', async () => {
    const first = await login();
    await login();
    const cookie = cookieValue(first).split(';')[0];
    userStatus = 'disabled';
    assert.equal((await me(cookie)).status, 401);
    assert.ok([...rows.values()].every(row => !row.revokedAt));
    assert.equal((await logout(cookie)).status, 204);
    assert.equal([...rows.values()].filter(row => row.revokedAt).length, 1);
  });

  it('rejects a nonempty logout before revoking the session or clearing cookies', async () => {
    const signedIn = await login();
    const cookie = cookieValue(signedIn).split(';')[0];
    const csrf = signedIn.body.data.csrfToken;
    const rejected = await logout(cookie, csrf).send({ ignored: true });
    assert.equal(rejected.status, 400);
    assert.deepEqual(rejected.body.error.details, [{ field: 'body', reason: 'unexpected_body' }]);
    assert.equal(rejected.headers['set-cookie'], undefined);
    assert.equal((await me(cookie)).status, 200);
    const accepted = await logout(cookie, csrf);
    assert.equal(accepted.status, 204);
    assert.match(cookieValue(accepted), /max-age=0/i);
    assert.equal((await me(cookie)).status, 401);
  });

  it('returns Retry-After for limits and fails closed when Redis is unavailable', async () => {
    mockClassProperty(LoginRateLimiter, 'reserve', async () => { throw new ApiError('RATE_LIMITED', [], 27); });
    const limited = await login();
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['retry-after'], '27');
    assert.equal(limited.headers['set-cookie'], undefined);
    restoreMocks();
    const unavailable = await login();
    assert.equal(unavailable.status, 503);
    assert.equal(unavailable.body.error.code, 'RATE_LIMITER_UNAVAILABLE');
    assert.equal(unavailable.headers['set-cookie'], undefined);
  });
});
