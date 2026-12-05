import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'mocha';
import { guardFixtureWrite } from '../../scripts/redis-integration-fixtures.js';
import {
  assertFaultInjection, assertTtlFaultInjection, buildFaultScript, buildTtlFaultScript,
} from '../../scripts/test-redis-rate-limiter-faults.js';
import { releaseLoginAttempt, reserveLoginAttempt } from '../../src/service/login-rate-limiter.js';

const { lauxlib, lualib, lua, to_luastring } = createRequire(import.meta.url)('fengari');
const fixture = readFileSync(new URL('./login-redis-fixture.lua', import.meta.url), 'utf8');

function verify(body: string, reserveScript = reserveLoginAttempt): void {
  const state = lauxlib.luaL_newstate();
  try {
    lualib.luaL_openlibs(state);
    const status = lauxlib.luaL_dostring(state, to_luastring(`
      ${fixture}
      local function reserve()
        ${reserveScript}
      end
      local function release()
        ${releaseLoginAttempt}
      end
      local function reserveId(id)
        ARGV[4] = id
        return reserve()
      end
      local function releaseId(epoch, id)
        local previous = ARGV
        ARGV = {epoch, id}
        local ok, result = pcall(release)
        ARGV = previous
        if not ok then error(result) end
        return result
      end
      local function assertBounded()
        for _, entry in pairs(keys) do
          assert(entry.ttl and entry.ttl > 0 and entry.ttl <= 900000)
        end
      end
      ${body}
    `));
    if (status !== lua.LUA_OK) {
      assert.fail(lua.lua_tojsstring(state, -1));
    }
  } finally {
    lua.lua_close(state);
  }
}

