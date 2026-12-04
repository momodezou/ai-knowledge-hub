import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { check } from './development-db.js';
import { withRedisFixture } from './redis-integration-fixtures.js';
import { runDevelopmentRedisIntegration } from './redis-integration-runner.js';

const cases = [
  { name: 'ip-zero', type: 'string', expireReply: '0', backup: 'delete', residual: 'absent' },
  { name: 'account-error', type: 'hash', expireReply: 'failure', backup: 'delete', residual: 'absent' },
  { name: 'account-fallback', type: 'hash', expireReply: 'failure', backup: 'expire', residual: 'bounded' },
  { name: 'ip-compensation-error', type: 'string', expireReply: 'failure', backup: 'none', residual: 'isolated' },
] as const;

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
      // Only this test invocation shadows Redis calls. The fixture wrapper and cleanup use the real commands.
      const instrumented = `
local server = redis
local failure = server.error_reply("Injected write failure")
local redis = {
  call = server.call,
  acl_check_cmd = server.acl_check_cmd,
  pcall = function(command, key, ...)
    if key == KEYS[3] and server.call("TYPE", key).ok == "${fault.type}" then
      if command == "PEXPIRE" then return ${fault.expireReply} end
      if command == "DEL" and "${fault.backup}" ~= "delete" then return failure end
      if command == "EXPIRE" and "${fault.backup}" == "none" then return failure end
    end
    return server.pcall(command, key, ...)
  end
}
local function reserve()
${reserveLoginAttempt}
end
local succeeded = pcall(reserve)
return succeeded and 1 or 0
`;
      const result = await mutate(instrumented, [fault.account, fault.ip, fault.staging], ['5', '30', '900000', randomUUID()]);
      check(result === 0, 'Expected the fault-injected reservation to fail');
      const [accountTtl, ipTtl, stagingTtl] = await Promise.all([
        client.pttl(fault.account), client.pttl(fault.ip), client.pttl(fault.staging),
      ]);
      check(accountTtl === -2, 'Fault-injected account counter was published');
      check(fault.type === 'hash' ? ipTtl > 0 && ipTtl <= 900_000 : ipTtl === -2,
        'Fault-injected source counter has an unexpected TTL');
      check(fault.residual === 'absent' ? stagingTtl === -2 :
        fault.residual === 'bounded' ? stagingTtl > 0 && stagingTtl <= 900_000 : stagingTtl === -1,
      'Fault-injected staging key has an unexpected TTL');
    }
  });
  console.log('Development Redis fault cases verified. Fixture cleanup confirmed zero exact keys.');
}

if (import.meta.main) await runDevelopmentRedisIntegration(verifyFaults);
