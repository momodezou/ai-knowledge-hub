import { createHmac, randomUUID } from 'node:crypto';
import { Inject, Logger, Provide } from '@midwayjs/core';
import type { ILogger } from '@midwayjs/logger';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import { LoginRedisError, LoginRedisProvider } from '../infrastructure/redis/login-redis.provider.js';

const accountCounter = `
local aclCheck = redis.acl_check_cmd
assert(aclCheck == nil or type(aclCheck) == "function", "Invalid login ACL helper")
local function requirePermission(...)
  if aclCheck ~= nil then
    local allowed = aclCheck(...)
    assert(type(allowed) == "boolean", "Invalid login ACL result")
    assert(allowed, "Login counter command unavailable")
  end
end

local function isSetOk(reply)
  return type(reply) == "table" and reply.ok == "OK"
end

local function readAccount(key)
  local kind = redis.call("TYPE", key).ok
  if kind == "none" then return { attempts = 0, reservations = {} } end

  local epoch, count, ids
  if kind == "hash" then
    epoch = redis.call("HGET", key, "epoch")
    count = redis.call("HGET", key, "attempts") or "0"
    ids = ""
  else
    assert(kind == "string", "Invalid account login counter type")
    epoch, count, ids = string.match(redis.call("GET", key), "^v2:([%w_-]+):(%d+):(.*)$")
  end
  local attempts = tonumber(count)
  assert(type(epoch) == "string" and string.match(epoch, "^[%w_-]+$"), "Invalid account login counter epoch")
  assert(attempts and attempts >= 0 and attempts % 1 == 0, "Invalid account login counter")
  local reservations = {}
  local seen = {}
  for id in string.gmatch(ids, "[%w_-]+") do
    assert(not seen[id], "Duplicate login reservation ID")
    seen[id] = true
    reservations[#reservations + 1] = id
  end
  assert(table.concat(reservations, ",") == ids and #reservations <= attempts, "Invalid login reservation list")
  return { epoch = epoch, attempts = attempts, reservations = reservations }
end

local function encodeAccount(state)
  return "v2:" .. state.epoch .. ":" .. state.attempts .. ":" .. table.concat(state.reservations, ",")
end

local function updateCounter(key, value)
  assert(isSetOk(redis.call("SET", key, value, "XX", "KEEPTTL")), "Could not update login counter")
end
`;

// Count the IP attempt first and reserve a cancellable account slot before running Argon2.
export const reserveLoginAttempt = `
${accountCounter}
local account, source, staging = KEYS[1], KEYS[2], KEYS[3]
local accountLimit, ipLimit, window = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
local reservation = ARGV[4]
assert(account and source and staging and staging ~= account and staging ~= source and account ~= source, "Invalid login counter keys")
assert(window and window > 0 and window % 1 == 0, "Invalid login counter window")
assert(accountLimit and accountLimit > 0 and accountLimit % 1 == 0
   and ipLimit and ipLimit > 0 and ipLimit % 1 == 0, "Invalid login counter limits")
assert(type(reservation) == "string" and string.match(reservation, "^[%w_-]+$"), "Invalid login reservation ID")

local function preflightCounter(key, ttl, value)
  if ttl == -2 then
    requirePermission("SET", staging, value, "PX", window, "NX")
    requirePermission("RENAMENX", staging, key)
  else
    requirePermission("SET", key, value, "XX", "KEEPTTL")
  end
end

local function retryAfter(ttl)
  return {math.max(1, math.ceil(ttl / 1000))}
end

local function hasBoundedTtl(ttl)
  return type(ttl) == "number" and ttl >= 0 and ttl <= window
end

-- Recover persistent counters left by older versions without replacing their value or epoch.
local function repairLegacyTtl(key, ttl)
  if ttl ~= -1 then return ttl end
  assert(redis.call("PEXPIRE", key, window) == 1, "Could not expire legacy login counter")
  local repaired = redis.call("PTTL", key)
  assert(hasBoundedTtl(repaired), "Invalid legacy login counter TTL")
  return repaired
end

local function cleanupStaging()
  if redis.pcall("DEL", staging) == 1 then return "" end
  local ttl = redis.pcall("PTTL", staging)
  if ttl ~= -2 and not hasBoundedTtl(ttl) then
    -- Acknowledgment of SET PX or PEXPIRE does not prove expiry. Read back even if compensation fails.
    redis.pcall("PEXPIRE", staging, window)
    ttl = redis.pcall("PTTL", staging)
  end
  if ttl == -2 then return "" end
  if hasBoundedTtl(ttl) then return "[login staging retained] " end
  return "[login staging ttl unverified] "
end

local function writeCounter(key, ttl, value)
  if ttl ~= -2 then
    updateCounter(key, value)
    return
  end

  -- Creation and expiry are one write. Cleanup is safe to attempt only after NX succeeds.
  assert(isSetOk(redis.call("SET", staging, value, "PX", window, "NX")), "Could not stage login counter")
  local stagedTtl = redis.pcall("PTTL", staging)
  local validTtl = hasBoundedTtl(stagedTtl) and stagedTtl > 0
  local published = validTtl and redis.pcall("RENAMENX", staging, key)
  if published == 1 then return end

  local failure = validTtl and published or stagedTtl
  local reason = type(failure) == "table" and failure.err or "Could not publish login counter"
  error(cleanupStaging() .. reason)
end

local ipCount = redis.call("GET", source)
local ip = tonumber(ipCount or "0")
assert(ip and ip >= 0 and ip % 1 == 0, "Invalid IP login counter")
local ipTtl = redis.call("PTTL", source)
assert((ipTtl == -2) == (not ipCount), "Inconsistent IP login counter")
if ipTtl == -1 then requirePermission("PEXPIRE", source, window) end
if ip >= ipLimit then
  return retryAfter(repairLegacyTtl(source, ipTtl))
end

local accountTtl = redis.call("PTTL", account)
local state = readAccount(account)
assert((accountTtl == -2) == (state.epoch == nil), "Inconsistent account login counter")
if accountTtl == -1 then requirePermission("PEXPIRE", account, window) end

local ipValue, accountValue = tostring(ip + 1), nil
preflightCounter(source, ipTtl, ipValue)
if state.attempts < accountLimit then
  for _, id in ipairs(state.reservations) do
    assert(id ~= reservation, "Duplicate login reservation ID")
  end
  state.epoch = state.epoch or reservation
  state.attempts = state.attempts + 1
  state.reservations[#state.reservations + 1] = reservation
  accountValue = encodeAccount(state)
  preflightCounter(account, accountTtl, accountValue)
end
if ipTtl == -2 or (accountValue ~= nil and accountTtl == -2) then
  assert(redis.call("EXISTS", staging) == 0, "Login counter staging key already exists")
  requirePermission("DEL", staging)
end

repairLegacyTtl(source, ipTtl)
accountTtl = repairLegacyTtl(account, accountTtl)
writeCounter(source, ipTtl, ipValue)
if not accountValue then return retryAfter(accountTtl) end
writeCounter(account, accountTtl, accountValue)
return {0, state.epoch}
`;

