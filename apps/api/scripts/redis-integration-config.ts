import { check } from './development-db.js';

type DevelopmentRedisTarget = Readonly<{ hostname: string; port: number; tls: true }>;

// Populate only after the development endpoint has been independently verified and reviewed.
const approvedDevelopmentTargets: readonly DevelopmentRedisTarget[] = [];

export function validateRedisTestTarget(
  args: string[], env: NodeJS.Dict<string>, targets = approvedDevelopmentTargets,
): string {
  check(args.length === 1 && args[0] === '--development', 'Pass only --development to run the Redis integration test');
  check(!['production', 'prod'].includes(env.NODE_ENV?.trim().toLowerCase() ?? ''), 'Do not run this test in production mode');
  check(targets.length > 0, 'No reviewed development Redis endpoint is configured');
  const value = env.REDIS_URL?.trim();
  const url = value && URL.parse(value);
  check(url && url.protocol === 'rediss:' && url.port && !url.search && !url.hash &&
    ['', '/', '/0'].includes(url.pathname) &&
    targets.some(target => target.tls && url.hostname === target.hostname && Number(url.port) === target.port),
    'REDIS_URL must match a reviewed development Redis TLS hostname and explicit port');
  return url.href;
}
