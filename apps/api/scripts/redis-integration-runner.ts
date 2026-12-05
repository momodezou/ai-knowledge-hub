import type { EventEmitter } from 'node:events';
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
      const { username, password } = client.options;
      check(password && (await (username ? client.auth(username, password) : client.auth(password))) === 'OK',
        'Redis AUTH verification failed');
      check(await client.ping() === 'PONG', 'Redis PING failed');
      console.log('Development Redis TLS, AUTH and PING verified.');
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
        if (await closeRedisConnection(client)) {
          console.log('Redis client disconnected.');
        } else {
          console.error('Redis connection release could not be verified.');
          process.exitCode = 1;
        }
      }
    }
  } catch (error) {
    console.error(error instanceof CheckError || error instanceof RedisFixtureCleanupError
      ? error.message : 'Redis integration failed (details withheld).');
    process.exitCode = 1;
  }
}

export function closeRedisConnection(
  client: Pick<Redis, 'disconnect' | 'status'> & Pick<EventEmitter, 'once' | 'off'> & { stream?: Redis['stream'] },
): Promise<boolean> {
  const stream = client.stream;
  return new Promise(resolve => {
    const verifyClosed = () => {
      if (client.status === 'end' && (!stream || stream.closed)) finish(true);
    };
    const finish = (closed: boolean) => {
      clearTimeout(deadline);
      client.off('end', verifyClosed);
      stream?.off('close', verifyClosed);
      resolve(closed);
    };
    const deadline = setTimeout(() => finish(false), 1_500);
    client.once('end', verifyClosed);
    stream?.once('close', verifyClosed);
    try {
      client.disconnect();
    } catch {
      finish(false);
    } finally {
      stream?.destroy();
      verifyClosed();
    }
  });
}
