import { LoggerFactory } from '@midwayjs/logger';
import { documentHandlers } from '../infrastructure/document-queue/handlers.js';
import { createPrismaClient } from '../infrastructure/database/prisma.factory.js';
import { ProcessPrismaClient } from '../infrastructure/database/prisma-client.js';
import { queuePrefix, startDocumentQueue } from './document-runtime.js';
import { initializeWorkerPrisma, WorkerRuntime } from './runtime.js';

async function main(): Promise<void> {
  const loggers = new LoggerFactory();
  const logger = loggers.createLogger('worker', {
    transports: { console: {}, file: false, error: false },
  });
  let runtime: WorkerRuntime | undefined;
  let stopping: Promise<void> | undefined;

  function stop(reason: string): Promise<void> {
    return (stopping ??= Promise.resolve().then(async () => {
      logger.info('Worker stopping (%s).', reason);
      const failures = (await runtime?.stop()) ?? [];
      for (const resource of failures) {
        logger.error('Worker cleanup failed for %s.', resource);
      }
      if (failures.length > 0) {
        process.exitCode = 1;
      }
      logger.info('Worker stopped.');
    }).finally(() => {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      process.off('beforeExit', onIdle);
      loggers.close();
    }));
  }

  const onSigint = () => { void stop('SIGINT'); };
  const onSigterm = () => { void stop('SIGTERM'); };
  const onIdle = () => { void stop('idle'); };

  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  process.once('beforeExit', onIdle);

  try {
    const { appEnv } = await import('../config/env.js');
    if (stopping) {
      return;
    }

    const { nodeEnv, databaseUrl, redisUrl, documentQueueEnabled } = appEnv;
    if (!documentQueueEnabled || !documentHandlers.size || nodeEnv === 'test') {
      logger.info('Document queue is inactive. Enable it after registering real handlers.');
      await stop('inactive');
      return;
    }
    if (!databaseUrl || !redisUrl) throw new Error('Document queue configuration is incomplete.');

    logger.info('Worker starting (%s).', appEnv.nodeEnv);
    runtime = new WorkerRuntime(register => {
      const prisma = new ProcessPrismaClient(options => createPrismaClient({ ...options, pool: { query_timeout: 5_000 } }));
      initializeWorkerPrisma(register, databaseUrl, prisma);
      startDocumentQueue(register, prisma.client, { redisUrl, prefix: queuePrefix(nodeEnv) }, documentHandlers,
        message => logger.warn('%s', message));
    });
    await runtime.start();
    if (!stopping) {
      logger.info('Worker initialized.');
    }
  } catch {
    logger.error('Worker startup failed. Check the Worker environment and runtime configuration.');
    process.exitCode = 1;
    await stop('startup failure');
  }
}

if (import.meta.main) {
  await main();
}
