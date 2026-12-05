import { check } from './development-db.js';

type DevelopmentRedisTarget = Readonly<{ hostname: string; port: number; tls: true }>;

// Task 5.4D-R1 confirmed this development endpoint with an authorized read-only probe.
const approvedDevelopmentTargets: readonly DevelopmentRedisTarget[] = [
  { hostname: 'splendid-parrot-150699.upstash.io', port: 6379, tls: true },
];

export function validateRedisTestTarget(
  args: string[], env: NodeJS.Dict<string>, targets = approvedDevelopmentTargets,
): string {
  check(args.length === 1 && args[0] === '--development', 'Pass only --development to run the Redis integration test');
  check(!['production', 'prod'].includes(env.NODE_ENV?.trim().toLowerCase() ?? ''), 'Do not run this test in production mode');
  check(targets.length > 0, 'No reviewed development Redis endpoint is configured');
  const value = env.REDIS_URL?.trim();
  const url = value && URL.parse(value);
  check(url && url.protocol === 'rediss:' && url.port && url.password && !url.search && !url.hash &&
    ['', '/', '/0'].includes(url.pathname) &&
    targets.some(target => target.tls && url.hostname === target.hostname && Number(url.port) === target.port),
    'REDIS_URL must include a password and match a reviewed development Redis TLS hostname and explicit port');
  return url.href;
}