describe('Production login rate Lua (offline Redis command faults)', () => {
  for (const acl of ['present', 'missing'] as const) {
    it(`preserves thresholds, fixed windows and release with ACL ${acl}`, () => verify(`
      ${acl === 'missing' ? 'redis.acl_check_cmd = nil' : ''}
      local rename = redis.pcall
      local stages = 0
      redis.pcall = function(command, key, ...)
        if command == "RENAMENX" then
          assert(keys.stage.ttl == 900000)
          stages = stages + 1
        end
        return rename(command, key, ...)
      end
      assert(reserveId("first")[2] == "first")
      assert(stages == 2 and not keys.stage)
      assertBounded()
      keys.source.ttl, keys.account.ttl = 40000, 50000
      for i = 2, 5 do assert(reserveId("request-" .. i)[2] == "first") end
      assert(reserveId("limited")[1] == 50)
      assert(keys.source.value == "6" and keys.source.ttl == 40000 and keys.account.ttl == 50000)
      assert(releaseId("other-epoch", "first") == 0)
      assert(releaseId("first", "first") == 4 and keys.account.ttl == 50000)
      local value = keys.account.value
      assert(releaseId("first", "first") == 0 and keys.account.value == value)
      assert(releaseId("first", "request-2") == 3 and keys.source.value == "6")
      keys.account = nil
      assert(reserveId("next-window")[2] == "next-window")
      assert(releaseId("first", "request-3") == 0 and keys.account.value == "v2:next-window:1:next-window")
      keys.source.value = "30"
      assert(reserveId("ip-limited")[1] == 40 and keys.source.value == "30")
    `));
  }

  const accountTargetDenial = `
    denied["RENAMENX-target:account"] = true
    assert(redis.acl_check_cmd("RENAMENX", "stage", "source"))
    assert(not redis.acl_check_cmd("RENAMENX", "stage", "account"))
    local ok, failure = pcall(reserve)
    assert(not ok and #writes == 0 and not next(keys), "account target denial must precede all writes")
    assert(string.find(failure, "Login counter command unavailable", 1, true))
  `;

  it('preflights the account publication target before charging an allowed IP', () => verify(accountTargetDenial));

  it('fails the account target regression if the production script omits its preflight', () => {
    const withoutAccountPreflight = reserveLoginAttempt.replace('  preflightCounter(account, accountTtl, accountValue)\n', '');
    assert.notEqual(withoutAccountPreflight, reserveLoginAttempt);
    assert.throws(() => verify(accountTargetDenial, withoutAccountPreflight), /account target denial must precede all writes/);
  });

  it('preflights staging cleanup before charging the IP', () => verify(`
    denied["DEL:stage"] = true
    assert(not pcall(reserve) and #writes == 0 and not next(keys))
  `));

  it('fails closed if the ACL helper or its return value has an invalid type', () => verify(`
    redis.acl_check_cmd = 42
    assert(not pcall(reserve) and #writes == 0)
    redis.acl_check_cmd = function() return "true" end
    assert(not pcall(reserve) and #writes == 0)
  `));

  it('preserves the epoch, count and TTL when admitting an account with a legacy hash', () => verify(`
    keys.source = { value = "3", ttl = 12000 }
    keys.account = { hash = { attempts = "3", epoch = "legacy" }, ttl = 23000 }
    assert(reserveId("new-reservation")[2] == "legacy")
    assert(keys.account.value == "v2:legacy:4:new-reservation" and keys.account.ttl == 23000)
    assert(releaseId("legacy", "unknown") == 0)
    assert(releaseId("legacy", "new-reservation") == 3 and keys.account.ttl == 23000)
    assert(keys.source.value == "4" and keys.source.ttl == 12000)
  `));

  it('repairs persistent legacy keys and leaves an exhausted account at its limit', () => verify(`
    redis.acl_check_cmd = nil
    keys.source = { value = "30" }
    assert(reserve()[1] == 900 and keys.source.ttl == 900000)
    keys.source.value = "0"
    keys.account = { hash = { attempts = "5", epoch = "legacy" } }
    assert(reserve()[1] == 900)
    assert(keys.source.value == "1" and keys.account.hash.attempts == "5" and keys.account.ttl == 900000)
    assertBounded()
  `));

  for (const key of ['source', 'account'] as const) {
    it(`does not increment counters when PEXPIRE fails for a persistent ${key}`, () => verify(`
      redis.acl_check_cmd = nil
      keys.source = { value = "3", ttl = 12000 }
      keys.account = { hash = { attempts = "2", epoch = "legacy" }, ttl = 23000 }
      keys.${key}.ttl = nil
      denied["PEXPIRE:${key}"] = true
      local ok, failure = pcall(reserve)
      assert(not ok and string.find(failure, "NOPERM", 1, true))
      assert(keys.source.value == "3" and keys.account.hash.attempts == "2" and not keys.stage)
    `));

    it(`fails closed when SET denies staging the ${key} counter`, () => verify(`
      redis.acl_check_cmd = nil
      faults["SET:stage"] = function(value)
        if (value == "1") == ("${key}" == "source") then error("NOPERM") end
      end
      assert(not pcall(reserve) and not keys.account and not keys.stage)
      ${key === 'account' ? 'assert(keys.source.value == "1")' : 'assert(not keys.source)'}
      assertBounded()
    `));

    it(`retains only a bounded stage when RENAMENX of ${key} and DEL are denied`, () => verify(`
      redis.acl_check_cmd = nil
      denied["DEL:stage"] = true
      faults["RENAMENX:stage"] = function(destination)
        if destination == "${key}" then error("NOPERM") end
      end
      local ok, failure = pcall(reserve)
      assert(not ok and string.find(failure, "NOPERM", 1, true))
      assert(string.find(failure, "[login staging retained]", 1, true))
      assert(not keys.account and keys.stage and keys.stage.ttl == 900000)
      ${key === 'account' ? 'assert(keys.source.value == "1")' : 'assert(not keys.source)'}
      for _, command in ipairs(writes) do assert(command ~= "PEXPIRE:stage") end
      assertBounded()
      local residue = keys.stage
      KEYS[3] = "next-stage"
      assert(reserveId("new-request")[1] == 0 and keys.stage == residue)
    `));
  }

  it('discards only its own stage when publication fails or TTL cannot be verified', () => verify(`
    redis.acl_check_cmd = nil
    keys.stage = { value = "unrelated", ttl = 12345 }
    local unrelated = keys.stage
    assert(not pcall(reserve) and #writes == 0 and keys.stage == unrelated)
    KEYS[3] = "owned-stage"
    faults["RENAMENX:owned-stage"] = function() return 0 end
    assert(not pcall(reserve) and not keys["owned-stage"] and not keys.source)
    faults["PTTL:owned-stage"] = commandFails
    assert(not pcall(reserve) and not keys["owned-stage"] and keys.stage == unrelated)
  `));

  const acknowledgedSetWithoutTtl = `
    redis.acl_check_cmd = nil
    local invalidStage = false
    local function makePersistentStage(value, expiry, ttl, condition)
      assert(expiry == "PX" and ttl == 900000 and condition == "NX" and not keys.stage)
      invalidStage = true
      keys.stage = { value = value }
      return { ok = "OK" }
    end
    local reads, expiryAttempts = 0, 0
    local execute = redis.pcall
    redis.pcall = function(command, key, ...)
      if key == "stage" and invalidStage then
        if command == "PTTL" then reads = reads + 1 end
        if command == "PEXPIRE" then expiryAttempts = expiryAttempts + 1 end
        assert(command ~= "RENAMENX", "a stage with unverified TTL must never be published")
      end
      return execute(command, key, ...)
    end
  `;

  it('deletes a stage with PTTL -1 when DEL is available without needing compensation', () => verify(`
    ${acknowledgedSetWithoutTtl}
    faults["SET:stage"] = makePersistentStage
    local ok, failure = pcall(reserve)
    assert(not ok and string.find(failure, "Could not publish login counter", 1, true))
    assert(not string.find(failure, "[login staging", 1, true))
    assert(reads == 1 and expiryAttempts == 0 and not next(keys))
  `));

  for (const target of ['IP', 'account'] as const) {
    it(`bounds the unpublished ${target} stage with PEXPIRE when SET PX lacks expiry and DEL is denied`, () => verify(`
      ${acknowledgedSetWithoutTtl}
      faults["SET:stage"] = function(...)
        if ${target === 'IP' ? 'not keys.source' : 'keys.source'} then return makePersistentStage(...) end
      end
      denied["DEL:stage"] = true
      local ok, failure = pcall(reserve)
      assert(not ok and string.find(failure, "[login staging retained]", 1, true))
      assert(reads == 3 and expiryAttempts == 1 and keys.stage.ttl == 900000 and not keys.account)
      ${target === 'IP' ? 'assert(not keys.source)' : 'assert(keys.source.value == "1" and keys.source.ttl == 900000)'}
    `));
  }

  for (const [scenario, inject, expectedTtl] of [
    ['PEXPIRE is denied', 'denied["PEXPIRE:stage"] = true', 'nil'],
    ['PEXPIRE reports success without setting expiry', 'faults["PEXPIRE:stage"] = function() return 1 end', 'nil'],
    ['final PTTL fails', 'faults["PTTL:stage"] = function() if reads == 3 then commandFails() end end', '900000'],
    ['final PTTL exceeds the window', 'faults["PTTL:stage"] = function() if reads == 3 then return 900001 end end', '900000'],
  ] as const) {
    it(`reports an unverified stage instead of bounded retention when ${scenario}`, () => verify(`
      ${acknowledgedSetWithoutTtl}
      faults["SET:stage"] = makePersistentStage
      denied["DEL:stage"] = true
      ${inject}
      local ok, failure = pcall(reserve)
      assert(not ok and string.find(failure, "[login staging ttl unverified]", 1, true))
      assert(not string.find(failure, "[login staging retained]", 1, true))
      assert(reads == 3 and expiryAttempts == 1 and keys.stage.ttl == ${expectedTtl})
      assert(not keys.source and not keys.account)
    `));
  }

  it('keeps the IP charge if the bounded account update fails and can release once after recovery', () => verify(`
    redis.acl_check_cmd = nil
    assert(reserveId("first")[1] == 0)
    local prior = keys.account
    denied["SET:account"] = true
    assert(not pcall(reserveId, "second") and keys.account == prior and not keys.stage)
    assert(keys.source.value == "2")
    assert(not pcall(releaseId, "first", "first") and keys.account == prior)
    denied["SET:account"] = nil
    assert(releaseId("first", "first") == 0 and keys.account.value == "v2:first:0:")
    assertBounded()
  `));

  it('cannot recreate an expired IP key or charge an account after an IP update failure', () => verify(`
    redis.acl_check_cmd = nil
    assert(reserveId("first")[1] == 0)
    local prior = keys.account
    denied["SET:source"] = true
    assert(not pcall(reserveId, "second") and keys.account == prior and keys.source.value == "1")
    denied["SET:source"] = nil
    faults["SET:source"] = function() keys.source = nil end
    assert(not pcall(reserveId, "third") and keys.account == prior and not keys.source)
    assertBounded()
  `));
});

