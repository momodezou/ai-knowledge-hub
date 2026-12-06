import '../infrastructure/redis/redis-debug.js';
import { Queue, Worker, type Processor } from 'bullmq';
import { Redis } from 'ioredis';
import { jobAttempts, leaseMs, pollMs, queueName, type DocumentJob } from '../infrastructure/document-queue/handlers.js';
import type { DispatchQueue, JobPresence } from './dispatcher.js';

export type QueueLog = (message: string) => void;
export interface QueueConfig { redisUrl: string; prefix: string }

function connection(config: QueueConfig, consumer: boolean, log: QueueLog) {
  const url = URL.parse(config.redisUrl);
  if (!url?.hostname || url.protocol !== 'rediss:' || url.search || url.hash ||
    !['', '/', '/0'].includes(url.pathname) || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(config.prefix)) {
    throw new Error('Document queue requires a TCP TLS Redis URL and a valid prefix.');
  }
  const redis = new Redis(url.href, {
    lazyConnect: true, connectTimeout: 5_000, retryStrategy: index => Math.min(index * 500, 5_000),
    maxRetriesPerRequest: consumer ? null : 1,
    ...(consumer ? {} : { enableOfflineQueue: false, commandTimeout: 5_000, autoResendUnfulfilledCommands: false }),
  });
  redis.on('error', () => log(consumer ? 'Document consumer Redis connection error.' : 'Document producer Redis connection error.'));
  return redis;
}

export function createDocumentQueue(config: QueueConfig, log: QueueLog) {
  const redis = connection(config, false, log);
  try {
    const queue = new Queue<DocumentJob, void>(queueName, {
      connection: redis,
      prefix: config.prefix,
      defaultJobOptions: {
        attempts: jobAttempts, backoff: { type: 'exponential', delay: pollMs },
        removeOnComplete: { age: 86_400, count: 1_000 },
        removeOnFail: { age: 604_800, count: 5_000 },
      },
    });
    queue.on('error', () => log('Document queue error.'));
    // Do not start an add behind a disconnected client's implicit initialization queue.
    let ready = false;
    void queue.waitUntilReady().then(() => { ready = true; }, () => log('Document queue initialization failed.'));
    const assertReady = () => {
      if (!ready || redis.status !== 'ready') throw new Error('Document queue unavailable.');
    };
    const delivery: DispatchQueue = {
      async add(type, job) {
        assertReady();
        await queue.add(type, job, { jobId: job.outboxEventId });
      },
      async lookup(id): Promise<JobPresence> {
        assertReady();
        const job = await queue.getJob(id);
        if (!job) return 'missing';
        const state = await job.getState();
        if (state === 'unknown' || state === 'completed' || state === 'failed') return state;
        return 'pending';
      },
    };
    return { queue, delivery, redis, close: () => queue.close(), disconnect: () => redis.disconnect() };
  } catch (error) {
    redis.disconnect();
    throw error;
  }
}

export function createDocumentWorker(config: QueueConfig, process: Processor<unknown, void>, log: QueueLog) {
  const redis = connection(config, true, log);
  try {
    const worker = new Worker<unknown, void>(queueName, process, {
      connection: redis, prefix: config.prefix, autorun: false, concurrency: 1,
      drainDelay: pollMs / 1_000, lockDuration: leaseMs, maxStalledCount: 1,
    });
    worker.on('error', () => log('Document worker error.'));
    return { worker, close: () => worker.close(), disconnect: () => redis.disconnect() };
  } catch (error) {
    redis.disconnect();
    throw error;
  }
}
