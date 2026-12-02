import { LoggerFactory } from '@midwayjs/logger';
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

    logger.info('Worker starting (%s).', appEnv.nodeEnv);
    runtime = new WorkerRuntime(registerCleanup => initializeWorkerPrisma(registerCleanup, appEnv.databaseUrl));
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