export const releaseLoginAttempt = `
${accountCounter}
local key = KEYS[1]
local state = readAccount(key)
if state.epoch ~= ARGV[1] then return 0 end
for index, id in ipairs(state.reservations) do
  if id == ARGV[2] then
    assert(redis.call("PTTL", key) >= 0, "Invalid login counter TTL")
    table.remove(state.reservations, index)
    state.attempts = state.attempts - 1
    local value = encodeAccount(state)
    requirePermission("SET", key, value, "XX", "KEEPTTL")
    updateCounter(key, value)
    return state.attempts
  end
end
return 0
`;

interface LoginAttempt {
  accountKey: string;
  epoch: string;
  reservationId: string;
}

export function requireLoginRateLimitKey() {
  if (!appEnv.loginRateLimitKey) {
    throw new ApiError('RATE_LIMITER_UNAVAILABLE');
  }
  return appEnv.loginRateLimitKey;
}

function makeKey(dimension: 'account' | 'ip', identifier: string): string {
  const digest = createHmac('sha256', requireLoginRateLimitKey())
    .update('login-limit:v1\0').update(dimension).update('\0').update(identifier).digest('hex');
  return 'akh:{login}:v1:' + dimension + ':' + digest;
}

@Provide()
export class LoginRateLimiter {
  @Inject()
  redis!: LoginRedisProvider;

  @Logger()
  logger?: Pick<ILogger, 'warn'>;

  async reserve(email: string, ip: string): Promise<LoginAttempt> {
    let accountKey: string;
    let ipKey: string;
    try {
      accountKey = makeKey('account', email);
      ipKey = makeKey('ip', ip);
    } catch {
      throw this.unavailable('reserve', 'configuration');
    }
    const reservationId = randomUUID();
    const result = await this.run('reserve', reserveLoginAttempt, [accountKey, ipKey, 'akh:{login}:v1:staging:' + reservationId], [
      String(appEnv.loginAccountLimit), String(appEnv.loginIpLimit), String(appEnv.loginWindowSeconds * 1000), reservationId,
    ]);
    if (!Array.isArray(result) || !Number.isSafeInteger(result[0]) || result[0] < 0) {
      throw this.unavailable('reserve', 'invalid_reply');
    }
    const [retryAfter, epoch] = result;
    if (retryAfter > 0) {
      if (result.length !== 1) throw this.unavailable('reserve', 'invalid_reply');
      throw new ApiError('RATE_LIMITED', [], retryAfter);
    }
    if (result.length !== 2 || typeof epoch !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(epoch)) {
      throw this.unavailable('reserve', 'invalid_reply');
    }
    return { accountKey, epoch, reservationId };
  }

  async release(attempt: LoginAttempt): Promise<void> {
    const result = await this.run('release', releaseLoginAttempt, [attempt.accountKey], [attempt.epoch, attempt.reservationId]);
    if (typeof result !== 'number' || !Number.isSafeInteger(result) || result < 0) {
      throw this.unavailable('release', 'invalid_reply');
    }
  }

  private async run(operation: 'reserve' | 'release', script: string, keys: string[], args: string[]): Promise<unknown> {
    try {
      return await this.redis.eval(script, keys, args);
    } catch (error) {
      const failure = error instanceof LoginRedisError ? error : undefined;
      throw this.unavailable(operation, failure?.category ?? 'unavailable', failure?.stagingRetained);
    }
  }

  private unavailable(
    operation: 'reserve' | 'release', category: LoginRedisError['category'] | 'invalid_reply' | 'configuration',
    stagingRetained = false,
  ): ApiError {
    this.logger?.warn('Login rate limiter failed %j', { operation, category, stagingRetained });
    return new ApiError('RATE_LIMITER_UNAVAILABLE');
  }
}
