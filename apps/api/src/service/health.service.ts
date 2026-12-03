import { Inject, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';

@Provide()
@Scope(ScopeEnum.Singleton)
export class HealthService {
  @Inject()
  prismaProvider!: PrismaProvider;

  private readiness?: Promise<boolean>;

  getHealth() {
    return {
      name: 'AI Knowledge Hub',
      status: 'ok',
      timestamp: new Date().toISOString(),
    };
  }

  isReady(): Promise<boolean> {
    // Share the outstanding query, even if an HTTP probe has already timed out.
    return (this.readiness ??= new Promise(resolve => {
      const timeout = setTimeout(() => resolve(false), 5_000);
      void this.checkPostgres().then(ready => {
        clearTimeout(timeout);
        this.readiness = undefined;
        resolve(ready);
      });
    }));
  }

  private async checkPostgres(): Promise<boolean> {
    try {
      await this.prismaProvider.client.$queryRaw`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  }
}
