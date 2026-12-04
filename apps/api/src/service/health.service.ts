import { Inject, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { LoginRedisProvider } from '../infrastructure/redis/login-redis.provider.js';

@Provide()
@Scope(ScopeEnum.Singleton)
export class HealthService {
  @Inject()
  prismaProvider!: PrismaProvider;

  @Inject()
  loginRedis!: LoginRedisProvider;

  private readiness?: Promise<boolean>;

  getHealth() {
    return {
      name: 'AI Knowledge Hub',
      status: 'ok',
      timestamp: new Date().toISOString(),
    };
  }

  isReady(): Promise<boolean> {
    // Both providers bound their own work and discard failed connections before retrying.
    return (this.readiness ??= Promise.allSettled([
      this.prismaProvider.ping(), this.loginRedis.ping(),
    ]).then(results => results.every(result => result.status === 'fulfilled'))
      .finally(() => { this.readiness = undefined; }));
  }
}