describe('Development Redis fault markers (offline production Lua)', () => {
  const fault = { target: 'ip', publishReply: '0', denyCleanup: true } as const;
  const instrumented = buildFaultScript(reserveLoginAttempt, fault);

  it('observes both expected calls and a bounded residual', () => verify(`
    redis.error_reply = function(message) return { err = message } end
    local result = reserve()
    assert(result[1] == 0 and result[2] == 1 and result[3] == 1)
    assert(keys.stage.ttl == 900000 and not keys.source and not keys.account)
  `, instrumented));

  it('leaves both markers unset if SET fails before the injected publish fault', () => verify(`
    redis.error_reply = function(message) return { err = message } end
    denied["SET:stage"] = true
    local result = reserve()
    assert(result[1] == 0 and result[2] == 0 and result[3] == 0)
    assert(not next(keys))
  `, instrumented));

  it('rejects an early failure or a missing cleanup call at the integration assertion', () => {
    assert.throws(() => assertFaultInjection([0, 0, 0]), /Did not inject the expected RENAMENX fault/);
    assert.throws(() => assertFaultInjection([0, 1, 0]), /Did not attempt DEL/);
    assert.throws(() => assertFaultInjection([1, 1, 1]), /Expected the fault-injected reservation to fail/);
    assert.doesNotThrow(() => assertFaultInjection([0, 1, 1]));
  });

  for (const denyExpiry of [false, true]) {
    it(`records TTL compensation and final verification with PEXPIRE ${denyExpiry ? 'denied' : 'allowed'}`, () => {
      verify(`
        redis.acl_check_cmd = nil
        redis.error_reply = function(message) return { err = message } end
        KEYS[4], ARGV[5] = "owner", "manifest"
        keys.owner = { value = "manifest", ttl = 1800000 }
        local result = reserve()
        assert(table.concat(result, ",") == "${denyExpiry ? '0,1,3,1,-1,-1' : '0,1,3,1,1,1'}")
        assert(keys.stage.ttl == ${denyExpiry ? 60000 : 900000} and not keys.source and not keys.account)
      `, guardFixtureWrite(buildTtlFaultScript(reserveLoginAttempt, denyExpiry)));
    });
  }

  it('rejects missing TTL fault markers and an incorrect staging classification', () => {
    assert.throws(() => assertTtlFaultInjection([0, 0, 0, 0, 0, 0], false), /compensation result/);
    assert.throws(() => assertTtlFaultInjection([0, 1, 2, 1, 1, 1], false), /compensation result/);
    assert.throws(() => assertTtlFaultInjection([0, 1, 3, 1, -1, 1], true), /compensation result/);
    assert.doesNotThrow(() => assertTtlFaultInjection([0, 1, 3, 1, -1, -1], true));
    assert.doesNotThrow(() => assertTtlFaultInjection([0, 1, 3, 1, 1, 1], false));
  });
});
