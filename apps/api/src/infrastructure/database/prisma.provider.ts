import { Provide, Scope, ScopeEnum } from '@midwayjs/core';
import { pingPostgres } from './postgres-readiness.js';
import { ProcessPrismaClient } from './prisma-client.js';
import type { DatabaseClient } from './prisma.types.js';

@Provide()
@Scope(ScopeEnum.Singleton)
export class PrismaProvider {
  private readonly prisma = new ProcessPrismaClient();
  private readonly probeShutdown = new AbortController();
  private databaseUrl?: string;

  initialize(databaseUrl: string | undefined): void {
    this.prisma.initialize(databaseUrl);
    this.databaseUrl ??= databaseUrl?.trim() || undefined;
  }

  async ping(): Promise<void> {
    if (!this.databaseUrl) {
      throw new Error('PostgreSQL readiness is not configured');
    }
    await pingPostgres(this.databaseUrl, this.probeShutdown.signal);
  }

  get client(): DatabaseClient {
    return this.prisma.client;
  }

  close(): Promise<void> {
    this.probeShutdown.abort();
    return this.prisma.close();
  }
}
