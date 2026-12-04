import { createHmac, randomUUID } from 'node:crypto';
import { Inject, Provide } from '@midwayjs/core';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import { LoginRedisProvider } from '../infrastructure/redis/login-redis.provider.js';

// Count all admitted IP attempts and reserve an account slot before running Argon2.
// Account reservations are kept on credential failure and released on success or app failure.
export const reserveLoginAttempt = `
local account, source, staging = KEYS[1], KEYS[2], KEYS[3]
local accountLimit, ipLimit, window = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3])
assert(staging and staging ~= account and staging ~= source and account ~= source, "Invalid login counter keys")
assert(window and window > 0 and window % 1 == 0, "Invalid login counter window")
local fallbackSeconds = math.max(1, math.floor(window / 1000))

local function requirePermission(...)
  assert(redis.acl_check_cmd(...), "Login counter command unavailable")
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

local function rejectStagedCounter()
  redis.pcall("DEL", staging)
  local ttl = redis.pcall("PTTL", staging)
  if ttl ~= -2 and not hasBoundedTtl(ttl) then
    redis.pcall("EXPIRE", staging, fallbackSeconds)
    ttl = redis.pcall("PTTL", staging)
    if ttl ~= -2 and not hasBoundedTtl(ttl) then
      error("Login counter staging cleanup failed")
    end
  end
  error("Could not publish login counter")
end

local function publishCounter(key, expected, command, ...)
  -- Redis runs the script without interleaving. Only this call can own a key created here.
  assert(redis.call("EXISTS", staging) == 0, "Login counter staging key already exists")
  if redis.pcall(command, staging, ...) ~= expected or redis.pcall("PEXPIRE", staging, window) ~= 1 then
    rejectStagedCounter()
  end
  local ttl = redis.pcall("PTTL", staging)
  if not hasBoundedTtl(ttl) or ttl == 0 or redis.pcall("RENAMENX", staging, key) ~= 1 then
    rejectStagedCounter()
  end
end

local ip = tonumber(redis.call("GET", source) or "0")
assert(ip and ip >= 0 and ip % 1 == 0, "Invalid IP login counter")
local ipTtl = redis.call("PTTL", source)
if ipTtl == -1 then requirePermission("PEXPIRE", source, window) end
if ip >= ipLimit then
  return retryAfter(repairLegacyTtl(source, ipTtl))
end

local attempts = tonumber(redis.call("HGET", account, "attempts") or "0")
assert(attempts and attempts >= 0 and attempts % 1 == 0, "Invalid account login counter")
local accountTtl = redis.call("PTTL", account)
local epoch = redis.call("HGET", account, "epoch")
local newIp, newAccount = ipTtl == -2, accountTtl == -2
assert(newAccount or epoch, "Missing account login counter epoch")
if accountTtl == -1 then requirePermission("PEXPIRE", account, window) end

-- Check both write paths before incrementing either counter.
requirePermission("INCR", newIp and staging or source)
if attempts < accountLimit then
  if newAccount then
    requirePermission("HSET", staging, "epoch", ARGV[4], "attempts", 1)
    requirePermission("RENAMENX", staging, account)
  else
    requirePermission("HINCRBY", account, "attempts", 1)
  end
end
if newIp or newAccount then
  assert(redis.call("EXISTS", staging) == 0, "Login counter staging key already exists")
  requirePermission("PEXPIRE", staging, window)
  requirePermission("DEL", staging)
  requirePermission("EXPIRE", staging, fallbackSeconds)
end
if newIp then requirePermission("RENAMENX", staging, source) end

repairLegacyTtl(source, ipTtl)
accountTtl = repairLegacyTtl(account, accountTtl)
if newIp then
  publishCounter(source, 1, "INCR")
else
  redis.call("INCR", source)
end
if attempts >= accountLimit then return retryAfter(accountTtl) end
if newAccount then
  epoch = ARGV[4]
  publishCounter(account, 2, "HSET", "epoch", epoch, "attempts", 1)
else
  redis.call("HINCRBY", account, "attempts", 1)
end
return {0, epoch}
`;

export const releaseLoginAttempt = `
if redis.call("HGET", KEYS[1], "epoch") == ARGV[1]
   and tonumber(redis.call("HGET", KEYS[1], "attempts") or "0") > 0 then
  return redis.call("HINCRBY", KEYS[1], "attempts", -1)
end
return 0
`;

interface LoginAttempt {
  accountKey: string;
  epoch: string;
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

  async reserve(email: string, ip: string): Promise<LoginAttempt> {
    const accountKey = makeKey('account', email);
    const ipKey = makeKey('ip', ip);
    const epochId = randomUUID();
    const result = await this.run(reserveLoginAttempt, [accountKey, ipKey, 'akh:{login}:v1:staging:' + epochId], [
      String(appEnv.loginAccountLimit), String(appEnv.loginIpLimit), String(appEnv.loginWindowSeconds * 1000), epochId,
    ]);
    if (!Array.isArray(result) || !Number.isInteger(result[0]) || result[0] < 0) {
      throw new ApiError('RATE_LIMITER_UNAVAILABLE');
    }
    const [retryAfter, epoch] = result;
    if (retryAfter > 0) {
      throw new ApiError('RATE_LIMITED', [], retryAfter);
    }
    if (typeof epoch !== 'string' || !epoch) {
      throw new ApiError('RATE_LIMITER_UNAVAILABLE');
    }
    return { accountKey, epoch };
  }

  async release(attempt: LoginAttempt): Promise<void> {
    await this.run(releaseLoginAttempt, [attempt.accountKey], [attempt.epoch]);
  }

  private async run(script: string, keys: string[], args: string[]): Promise<unknown> {
    try {
      return await this.redis.eval(script, keys, args);
    } catch {
      throw new ApiError('RATE_LIMITER_UNAVAILABLE');
    }
  }
}
