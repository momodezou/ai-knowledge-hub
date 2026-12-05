import { createRequire } from 'node:module';

const requireFromApi = createRequire(import.meta.url);
const requireFromRedis = createRequire(requireFromApi.resolve('ioredis'));
// Use the same debug module as ioredis, including instances already initialized by an import.
const redisDebug = requireFromRedis('debug') as { enable(namespaces: string): void };
const exclusion = '-ioredis:*';

export function disableRedisDebug(): void {
  const namespaces = (process.env.DEBUG ?? '').split(/[\s,]+/).filter(Boolean);
  if (namespaces.length && !namespaces.includes(exclusion)) namespaces.push(exclusion);
  redisDebug.enable(namespaces.join(','));
}

disableRedisDebug();
