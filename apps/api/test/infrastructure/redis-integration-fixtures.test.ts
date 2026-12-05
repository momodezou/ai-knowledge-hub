import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { describe, it } from 'mocha';
import {
  cleanupRun, guardFixtureWrite, RedisFixtureCleanupError, registerRun, withRedisFixture,
} from '../../scripts/redis-integration-fixtures.js';
import { reserveLoginAttempt } from '../../src/service/login-rate-limiter.js';

const prefix = 'akh:{redis-test-3627f0ef-1cb6-49e8-982c-c2bc07960dcf}:';
const foreignPrefix = 'akh:{redis-fault-8f583476-3863-48c2-8179-435d82cab173}:';
const owner = prefix + 'owned';
const account = prefix + 'account';
const ip = prefix + 'ip';
const keys = [account, ip];
const { lauxlib, lualib, lua, to_luastring } = createRequire(import.meta.url)('fengari');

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
        assert.match(lua, /if allowed ~= nil then/);
        assert.match(lua, /allowed\("DEL", unpack\(KEYS\)\)/);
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
  it('registers only a TTL-bound ownership key when the Lua ACL helper is absent', () => {
    const state = lauxlib.luaL_newstate();
    try {
      lualib.luaL_openlibs(state);
      const result = lauxlib.luaL_dostring(state, to_luastring(`
        local unpack = table.unpack
        local KEYS = {"count", "owner"}
        local ARGV = {"manifest", "1800000"}
        local writes, existing, ownerTtl = 0, 1, 1800000
        local redis = {
          call = function(command, key, value, px, ttl, nx)
            if command == "EXISTS" then return existing end
            if command == "PTTL" then assert(key == "owner") return ownerTtl end
            assert(command == "SET" and key == "owner" and value == "manifest")
            assert(px == "PX" and ttl == "1800000" and nx == "NX")
            writes = writes + 1
            return { ok = "OK" }
          end,
          error_reply = function(message) return message end,
        }
        local function register()
          ${registerRun}
        end
        assert(register() == "Fixture key already exists" and writes == 0)
        existing = 0
        assert(register().ok == "OK" and writes == 1)
        redis.acl_check_cmd = function() return false end
        assert(register() == "Fixture ownership command unavailable" and writes == 1)
        redis.acl_check_cmd = nil
        ownerTtl = -1
        assert(register() == "Fixture ownership expiry could not be verified" and writes == 2)
      `));
      assert.equal(result, lua.LUA_OK, result === lua.LUA_OK ? undefined : lua.lua_tojsstring(state, -1));
    } finally {
      lua.lua_close(state);
    }
  });

  it('repairs or removes a permanent counter and still rejects the fixture result', () => {
    const state = lauxlib.luaL_newstate();
    try {
      lualib.luaL_openlibs(state);
      const result = lauxlib.luaL_dostring(state, to_luastring(`
        local KEYS = {"count", "owner"}
        local ARGV = {"manifest"}
        local ttl, confirmed, repairedTtl, deleteCount
        local redis = {
          call = function(command, key)
            assert(command == "GET" and key == "owner")
            return "manifest"
          end,
          pcall = function(command, key, seconds)
            assert(key == "count")
            if command == "PTTL" then return ttl end
            if command == "EXPIRE" then
              assert(seconds == 900)
              ttl = repairedTtl
              return confirmed
            end
            assert(command == "DEL")
            deleteCount = deleteCount + 1
            ttl = -2
            return 1
          end,
          error_reply = function(message) return message end,
        }
        local function guard()
          ${guardFixtureWrite('return {0, "epoch"}')}
        end
        ttl, confirmed, repairedTtl, deleteCount = -1, 1, 900000, 0
        assert(guard() == "Fixture counter expiry failed verification" and ttl == 900000 and deleteCount == 0)
        -- EXPIRE acknowledges the command but the read-back still shows a permanent key.
        ttl, repairedTtl = -1, -1
        assert(guard() == "Fixture counter expiry failed verification" and ttl == -2 and deleteCount == 1)
        ttl, confirmed, repairedTtl = -1, {err = "NOPERM"}, -1
        assert(guard() == "Fixture counter expiry failed verification" and ttl == -2 and deleteCount == 2)
        ttl = 60000
        assert(guard()[1] == 0)
      `));
      assert.equal(result, lua.LUA_OK, result === lua.LUA_OK ? undefined : lua.lua_tojsstring(state, -1));
    } finally {
      lua.lua_close(state);
    }
  });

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
      [foreignPrefix + 'owned', { value: 'different-run' }],
      [foreignPrefix + 'account', { value: '2' }],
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
      mutate(reserveLoginAttempt, [foreignPrefix + 'ip'], [])), /unregistered key/);
    assert.deepEqual(redis.calls, ['register', 'cleanup', 'exists']);
    assert.equal(redis.rows.size, 0);
  });

  it('rejects a foreign namespace in the initial manifest before any Redis command', async () => {
    const redis = fakeRedis();
    await assert.rejects(withRedisFixture(redis, owner, [...keys, foreignPrefix + 'ip'], 'run1-token', reserve),
      /Invalid fixture key list/);
    assert.deepEqual(redis.calls, []);
  });

  it('rejects a production login namespace even when every key shares the same prefix', async () => {
    const redis = fakeRedis();
    await assert.rejects(withRedisFixture(redis, 'akh:{login}:v1:owned', ['akh:{login}:v1:ip:x'], 'run1-token', reserve),
      /Invalid fixture key list/);
    assert.deepEqual(redis.calls, []);
  });
});
