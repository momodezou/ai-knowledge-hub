import { isIP } from 'node:net';
import { Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { Redis } from 'ioredis';
import { appEnv } from '../../config/env.js';

export function createLoginRedisClient(url: string): Redis {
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
  client.on('error', () => {});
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
          .finally(() => { this.connecting = undefined; });
      }
      await this.connecting;
      if (this.closing || this.client?.status !== 'ready') {
        throw new Error('Redis connection not ready');
      }
      return await command(this.client);
    } catch {
      throw new Error('Login Redis unavailable');
    }
  }
}
