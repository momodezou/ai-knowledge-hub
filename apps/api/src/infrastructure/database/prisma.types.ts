import type { PoolConfig } from 'pg';
import type { PrismaClient } from '../../generated/prisma/client.js';

export type DatabaseClient = PrismaClient;

export interface PrismaClientOptions {
  databaseUrl?: string;
  pool?: Pick<PoolConfig, 'max' | 'connectionTimeoutMillis' | 'idleTimeoutMillis' | 'query_timeout'>;
}

export type PrismaClientFactory = (options: PrismaClientOptions) => DatabaseClient;
