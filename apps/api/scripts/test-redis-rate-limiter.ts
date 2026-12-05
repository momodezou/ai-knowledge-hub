import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { check } from './development-db.js';
import { withRedisFixture } from './redis-integration-fixtures.js';
import { runDevelopmentRedisIntegration } from './redis-integration-runner.js';

const windowMs = 900_000;

async function verifyLimiter(client: Redis): Promise<void> {
  const { reserveLoginAttempt, releaseLoginAttempt } = await import('../src/service/login-rate-limiter.js');
  const acl = await client.eval('return type(redis.acl_check_cmd)', 0);
  check(acl === 'nil' || acl === 'function', 'Unexpected Redis Lua ACL helper type');
  console.log(`Development Redis EVAL verified; Lua ACL helper: ${acl}.`);
  const prefix = 'akh:{redis-test-' + randomUUID() + '}:';
  const owner = prefix + 'owned';
  const staging = prefix + 'staging';
  const accountKey = (label: string) => prefix + 'account:' + label;
  const ipKey = (label: string) => prefix + 'ip:' + label;
  const range = (count: number, label: string) => Array.from({ length: count }, (_, index) => label + index);
  const parallelIps = range(16, 'parallel-');
  const parallelAccounts = range(36, 'ip-test-');
  const keys = [
    staging,
    ...['failures', 'concurrent', 'release', ...parallelAccounts].map(accountKey),
    ...['account-limit', 'other-ip', 'ip-limit', 'release', ...parallelIps].map(ipKey),
  ];

  await withRedisFixture(client, owner, keys, randomUUID(), async mutate => {
    async function reserve(account: string, ip: string) {
      const reservationId = randomUUID();
      const reply = await mutate(reserveLoginAttempt, [accountKey(account), ipKey(ip), staging],
        ['5', '30', String(windowMs), reservationId]);
      check(Array.isArray(reply) && Number.isInteger(reply[0]) && reply[0] >= 0, 'Invalid reservation reply');
      const [retryAfter, epoch] = reply;
      check(retryAfter > 0 ? retryAfter <= windowMs / 1000 : typeof epoch === 'string' && epoch.length > 0,
        'Invalid retry window or epoch');
      return { retryAfter, epoch: epoch ?? '', reservationId };
    }
    const release = (account: string, attempt: { epoch: string; reservationId: string }) =>
      mutate(releaseLoginAttempt, [accountKey(account)], [attempt.epoch, attempt.reservationId]);
    const attempts = async (account: string) => (await client.get(accountKey(account)))?.match(/^v2:[^:]+:(\d+):/)?.[1];
    const shorten = (key: string, milliseconds: number) =>
      mutate('return redis.call("PEXPIRE", KEYS[1], ARGV[1])', [key], [String(milliseconds)]);

    for (let index = 0; index < 5; index += 1) {
      check((await reserve('failures', 'account-limit')).retryAfter === 0, 'Account limit activated too early');
    }
    check((await reserve('failures', 'other-ip')).retryAfter > 0, 'Five retained failures did not exhaust the account budget');
    check(await attempts('failures') === '5', 'Account failure count changed unexpectedly');

    const sameIp = await Promise.allSettled(parallelAccounts.map(account => reserve(account, 'ip-limit')));
    check(sameIp.every(result => result.status === 'fulfilled') &&
      sameIp.filter(result => result.status === 'fulfilled' && result.value.retryAfter === 0).length === 30,
    'Incorrect concurrent IP reservation count');
    check(await client.get(ipKey('ip-limit')) === '30', 'IP attempt count changed unexpectedly');

    const parallel = await Promise.allSettled(parallelIps.map(ip => reserve('concurrent', ip)));
    const accepted = parallel.filter(result => result.status === 'fulfilled' && result.value.retryAfter === 0);
    check(parallel.every(result => result.status === 'fulfilled') && accepted.length === 5, 'Incorrect concurrent account reservation count');
    check(await attempts('concurrent') === '5', 'Concurrent Redis account count is not five');

    const initial = await reserve('release', 'release');
    check(initial.retryAfter === 0, 'Initial account reservation failed');
    const key = accountKey('release');
    const source = ipKey('release');
    const [initialAccountTtl, initialIpTtl, stagingTtl] = await Promise.all([
      client.pttl(key), client.pttl(source), client.pttl(staging),
    ]);
    check(initialAccountTtl > 0 && initialAccountTtl <= windowMs &&
      initialIpTtl > 0 && initialIpTtl <= windowMs && stagingTtl === -2,
    'Newly published counters must have a bounded TTL and no staging key');
    check(await shorten(key, 60_000) === 1, 'Could not shorten the account window before releasing');
    await release('release', initial);
    check(await attempts('release') === '0', 'A successful login did not release the account reservation');
    const releasedTtl = await client.pttl(key);
    check(releasedTtl > 0 && releasedTtl <= 60_000, 'Account release did not preserve the fixed window');
    check(await client.get(source) === '1', 'Account release unexpectedly changed the IP count');
    check((await reserve('release', 'release')).retryAfter === 0, 'Second account reservation failed');
    await release('release', initial);
    check(await attempts('release') === '1', 'Duplicate release changed another reservation');
    check(await shorten(key, 0) === 1, 'Could not expire the owned fixture window');
    const next = await reserve('release', 'release');
    check(next.retryAfter === 0 && next.epoch !== initial.epoch, 'The new account window did not get a fresh epoch');
    await release('release', initial);
    check(await attempts('release') === '1', 'An old epoch changed the new account window');

    for (const fixture of [key, source]) {
      const ttl = await client.pttl(fixture);
      check(ttl > 0 && ttl <= windowMs, 'Fixture key TTL outside the rate window');
      check(await shorten(fixture, 60_000) === 1, 'Could not shorten the owned fixture window');
    }
    check((await reserve('release', 'release')).retryAfter === 0, 'Reservation in shortened window failed');
    for (const fixture of [key, source]) {
      const ttl = await client.pttl(fixture);
      check(ttl > 0 && ttl <= 60_000, 'Reservation extended the original fixed window');
    }
    console.log('Redis Lua: concurrent account and IP limits, release, old epoch and fixed TTL verified.');
  });
  console.log('Redis fixture cleanup: zero exact keys remain.');
}

if (import.meta.main) await runDevelopmentRedisIntegration(verifyLimiter);
