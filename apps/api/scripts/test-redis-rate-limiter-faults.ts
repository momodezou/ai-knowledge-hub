import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { check } from './development-db.js';
import { withRedisFixture } from './redis-integration-fixtures.js';
import { runDevelopmentRedisIntegration } from './redis-integration-runner.js';

const initialFaultTtlMs = 60_000;
const windowMs = 900_000;

const cases = [
  { name: 'ip-publish-zero', target: 'ip', publishReply: '0', denyCleanup: false },
  { name: 'account-publish-error', target: 'account', publishReply: 'failure', denyCleanup: false },
  { name: 'ip-cleanup-error', target: 'ip', publishReply: 'failure', denyCleanup: true },
  { name: 'account-cleanup-error', target: 'account', publishReply: 'failure', denyCleanup: true },
  { name: 'ip-ttl-compensated', target: 'ip', denyExpiry: false },
  { name: 'ip-ttl-unverified', target: 'ip', denyExpiry: true },
] as const;

export function buildFaultScript(
  reserveScript: string, fault: { target: 'ip' | 'account'; publishReply: '0' | 'failure'; denyCleanup: boolean },
): string {
  // Only this test invocation shadows Redis calls. The fixture wrapper and cleanup use the real commands.
  return `
local server = redis
local failure = server.error_reply("Injected write failure")
local target = KEYS[${fault.target === 'ip' ? 2 : 1}]
local publicationFailed = false
local cleanupAttempted = false
local redis = {
  call = server.call,
  acl_check_cmd = server.acl_check_cmd,
  pcall = function(command, key, ...)
    if key == KEYS[3] then
      if command == "RENAMENX" and (...) == target then
        publicationFailed = true
        return ${fault.publishReply}
      end
      if command == "DEL" and publicationFailed then
        cleanupAttempted = true
        if ${fault.denyCleanup} then return failure end
      end
    end
    return server.pcall(command, key, ...)
  end
}
local function reserve()
${reserveScript}
end
local succeeded = pcall(reserve)
return { succeeded and 1 or 0, publicationFailed and 1 or 0, cleanupAttempted and 1 or 0 }
`;
}

export function assertFaultInjection(reply: unknown): void {
  check(Array.isArray(reply) && reply.length === 3 && reply[0] === 0, 'Expected the fault-injected reservation to fail');
  check(reply[1] === 1, 'Did not inject the expected RENAMENX fault');
  check(reply[2] === 1, 'Did not attempt DEL after the RENAMENX fault');
}

export function buildTtlFaultScript(reserveScript: string, denyExpiry: boolean): string {
  return `
local server = redis
local failure = server.error_reply("Injected staging failure")
local stage = KEYS[3]
local ttlReads, deleteAttempts, expiryResult, initiallyBounded = 0, 0, 0, 0
local redis = {
  call = function(command, key, ...)
    if command == "SET" and key == stage then
      local value, px, window, nx = ...
      assert(px == "PX" and window == tonumber(ARGV[3]) and nx == "NX", "Unexpected staging SET")
      return server.call(command, key, value, px, ${initialFaultTtlMs}, nx)
    end
    return server.call(command, key, ...)
  end,
  acl_check_cmd = server.acl_check_cmd,
  pcall = function(command, key, ...)
    if key == stage then
      if command == "PTTL" then
        ttlReads = ttlReads + 1
        if ttlReads == 1 then
          local actual = server.call("PTTL", key)
          if actual > 0 and actual <= ${initialFaultTtlMs} then initiallyBounded = 1 end
        end
        -- The simulated missing TTL never removes the actual expiry.
        if ttlReads <= 2 then return -1 end
        if ${denyExpiry} then return failure end
      elseif command == "DEL" then
        deleteAttempts = deleteAttempts + 1
        return failure
      elseif command == "PEXPIRE" then
        if ${denyExpiry} then
          expiryResult = -1
          return failure
        end
        local reply = server.pcall(command, key, ...)
        if reply == 1 then expiryResult = 1 end
        return reply
      end
    end
    return server.pcall(command, key, ...)
  end
}
local function reserve()
${reserveScript}
end
local ok, result = pcall(reserve)
local category = 0
if not ok then
  if string.find(result, "[login staging retained]", 1, true) then category = 1 end
  if string.find(result, "[login staging ttl unverified]", 1, true) then category = -1 end
end
return { ok and 1 or 0, initiallyBounded, ttlReads, deleteAttempts, expiryResult, category }
`;
}

export function assertTtlFaultInjection(reply: unknown, denyExpiry: boolean): void {
  const outcome = denyExpiry ? -1 : 1;
  check(Array.isArray(reply) && reply.length === 6 && reply[0] === 0 && reply[1] === 1 &&
    reply[2] === 3 && reply[3] === 1 && reply[4] === outcome && reply[5] === outcome,
  'Expected a bounded initial staging key, the injected TTL faults and the matching compensation result');
}

async function verifyFaults(client: Redis): Promise<void> {
  const { reserveLoginAttempt } = await import('../src/service/login-rate-limiter.js');
  const prefix = 'akh:{redis-fault-' + randomUUID() + '}:';
  const owner = prefix + 'owned';
  const fixtures = cases.map(fault => ({
    ...fault,
    account: prefix + fault.name + ':account',
    ip: prefix + fault.name + ':ip',
    staging: prefix + fault.name + ':staging',
  }));
  const keys = fixtures.flatMap(({ account, ip, staging }) => [account, ip, staging]);
  await withRedisFixture(client, owner, keys, randomUUID(), async mutate => {
    for (const fault of fixtures) {
      const instrumented = 'denyExpiry' in fault
        ? buildTtlFaultScript(reserveLoginAttempt, fault.denyExpiry)
        : buildFaultScript(reserveLoginAttempt, fault);
      const result = await mutate(instrumented, [fault.account, fault.ip, fault.staging], ['5', '30', String(windowMs), randomUUID()]);
      if ('denyExpiry' in fault) {
        assertTtlFaultInjection(result, fault.denyExpiry);
      } else {
        assertFaultInjection(result);
      }
      const [accountTtl, ipTtl, stagingTtl] = await Promise.all([
        client.pttl(fault.account), client.pttl(fault.ip), client.pttl(fault.staging),
      ]);
      check(accountTtl === -2, 'Fault-injected account counter was published');
      check(fault.target === 'account' ? ipTtl > 0 && ipTtl <= windowMs : ipTtl === -2,
        'Fault-injected source counter has an unexpected TTL');
      if ('denyExpiry' in fault) {
        check(fault.denyExpiry
          ? stagingTtl > 0 && stagingTtl <= initialFaultTtlMs
          : stagingTtl > initialFaultTtlMs && stagingTtl <= windowMs,
        'Actual staging TTL does not match the compensation outcome');
      } else {
        check(fault.denyCleanup ? stagingTtl > 0 && stagingTtl <= windowMs : stagingTtl === -2,
          'Fault-injected staging key has an unexpected TTL');
      }
    }
  });
  console.log('Development Redis fault cases verified. Fixture cleanup confirmed zero exact keys.');
}

if (import.meta.main) await runDevelopmentRedisIntegration(verifyFaults);
