import { Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { ProcessPrismaClient } from './prisma-client.js';
import type { DatabaseClient } from './prisma.types.js';

@Provide()
@Scope(ScopeEnum.Singleton)
export class PrismaProvider {
  private readonly prisma = new ProcessPrismaClient();

  initialize(databaseUrl: string | undefined): void {
    this.prisma.initialize(databaseUrl);
  }

  get client(): DatabaseClient {
    return this.prisma.client;
  }

  close(): Promise<void> {
    return this.prisma.close();
  }
}
