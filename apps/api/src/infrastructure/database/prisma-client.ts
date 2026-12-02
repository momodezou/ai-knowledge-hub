import { createPrismaClient } from './prisma.factory.js';
import type { DatabaseClient, PrismaClientFactory } from './prisma.types.js';

export class ProcessPrismaClient {
  private instance?: DatabaseClient;
  private closing?: Promise<void>;

  constructor(private readonly createClient: PrismaClientFactory = createPrismaClient) {}

  initialize(databaseUrl: string | undefined): void {
    if (this.closing) {
      throw new Error('Cannot initialize Prisma after shutdown has started.');
    }

    // Keep process liveness available while database configuration is still being provisioned.
    if (databaseUrl?.trim()) {
      this.instance ??= this.createClient({ databaseUrl });
    }
  }

  get client(): DatabaseClient {
    if (this.closing) {
      throw new Error('The Prisma client is shutting down.');
    }
    if (!this.instance) {
      throw new Error('DATABASE_URL is required to use Prisma. Configure the runtime PostgreSQL URL.');
    }
    return this.instance;
  }

  close(): Promise<void> {
    return (this.closing ??= Promise.resolve().then(async () => {
      const client = this.instance;
      this.instance = undefined;
      await client?.$disconnect();
    }));
  }
}
