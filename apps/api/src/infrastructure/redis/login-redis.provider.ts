import { isIP } from 'node:net';
import { Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { Redis } from 'ioredis';
import { appEnv } from '../../config/env.js';
import { disableRedisDebug } from './redis-debug.js';

type RedisFailure = 'permission_denied' | 'lua_error' | 'timeout' | 'unavailable' | 'staging_ttl_unverified';
const handshakeErrors = new WeakMap<Redis, LoginRedisError>();

export class LoginRedisError extends Error {
  constructor(readonly category: RedisFailure, readonly stagingRetained: boolean) {
    super('Login Redis unavailable');
  }
}

function sanitizeFailure(error: unknown): LoginRedisError {
  if (error instanceof LoginRedisError) return error;
  const message = error instanceof Error ? error.message : '';
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (message.includes('[login staging ttl unverified]')) {
    return new LoginRedisError('staging_ttl_unverified', false);
  }
  const stagingRetained = message.includes('[login staging retained]');
  if (code === 'ETIMEDOUT' || /timed out|socket timeout|deadline exceeded/i.test(message)) {
    return new LoginRedisError('timeout', stagingRetained);
  }
  if (/\bNOPERM\b|\bACL failure in script:|Login counter command unavailable/i.test(message)) {
    return new LoginRedisError('permission_denied', stagingRetained);
  }
  if (error instanceof Error && error.name === 'ReplyError') {
    return new LoginRedisError('lua_error', stagingRetained);
  }
  return new LoginRedisError('unavailable', stagingRetained);
}

export function createLoginRedisClient(url: string): Redis {
  disableRedisDebug();
  const { protocol, hostname } = new URL(url);
  const tls = protocol === 'rediss:' ? {
    rejectUnauthorized: true,
    servername: isIP(hostname.replace(/^\[|\]$/g, '')) ? undefined : hostname,
  } : undefined;
  const client = new Redis(url, {
    tls,
    lazyConnect: true,
    enableOfflineQueue: false,
    enableReadyCheck: false,
    autoResendUnfulfilledCommands: false,
    maxRetriesPerRequest: 0,
    connectTimeout: 1_500,
    commandTimeout: 1_500,
    socketTimeout: 3_000,
    retryStrategy: () => null,
  });
  // Surface sanitized command failures instead of logging the driver's connection details.
  client.on('error', error => {
    if (client.status === 'connecting' || client.status === 'connect') {
      handshakeErrors.set(client, sanitizeFailure(error));
    }
  });
  return client;
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class LoginRedisProvider {
  private client?: Redis;
  private connecting?: Promise<void>;
  private closing = false;
  protected readonly connectionDeadlineMs: number = 2_500;
  protected readonly pingDeadlineMs: number = 1_500;

  ping(): Promise<void> {
    return this.run(async client => {
      await this.withDeadline(client, async () => {
        if (await client.ping() !== 'PONG') {
          throw new Error('Unexpected Redis ping response');
        }
      }, this.pingDeadlineMs);
    });
  }

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    return this.run(client => client.eval(script, keys.length, ...keys, ...args));
  }

  close(): void {
    this.closing = true;
    if (this.client) {
      this.discard(this.client);
    }
  }

  protected createClient(url: string): Redis {
    return createLoginRedisClient(url);
  }

  private discard(client: Redis): void {
    if (this.client === client) {
      this.client = undefined;
    }
    client.disconnect();
    // ioredis may first try to end the stream gracefully. A failed probe must drop it now.
    client.stream?.destroy();
  }

  private async withDeadline<T>(client: Redis, command: () => Promise<T>, timeoutMs: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis readiness deadline exceeded')), timeoutMs);
      });
      return await Promise.race([command(), deadline]);
    } catch (error) {
      if (this.client === client) {
        this.discard(client);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private async run<T>(command: (client: Redis) => Promise<T>): Promise<T> {
    try {
      const { redisUrl, nodeEnv } = appEnv;
      if (!redisUrl || nodeEnv === 'test' || this.closing) {
        throw new Error('Redis connection disabled');
      }
      if (!this.connecting && (!this.client || this.client.status === 'end')) {
        const opening = this.client = this.createClient(redisUrl);
        this.connecting = this.withDeadline(opening, () => opening.connect(), this.connectionDeadlineMs)
          .catch((error: unknown) => {
            const failure = sanitizeFailure(error);
            throw failure.category === 'unavailable' ? handshakeErrors.get(opening) ?? failure : failure;
          })
          .finally(() => { this.connecting = undefined; });
      }
      await this.connecting;
      if (this.closing || this.client?.status !== 'ready') {
        throw new Error('Redis connection not ready');
      }
      return await command(this.client);
    } catch (error) {
      throw sanitizeFailure(error);
    }
  }
}
