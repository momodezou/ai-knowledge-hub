import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { describe, it } from 'mocha';
import { releaseLoginAttempt, reserveLoginAttempt } from '../../src/service/login-rate-limiter.js';

const { lauxlib, lualib, lua, to_luastring } = createRequire(import.meta.url)('fengari');
const fixture = readFileSync(new URL('./login-redis-fixture.lua', import.meta.url), 'utf8');

function verify(body: string): void {
  const state = lauxlib.luaL_newstate();
  try {
    lualib.luaL_openlibs(state);
    const status = lauxlib.luaL_dostring(state, to_luastring(`
      ${fixture}
      local function reserve()
        ${reserveLoginAttempt}
      end
      local function release()
        ${releaseLoginAttempt}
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
  it('preserves fixed TTLs, thresholds, IP charging, release and epoch fences', () => verify(`
    assert(reserve()[2] == "epoch")
    assert(keys.source.ttl == 900000 and keys.account.ttl == 900000 and not keys.stage)
    keys.source.ttl, keys.account.ttl = 40000, 50000
    ARGV[4] = "unused epoch"
    assert(reserve()[2] == "epoch")
    assert(keys.source.ttl == 40000 and keys.account.ttl == 50000)
    for i = 3, 5 do assert(reserve()[1] == 0) end
    assert(reserve()[1] == 50)
    assert(keys.source.value == "6" and keys.account.hash.attempts == "5")
    ARGV[1] = "stale epoch"
    assert(release() == 0)
    ARGV[1] = "epoch"
    assert(release() == 4 and keys.source.value == "6")
    keys.source.value = "30"
    ARGV[1] = "5"
    assert(reserve()[1] == 40 and keys.source.value == "30")
  `));

  for (const [name, fault] of [
    ['zero', 'function() return 0 end'],
    ['unexpected numeric reply', 'function() return 2 end'],
    ['string reply', 'function() return "1" end'],
    ['command error', 'commandFails'],
    ['success without an actual TTL', 'function() return 1 end'],
  ]) {
    for (const dimension of ['IP', 'account']) {
      it(`compensates ${dimension} initialization on PEXPIRE ${name}`, () => verify(`
        faults["PEXPIRE:stage"] = function()
          if keys.stage.${dimension === 'IP' ? 'value' : 'hash'} then return (${fault})() end
        end
        local ok, why = pcall(reserve)
        assert(not ok and string.find(why, "Could not publish login counter", 1, true))
        assert(not keys.stage and not keys.account)
        ${dimension === 'IP' ? 'assert(not keys.source)' : 'assert(keys.source.value == "1" and keys.source.ttl == 900000)'}
      `));
    }
  }

  it('checks all planned write permissions before either counter is changed', () => verify(`
    denied["HSET:stage"] = true
    assert(not pcall(reserve) and #writes == 0 and not next(keys))
    denied["HSET:stage"] = nil
    denied["DEL:stage"] = true
    assert(not pcall(reserve) and #writes == 0 and not next(keys))
  `));

  it('bounds the staged key with a fallback TTL if DEL errors or falsely reports no deletion', () => verify(`
    faults["PEXPIRE:stage"] = commandFails
    faults["DEL:stage"] = commandFails
    assert(not pcall(reserve))
    assert(keys.stage.ttl == 900000 and not keys.source and not keys.account)
    KEYS[3] = "second-stage"
    faults["PEXPIRE:second-stage"] = commandFails
    faults["DEL:second-stage"] = function() return 0 end
    assert(not pcall(reserve))
    assert(keys["second-stage"].ttl == 900000 and not keys.source and not keys.account)
  `));

  it('isolates a residual when both compensation commands fail and the next request can proceed', () => verify(`
    faults["PEXPIRE:stage"] = commandFails
    faults["DEL:stage"] = commandFails
    faults["EXPIRE:stage"] = commandFails
    local ok, why = pcall(reserve)
    assert(not ok and string.find(why, "Login counter staging cleanup failed", 1, true))
    assert(keys.stage and not keys.stage.ttl and not keys.source and not keys.account)
    local residue = keys.stage
    KEYS[3] = "another-stage"
    assert(reserve()[1] == 0 and keys.source.value == "1" and keys.account.hash.attempts == "1")
    assert(keys.stage == residue and keys.stage.value == "1")
  `));

  it('preserves preexisting staging keys and compensates a failed publish', () => verify(`
    keys.stage = { value = "unrelated", ttl = 12345 }
    assert(not pcall(reserve) and #writes == 0 and keys.stage.value == "unrelated")
    local unrelated = keys.stage
    KEYS[3] = "owned-stage"
    faults["RENAMENX:owned-stage"] = function() return 0 end
    assert(not pcall(reserve) and not keys["owned-stage"] and not keys.source)
    assert(keys.stage == unrelated)
  `));

  it('bounds legacy persistent counters without deleting them or resetting their counts', () => verify(`
    keys.source = { value = "30" }
    local legacySource = keys.source
    assert(reserve()[1] == 900 and keys.source == legacySource and keys.source.ttl == 900000)
    keys.source.value = "0"
    keys.account = { hash = { attempts = "5", epoch = "legacy" } }
    local legacyAccount = keys.account
    assert(reserve()[1] == 900)
    assert(keys.source.value == "1" and keys.account == legacyAccount)
    assert(keys.account.hash.attempts == "5" and keys.account.hash.epoch == "legacy" and keys.account.ttl == 900000)
  `));

  it('reports failure without deleting or incrementing an existing counter when legacy TTL repair fails', () => verify(`
    keys.source = { value = "3", ttl = 12000 }
    keys.account = { hash = { attempts = "5", epoch = "legacy" } }
    faults["PEXPIRE:account"] = commandFails
    local existing = keys.account
    assert(not pcall(reserve))
    assert(keys.source.value == "3" and keys.account == existing and not keys.account.ttl)
    assert(#writes == 1 and writes[1] == "PEXPIRE:account")
  `));

  it('handles a counter write command failure without publishing either new window', () => verify(`
    faults["INCR:stage"] = commandFails
    assert(not pcall(reserve) and not next(keys))
  `));

  it('fails before writing when the Redis Lua ACL helper is unavailable', () => verify(`
    redis.acl_check_cmd = nil
    assert(not pcall(reserve) and #writes == 0 and not next(keys))
  `));

  it('keeps the existing TTL when publication and deletion fail after the TTL was established', () => verify(`
    faults["RENAMENX:stage"] = commandFails
    faults["DEL:stage"] = commandFails
    assert(not pcall(reserve) and keys.stage.ttl == 900000 and not keys.source and not keys.account)
    for _, write in ipairs(writes) do assert(write ~= "EXPIRE:stage") end
  `));
});
