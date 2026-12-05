import assert from 'node:assert/strict';
import type { Redis } from 'ioredis';
import { mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { createLoginRedisClient, LoginRedisProvider } from '../../src/infrastructure/redis/login-redis.provider.js';
import { HealthService } from '../../src/service/health.service.js';

const fixtureUrl = 'rediss://fixture-user:fixture-password@redis.example.invalid:6379';

function redisFixture() {
  const handshake = Promise.withResolvers<void>();
  const counts = { clients: 0, opens: 0, closes: 0, pings: 0, evals: 0 };
  const fakeClient = {
    status: 'wait',
    async connect() {
      counts.opens += 1;
      this.status = 'connecting';
      try {
        await handshake.promise;
        if (this.status === 'connecting') this.status = 'ready';
      } catch (error) {
        this.status = 'end';
        throw error;
      }
    },
    async ping() { counts.pings += 1; return 'PONG'; },
    async eval() { counts.evals += 1; return [0, 'fixture-epoch']; },
    disconnect() { counts.closes += 1; this.status = 'end'; },
  };
  class StubRedisProvider extends LoginRedisProvider {
    protected override createClient(url: string): Redis {
      assert.equal(url, fixtureUrl);
      counts.clients += 1;
      return fakeClient as unknown as Redis;
    }
  }
  return { provider: new StubRedisProvider(), handshake, counts, fakeClient };
}

describe('Shared login Redis provider and readiness (offline driver double)', () => {
  beforeEach(() => {
    mockProperty(appEnv, 'nodeEnv', 'development');
    mockProperty(appEnv, 'redisUrl', fixtureUrl);
  });
  afterEach(() => restoreMocks());

  it('shares a single Redis connection across concurrent readiness requests and login commands', async () => {
    const redis = redisFixture();
    const health = new HealthService();
    health.loginRedis = redis.provider;
    health.prismaProvider = new PrismaProvider();
    let pgProbes = 0;
    health.prismaProvider.ping = async () => { pgProbes += 1; };

    const probe = health.isReady();
    assert.equal(health.isReady(), probe);
    const evaluation = redis.provider.eval('fixture', ['key'], []);
    assert.equal(redis.counts.clients, 1);
    assert.equal(redis.counts.opens, 1);
    redis.handshake.resolve();
    assert.equal(await probe, true);
    assert.deepEqual(await evaluation, [0, 'fixture-epoch']);
    assert.equal(pgProbes, 1);
    assert.equal(await health.isReady(), true);
    assert.equal(redis.counts.clients, 1);
    assert.equal(redis.counts.pings, 2);
    redis.provider.close();
    redis.provider.close();
    assert.equal(redis.counts.closes, 1);
    await assert.rejects(redis.provider.ping(), { message: 'Login Redis unavailable' });
  });

  it('redacts connection failures for ping and eval without passing through their cause', async () => {
    const { provider, handshake } = redisFixture();
    const results = Promise.allSettled([provider.ping(), provider.eval('fixture', [], [])]);
    handshake.reject(new Error(fixtureUrl));
    for (const result of await results) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason.message, 'Login Redis unavailable');
      assert.equal(result.reason.cause, undefined);
      assert.ok(!result.reason.stack.includes('fixture-password'));
    }
    provider.close();
  });

  for (const [name, failure, category, stagingRetained] of [
    ['top-level NOPERM', 'NOPERM [login staging retained]', 'permission_denied', true],
    ['Lua ACL command denial', "ERR ACL failure in script: User fixture has no permissions to run the 'set' command",
      'permission_denied', false],
    ['Lua ACL key denial', 'ERR user_script:14: ACL failure in script: No permissions to access a key',
      'permission_denied', false],
    ['ordinary Lua failure', 'ERR user_script:14: invalid counter', 'lua_error', false],
    ['unverified staging TTL', 'ERR user_script:14: [login staging ttl unverified] NOPERM',
      'staging_ttl_unverified', false],
    ['timeout', 'Command timed out', 'timeout', false],
  ] as const) {
    it(`classifies ${name} without storing the Redis error text`, async () => {
      const { provider, handshake, fakeClient } = redisFixture();
      fakeClient.eval = async () => {
        const error = new Error(`${failure}: ${fixtureUrl}`);
        error.name = 'ReplyError';
        throw error;
      };
      try {
        handshake.resolve();
        await assert.rejects(provider.eval('fixture', [], []), (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.equal(error.message, 'Login Redis unavailable');
          assert.equal(error.cause, undefined);
          assert.deepEqual({ ...error }, { category, stagingRetained });
          assert.ok(!error.stack?.includes(fixtureUrl));
          return true;
        });
      } finally {
        provider.close();
      }
    });
  }

  for (const stalled of ['connect', 'ping'] as const) {
    it(`discards a stalled Redis ${stalled} socket and reconnects for the next readiness probe`, async () => {
      let opened = 0;
      let destroyed = 0;
      let disconnected = 0;
      const hangs = () => new Promise<never>(() => {});
      class RecoveringProvider extends LoginRedisProvider {
        protected override readonly connectionDeadlineMs = 25;
        protected override readonly pingDeadlineMs = 25;
        protected override createClient(): Redis {
          const first = opened++ === 0;
          return {
            status: 'ready',
            connect: first && stalled === 'connect' ? hangs : async () => {},
            ping: first && stalled === 'ping' ? hangs : async () => 'PONG',
            disconnect: () => { disconnected += 1; },
            stream: { destroy: () => { destroyed += 1; } },
          } as unknown as Redis;
        }
      }
      const health = new HealthService();
      health.prismaProvider = new PrismaProvider();
      health.prismaProvider.ping = async () => {};
      health.loginRedis = new RecoveringProvider();
      try {
        const first = health.isReady();
        assert.equal(health.isReady(), first);
        assert.equal(await first, false);
        assert.deepEqual([opened, disconnected, destroyed], [1, 1, 1]);
        assert.equal(await health.isReady(), true);
        assert.equal(opened, 2);
      } finally {
        health.loginRedis.close();
      }
    });
  }

  it('does not execute a pending command if the shared connection closes during the handshake', async () => {
    const { provider, handshake, counts } = redisFixture();
    const pending = provider.ping();
    provider.close();
    handshake.resolve();
    await assert.rejects(pending, { message: 'Login Redis unavailable' });
    assert.equal(counts.pings, 0);
    assert.equal(counts.closes, 1);
  });

  it('builds a lazy TLS client with certificate validation and bounded timeouts without connecting', () => {
    const client = createLoginRedisClient(fixtureUrl);
    try {
      assert.equal(client.status, 'wait');
      assert.equal(client.options.tls?.servername, 'redis.example.invalid');
      assert.equal(client.options.tls?.rejectUnauthorized, true);
      assert.equal(client.options.connectTimeout, 1_500);
      assert.equal(client.options.commandTimeout, 1_500);
    } finally {
      client.disconnect();
    }
  });
});
