import { TLSSocket } from 'node:tls';
import type { Redis } from 'ioredis';
import { CheckError, check } from './development-db.js';
import { validateRedisTestTarget } from './redis-integration-config.js';
import { RedisFixtureCleanupError } from './redis-integration-fixtures.js';

export async function runDevelopmentRedisIntegration(verify: (client: Redis) => Promise<void>): Promise<void> {
  try {
    const url = validateRedisTestTarget(process.argv.slice(2), process.env);
    delete process.env.DEBUG;
    delete process.env.NODE_DEBUG;
    const { createLoginRedisClient } = await import('../src/infrastructure/redis/login-redis.provider.js');
    const client = createLoginRedisClient(url);
    try {
      await client.connect();
      check(client.stream instanceof TLSSocket && client.stream.authorized, 'Redis TLS certificate verification failed');
      check(await client.ping() === 'PONG', 'Redis PING failed');
      console.log('Development Redis TLS and PING verified.');
      await verify(client);
    } finally {
      try {
        if (client.status === 'ready') {
          check(await client.quit() === 'OK', 'Unexpected Redis connection release reply');
        }
      } catch {
        console.error('Redis QUIT failed (details withheld).');
        process.exitCode = 1;
      } finally {
        client.disconnect();
        console.log('Redis client disconnected.');
      }
    }
  } catch (error) {
    console.error(error instanceof CheckError || error instanceof RedisFixtureCleanupError
      ? error.message : 'Redis integration failed (details withheld).');
    process.exitCode = 1;
  }
}
