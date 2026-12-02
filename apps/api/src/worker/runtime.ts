import { ProcessPrismaClient } from '../infrastructure/database/prisma-client.js';
import { Shutdown, type CleanupHook } from './shutdown.js';

type RegisterCleanup = (name: string, cleanup: CleanupHook) => void;
type WorkerInitializer = (registerCleanup: RegisterCleanup) => void | Promise<void>;

export function initializeWorkerPrisma(
  registerCleanup: RegisterCleanup,
  databaseUrl: string | undefined,
  prisma = new ProcessPrismaClient(),
): void {
  // Register dependencies first so future consumers stop before Prisma disconnects.
  registerCleanup('Prisma', () => prisma.close());
  prisma.initialize(databaseUrl);
}

export class WorkerRuntime {
  private readonly shutdown = new Shutdown();
  private starting?: Promise<void>;
  private stopping?: Promise<readonly string[]>;

  constructor(private readonly initialize?: WorkerInitializer) {}

  start(): Promise<void> {
    if (this.stopping) {
      return Promise.reject(new Error('Cannot start a worker after shutdown has been requested.'));
    }

    // Task 4 can provide an initializer that registers each acquired resource before continuing startup.
    return (this.starting ??= Promise.resolve().then(() =>
      this.initialize?.((name, cleanup) => this.shutdown.add(name, cleanup)),
    ));
  }

  stop(): Promise<readonly string[]> {
    return (this.stopping ??= this.stopResources());
  }

  private async stopResources(): Promise<readonly string[]> {
    // Recover resources registered during an in-flight or partially failed startup.
    await this.starting?.catch(() => undefined);
    return this.shutdown.run();
  }
}
