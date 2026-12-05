import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { mockProperty, restoreMocks } from '@midwayjs/mock';
import { describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { trustedClientIp } from '../../src/controller/auth.controller.js';
import { ApiError } from '../../src/errors/api-error.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { LoginRedisError, LoginRedisProvider } from '../../src/infrastructure/redis/login-redis.provider.js';
import { LoginRateLimiter, releaseLoginAttempt, reserveLoginAttempt } from '../../src/service/login-rate-limiter.js';
import { LoginService } from '../../src/service/login.service.js';
import { verifyPassword } from '../../src/utils/password-hash.js';
import { createCsrfToken } from '../../src/utils/session-token.js';
import type { Context } from '@midwayjs/koa';

const email = 'reader@example.invalid';
const ip = '192.0.2.100';

function sharedRedisFixture() {
  const counts = new Map<string, number>();
  const epochs = new Map<string, string>();
  const reservations = new Map<string, Set<string>>();
  const reserveCalls: string[][] = [];
  const makeProvider = () => {
    const provider = new LoginRedisProvider();
    provider.eval = async (script, keys, args) => {
      if (script === releaseLoginAttempt) {
        const [account] = keys;
        if (epochs.get(account) !== args[0] || !reservations.get(account)?.delete(args[1])) return 0;
        const attempts = (counts.get(account) ?? 0) - 1;
        counts.set(account, attempts);
        return attempts;
      }
      assert.equal(script, reserveLoginAttempt);
      assert.equal(keys.length, 3);
      const [account, source, staging] = keys;
      const [accountLimit, ipLimit, ttl, epoch] = args;
      assert.equal(staging, 'akh:{login}:v1:staging:' + epoch);
      reserveCalls.push([account, source]);
      const total = counts.get(source) ?? 0;
      if (total >= Number(ipLimit)) return [Number(ttl) / 1000];
      counts.set(source, total + 1);
      const attempts = counts.get(account) ?? 0;
      if (attempts >= Number(accountLimit)) return [Number(ttl) / 1000];
      counts.set(account, attempts + 1);
      if (!epochs.has(account)) {
        epochs.set(account, epoch);
        reservations.set(account, new Set());
      }
      reservations.get(account)?.add(epoch);
      return [0, epochs.get(account)];
    };
    const limiter = new LoginRateLimiter();
    limiter.redis = provider;
    return limiter;
  };
  return { makeProvider, counts, epochs, reserveCalls };
}

describe('Login Redis policy (offline shared Redis double)', () => {
  it('uses one atomic reservation call and a shared account budget across concurrent API instances', async () => {
    const shared = sharedRedisFixture();
    const replicas = [shared.makeProvider(), shared.makeProvider()];
    const results = await Promise.allSettled(Array.from({ length: appEnv.loginAccountLimit + 4 }, (_, i) =>
      replicas[i % replicas.length].reserve(email, `192.0.2.${i + 1}`)));
    assert.equal(results.filter(result => result.status === 'fulfilled').length, appEnv.loginAccountLimit);
    for (const result of results) {
      if (result.status === 'rejected') {
        assert.equal(result.reason.code, 'RATE_LIMITED');
        assert.equal(result.reason.retryAfterSeconds, appEnv.loginWindowSeconds);
      }
    }
    assert.equal(shared.reserveCalls.length, results.length);
    assert.equal(new Set(shared.reserveCalls.map(keys => keys[0])).size, 1);
    assert.ok(shared.reserveCalls.flat().every(key => /^akh:\{login\}:v1:(account|ip):[a-f0-9]{64}$/.test(key)));
  });

  it('shares the source IP budget across multiple accounts and retains IP attempts on successful login', async () => {
    const shared = sharedRedisFixture();
    const limiter = shared.makeProvider();
    for (let index = 0; index < appEnv.loginIpLimit; index += 1) {
      const attempt = await limiter.reserve(`fixture-${index}@example.invalid`, ip);
      await limiter.release(attempt);
    }
    await assert.rejects(limiter.reserve(email, ip), { code: 'RATE_LIMITED' });
    await assert.doesNotReject(() => limiter.reserve(email, '192.0.2.101'));
  });

  it('releases an account slot but cannot release one after the Redis window changed', async () => {
    const shared = sharedRedisFixture();
    const limiter = shared.makeProvider();
    const old = await limiter.reserve(email, ip);
    await limiter.release(old);
    assert.equal(shared.counts.get(old.accountKey), 0);
    shared.epochs.delete(old.accountKey);
    const fresh = await limiter.reserve(email, ip);
    assert.notEqual(fresh.epoch, old.epoch);
    await limiter.release(old);
    assert.equal(shared.counts.get(old.accountKey), 1);
    const another = await limiter.reserve(email, ip);
    await limiter.release(fresh);
    await limiter.release(fresh);
    assert.equal(shared.counts.get(another.accountKey), 1);
  });

  it('logs allowlisted failure categories and operations while retaining the 503 contract', async () => {
    const limiter = new LoginRateLimiter();
    const redis = new LoginRedisProvider();
    const records: unknown[] = [];
    limiter.logger = { warn: (_format, fields) => { records.push(fields); } };
    limiter.redis = redis;
    for (const category of ['permission_denied', 'lua_error', 'timeout', 'staging_ttl_unverified'] as const) {
      redis.eval = async () => { throw new LoginRedisError(category, category === 'permission_denied'); };
      await assert.rejects(limiter.reserve(email, ip), { code: 'RATE_LIMITER_UNAVAILABLE' });
    }
    redis.eval = async () => '0';
    await assert.rejects(limiter.release({ accountKey: 'private-key', epoch: 'private-epoch', reservationId: 'private-id' }),
      { code: 'RATE_LIMITER_UNAVAILABLE' });
    assert.deepEqual(records, [
      { operation: 'reserve', category: 'permission_denied', stagingRetained: true },
      { operation: 'reserve', category: 'lua_error', stagingRetained: false },
      { operation: 'reserve', category: 'timeout', stagingRetained: false },
      { operation: 'reserve', category: 'staging_ttl_unverified', stagingRetained: false },
      { operation: 'release', category: 'invalid_reply', stagingRetained: false },
    ]);
  });

  it('fails closed for a failed Redis command or malformed reply', async () => {
    const limiter = new LoginRateLimiter();
    const redis = new LoginRedisProvider();
    limiter.redis = redis;
    await assert.rejects(limiter.reserve(email, ip), { code: 'RATE_LIMITER_UNAVAILABLE' });
    redis.eval = async () => [0];
    await assert.rejects(limiter.reserve(email, ip), { code: 'RATE_LIMITER_UNAVAILABLE' });
    redis.eval = async () => { throw new Error('private Redis error'); };
    await assert.rejects(limiter.reserve(email, ip), (error: unknown) => error instanceof ApiError &&
      error.code === 'RATE_LIMITER_UNAVAILABLE' && !error.message.includes('private'));
  });

  it('rotates rate and CSRF HMAC keys independently', async () => {
    const shared = sharedRedisFixture();
    const limiter = shared.makeProvider();
    const original = await limiter.reserve(email, ip);
    const originalCsrf = createCsrfToken('fixture-session');
    try {
      mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
      const rotatedCsrf = createCsrfToken('fixture-session');
      assert.notEqual(rotatedCsrf, originalCsrf);
      assert.equal((await limiter.reserve(email, ip)).accountKey, original.accountKey);
      assert.deepEqual(shared.reserveCalls[0], shared.reserveCalls[1]);

      mockProperty(appEnv, 'loginRateLimitKey', createSecretKey(randomBytes(32)));
      assert.notEqual((await limiter.reserve(email, ip)).accountKey, original.accountKey);
      assert.notEqual(shared.reserveCalls[2][1], shared.reserveCalls[0][1]);
      assert.equal(createCsrfToken('fixture-session'), rotatedCsrf);
    } finally {
      restoreMocks();
    }
  });

  it('uses only the socket peer and groups IPv4-mapped socket addresses', () => {
    const ctx = { req: { socket: { remoteAddress: '::ffff:192.0.2.9' } }, ip: '203.0.113.25' } as unknown as Context;
    assert.equal(trustedClientIp(ctx), '192.0.2.9');
    assert.throws(() => trustedClientIp({ req: { socket: {} } } as Context), { code: 'RATE_LIMITER_UNAVAILABLE' });
  });
});

describe('Nonexistent login account verification', () => {
  it('still verifies a valid dummy Argon2id PHC and retains the failed attempt', async () => {
    let calls = 0;
    class ObservedLoginService extends LoginService {
      protected override async verify(password: string, hash: string): Promise<boolean> {
        calls += 1;
        assert.equal(await verifyPassword('public dummy verification fixture', hash), true);
        return verifyPassword(password, hash);
      }
    }
    const service = new ObservedLoginService();
    service.prismaProvider = new PrismaProvider();
    Object.defineProperty(service.prismaProvider, 'client', { value: { user: { findUnique: async () => null } } });
    service.limiter = new LoginRateLimiter();
    service.limiter.reserve = async () => ({ accountKey: 'fixture', epoch: 'fixture', reservationId: 'fixture-id' });
    service.limiter.release = async () => assert.fail('credential failure should retain the reservation');
    await assert.rejects(service.login({ email, password: 'fixture' }, ip), { code: 'INVALID_CREDENTIALS' });
    assert.equal(calls, 1);
  });

  it('reports the primary verification failure and never replaces it with a release error', async () => {
    const primary = new Error('private verification issue');
    const records: unknown[] = [];
    const logger: NonNullable<LoginService['logger']> = { warn: (_format, fields) => { records.push(fields); } };
    class FailingLoginService extends LoginService {
      protected override async verify(): Promise<boolean> { throw primary; }
    }
    const service = new FailingLoginService();
    service.logger = logger;
    service.prismaProvider = new PrismaProvider();
    Object.defineProperty(service.prismaProvider, 'client', { value: { user: { findUnique: async () => null } } });
    service.limiter = new LoginRateLimiter();
    service.limiter.logger = logger;
    service.limiter.redis = new LoginRedisProvider();
    let releaseCalls = 0;
    service.limiter.redis.eval = async (script) => {
      if (script === reserveLoginAttempt) return [0, 'epoch'];
      releaseCalls += 1;
      throw new LoginRedisError('timeout', false);
    };

    await assert.rejects(service.login({ email, password: 'fixture' }, ip), error => error === primary);
    assert.equal(releaseCalls, 1);
    assert.deepEqual(records, [
      { operation: 'password_verification', category: 'primary_failure' },
      { operation: 'release', category: 'timeout', stagingRetained: false },
    ]);
  });
});
