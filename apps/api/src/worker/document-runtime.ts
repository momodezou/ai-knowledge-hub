import type { DatabaseClient } from '../infrastructure/database/prisma.types.js';
import type { DocumentHandlers } from '../infrastructure/document-queue/handlers.js';
import { createDocumentQueue, createDocumentWorker, type QueueConfig, type QueueLog } from './bullmq.js';
import { OutboxDispatcher } from './dispatcher.js';
import { DocumentProcessor } from './document-processor.js';
import { OutboxStore } from './outbox-store.js';
import type { RegisterCleanup } from './runtime.js';
import { TaskStore } from './task-store.js';

export function startDocumentQueue(register: RegisterCleanup, db: DatabaseClient, config: QueueConfig,
  handlers: DocumentHandlers, log: QueueLog, fixtureOwnerId?: string) {
  if (!handlers.size) return undefined;

  const producer = createDocumentQueue(config, log);
  let disconnectConsumer: (() => void) | undefined;
  register('document Redis connections', () => { disconnectConsumer?.(); producer.disconnect(); });
  register('document queue', producer.close);
  const dispatcher = new OutboxDispatcher(new OutboxStore(db, fixtureOwnerId), producer.delivery, [...handlers.keys()], log);
  const processor = new DocumentProcessor(new TaskStore(db, fixtureOwnerId), handlers, log);
  const consumer = createDocumentWorker(config, (job, token) => processor.process(job, token), log);
  disconnectConsumer = consumer.disconnect;
  let stopping = false;
  register('document dispatcher and worker', async () => {
    stopping = true;
    dispatcher.stop();
    const results = await Promise.allSettled([consumer.close(), dispatcher.drained()]);
    if (results.some(result => result.status === 'rejected')) throw new Error('Document queue shutdown failed.');
  });

  void Promise.all([consumer.worker.waitUntilReady(), producer.queue.waitUntilReady()]).then(() => {
    if (stopping) return;
    dispatcher.start();
    return consumer.worker.run();
  }).catch(() => {
    dispatcher.stop();
    if (!stopping) log('Document worker stopped with a processing error.');
  });
  return { dispatcher, producer, consumer };
}

export function queuePrefix(environment: 'development' | 'production') {
  return 'akh-' + environment;
}
