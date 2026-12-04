import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import {
  cleanupRun, guardFixtureWrite, RedisFixtureCleanupError, registerRun, withRedisFixture,
} from '../../scripts/redis-integration-fixtures.js';
import { reserveLoginAttempt } from '../../src/service/login-rate-limiter.js';

const owner = 'fixture:run1:owner';
const account = 'fixture:run1:account';
const ip = 'fixture:run1:ip';
const keys = [account, ip];

function fakeRedis({
  fault, denyPermission = false, denyCleanup = false,
}: { fault?: 'pexpire' | 'lua' | 'connection' | 'ack'; denyPermission?: boolean; denyCleanup?: boolean } = {}) {
  const rows = new Map<string, { value: string; ttl?: number }>();
  const deleted: string[] = [];
  const calls: string[] = [];
  let online = true;
  let writtenTtl: number | undefined;
  return {
    rows, deleted, calls,
    get writtenTtl() { return writtenTtl; },
    async exists(...names: string[]) {
      calls.push('exists');
      if (!online) throw new Error('Offline double');
      return names.filter(name => rows.has(name)).length;
    },
    async eval(lua: string, count: number, ...values: string[]) {
      const names = values.slice(0, count);
      const registry = names.at(-1)!;
      const args = values.slice(count);
      if (lua === registerRun) {
        calls.push('register');
        assert.match(lua, /acl_check_cmd/);
        assert.match(lua, /allowed\("INCR", key\).*allowed\("PEXPIRE", key/);
        assert.match(lua, /allowed\("DEL", key\)/);
        assert.ok(lua.indexOf('acl_check_cmd') < lua.indexOf('redis.call("SET"'));
        if (denyPermission) throw new Error('Offline fixture ACL denial');
        if (names.some(name => rows.has(name))) throw new Error('Offline fixture collision');
        assert.deepEqual(JSON.parse(args[0]), { token: 'run1-token', keys: names.slice(0, -1) });
        rows.set(registry, { value: args[0], ttl: Number(args[1]) });
        if (fault === 'connection') online = false;
        if (fault === 'connection' || fault === 'ack') throw new Error('Offline registration response lost');
        return 'OK';
      }
      if (lua === cleanupRun) {
        calls.push('cleanup');
        if (!online || denyCleanup) throw new Error('Offline cleanup failure');
        if (rows.get(registry)?.value !== args[0]) return 0;
        for (const name of names) {
          if (rows.delete(name)) deleted.push(name);
        }
        return 1;
      }
      calls.push('mutate');
      assert.equal(lua, guardFixtureWrite(reserveLoginAttempt));
      assert.ok(lua.indexOf('redis.call("GET"') < lua.indexOf('pcall(execute)'));
      assert.match(lua, /PTTL", key\) == -1[\s\S]+pcall\("EXPIRE", key, 900\)[\s\S]+call\("DEL", key\)/);
      assert.equal(rows.get(registry)?.value, args.at(-1));
      rows.set(ip, { value: '1' });
      if (fault === 'pexpire' || fault === 'lua') {
        const ipRow = rows.get(ip)!;
        ipRow.ttl = 900_000;
        writtenTtl = ipRow.ttl;
        throw new Error('Offline fixture mutation failed');
      }
      rows.set(account, { value: '1', ttl: 900_000 });
      return [0, 'epoch'];
    },
  };
}

const reserve = (mutate: Parameters<Parameters<typeof withRedisFixture>[4]>[0]) =>
  mutate(reserveLoginAttempt, keys, ['5', '30', '900000', 'epoch']);

describe('Redis fixture ownership and failure cleanup (offline command double)', () => {
  it('registers exact absent keys before the first mutation and proves zero residuals', async () => {
    const redis = fakeRedis();
    assert.deepEqual(await withRedisFixture(redis, owner, keys, 'run1-token', reserve), [0, 'epoch']);
    assert.deepEqual(redis.calls, ['register', 'mutate', 'cleanup', 'exists']);
    assert.equal(redis.rows.size, 0);
  });

  for (const fault of ['pexpire', 'lua'] as const) {
    it(`cleans partial writes after ${fault} fails and models the bounded fallback TTL`, async () => {
      const redis = fakeRedis({ fault });
      await assert.rejects(withRedisFixture(redis, owner, keys, 'run1-token', reserve), /fixture mutation failed/);
      assert.equal(redis.writtenTtl, 900_000);
      assert.deepEqual(redis.deleted, [ip, owner]);
      assert.equal(redis.rows.size, 0);
    });
  }

  it('cleans a registration when the response is lost but cleanup is reachable', async () => {
    const redis = fakeRedis({ fault: 'ack' });
    await assert.rejects(withRedisFixture(redis, owner, keys, 'run1-token', reserve), /response lost/);
    assert.deepEqual(redis.calls, ['register', 'cleanup', 'exists']);
    assert.equal(redis.rows.size, 0);
  });

  it('reports unverified residuals after a connection is lost following registration', async () => {
    const redis = fakeRedis({ fault: 'connection' });
    await assert.rejects(withRedisFixture(redis, owner, keys, 'run1-token', reserve),
      (error: RedisFixtureCleanupError) => error instanceof RedisFixtureCleanupError && error.remaining === undefined);
    assert.deepEqual(redis.calls, ['register', 'cleanup', 'exists']);
    assert.equal(redis.rows.get(owner)?.ttl, 1_800_000);
  });

  it('reports exact residuals if it cannot delete the registered keys', async () => {
    const redis = fakeRedis({ denyCleanup: true, fault: 'pexpire' });
    await assert.rejects(withRedisFixture(redis, owner, keys, 'run1-token', reserve),
      (error: RedisFixtureCleanupError) => error instanceof RedisFixtureCleanupError && error.remaining === 2);
    assert.equal(redis.rows.get(ip)?.ttl, 900_000);
  });

  it('rejects missing command permission before writing', async () => {
    const redis = fakeRedis({ denyPermission: true });
    await assert.rejects(withRedisFixture(redis, owner, keys, 'run1-token', reserve), /fixture ACL denial/);
    assert.deepEqual(redis.calls, ['register', 'cleanup', 'exists']);
    assert.equal(redis.rows.size, 0);
  });

  it('keeps another run and unrelated prefixes intact, including on an exact key collision', async () => {
    const redis = fakeRedis();
    const unrelated = [
      ['fixture:run2:owner', { value: 'different-run' }],
      ['fixture:run2:account', { value: '2' }],
      ['production:counter', { value: '3' }],
    ] as const;
    unrelated.forEach(([key, row]) => redis.rows.set(key, row));
    await withRedisFixture(redis, owner, keys, 'run1-token', reserve);
    assert.deepEqual([...redis.rows], unrelated);

    redis.rows.set(owner, { value: 'different-run' });
    redis.rows.set(account, { value: '4' });
    const before = [...redis.rows];
    await assert.rejects(withRedisFixture(redis, owner, keys, 'run1-token', reserve), RedisFixtureCleanupError);
    assert.deepEqual([...redis.rows], before);
  });

  it('rejects mutations outside the exact manifest', async () => {
    const redis = fakeRedis();
    await assert.rejects(withRedisFixture(redis, owner, keys, 'run1-token', async mutate =>
      mutate(reserveLoginAttempt, ['fixture:run2:ip'], [])), /unregistered key/);
    assert.deepEqual(redis.calls, ['register', 'cleanup', 'exists']);
    assert.equal(redis.rows.size, 0);
  });

  it('rejects a foreign namespace in the initial manifest before any Redis command', async () => {
    const redis = fakeRedis();
    await assert.rejects(withRedisFixture(redis, owner, [...keys, 'fixture:run2:ip'], 'run1-token', reserve),
      /Invalid fixture key list/);
    assert.deepEqual(redis.calls, []);
  });
});
