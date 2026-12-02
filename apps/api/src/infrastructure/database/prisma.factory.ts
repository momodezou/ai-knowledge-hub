import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../generated/prisma/client.js';
import type { DatabaseClient, PrismaClientOptions } from './prisma.types.js';

export function createPrismaClient({ databaseUrl, pool }: PrismaClientOptions): DatabaseClient {
  const connectionString = databaseUrl?.trim();
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to use Prisma. Configure the runtime PostgreSQL URL.');
  }

  const adapter = new PrismaPg({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    ...pool,
  });
  return new PrismaClient({ adapter });
}
