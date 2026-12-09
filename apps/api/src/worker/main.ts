import { LoggerFactory } from '@midwayjs/logger';
import { AiLogQueue, writeAiLog } from '../infrastructure/ai-log-queue.js';
import { assertDocumentChunkSchema, isDocumentIndexConfigured } from '../infrastructure/document-queue/capability.js';
import { SiliconFlowEmbeddingProvider } from '../infrastructure/embedding/provider.js';
import { createPrismaClient } from '../infrastructure/database/prisma.factory.js';
import { ProcessPrismaClient } from '../infrastructure/database/prisma-client.js';
import { queuePrefix, startDocumentQueue } from './document-runtime.js';
import { initializeWorkerPrisma, WorkerRuntime } from './runtime.js';
import { createDocumentHandlers } from './reindex-document.js';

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

    const { nodeEnv, databaseUrl, redisUrl, embedding } = appEnv;
    if (nodeEnv === 'test' || !isDocumentIndexConfigured(appEnv) || !databaseUrl || !redisUrl || !embedding) {
      logger.info('Document queue is inactive. Check the queue switch, database, Redis and embedding configuration.');
      await stop('inactive');
      return;
    }
    logger.info('Worker starting (%s).', appEnv.nodeEnv);
    runtime = new WorkerRuntime(async register => {
      const prisma = new ProcessPrismaClient(options => createPrismaClient({ ...options, pool: { query_timeout: 5_000 } }));
      initializeWorkerPrisma(register, databaseUrl, prisma);
      try { await assertDocumentChunkSchema(prisma.client); }
      catch { throw new Error('Document chunk migration is required before enabling the queue.'); }
      if (stopping) return;
      const aiLogs = new AiLogQueue(row => writeAiLog(prisma.client, row),
        (reason, count) => logger.warn('AI usage log dropped (%s, %d total).', reason, count));
      register('AI usage log', () => aiLogs.close());
      const provider = new SiliconFlowEmbeddingProvider(embedding, (metrics, context) => {
        logger.info('Embedding call %j', metrics);
        aiLogs.observe('document_embedding', metrics, context);
      });
      const documentHandlers = createDocumentHandlers(prisma.client, provider);
      startDocumentQueue(register, prisma.client, { redisUrl, prefix: queuePrefix(nodeEnv) }, documentHandlers,
        message => logger.warn('%s', message), { mode: 'global' });
    });
    await runtime.start();
    if (!stopping) {
      logger.info('Worker initialized.');
    }
  } catch {
    logger.error('Worker startup failed. Check the database chunk migration and Worker configuration.');
    process.exitCode = 1;
    await stop('startup failure');
  }
}

if (import.meta.main) {
  await main();
}
