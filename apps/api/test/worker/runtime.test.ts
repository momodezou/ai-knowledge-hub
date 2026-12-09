import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import type { DatabaseClient } from '../../src/infrastructure/database/prisma.types.js';
import { startDocumentQueue } from '../../src/worker/document-runtime.js';
import { WorkerRuntime } from '../../src/worker/runtime.js';

describe('WorkerRuntime', () => {
  it('imports the entry without installing lifecycle listeners', async () => {
    const signals = ['SIGINT', 'SIGTERM', 'beforeExit'] as const;
    const before = signals.map(signal => process.listenerCount(signal));

    await import('../../src/worker/main.js');

    assert.deepEqual(signals.map(signal => process.listenerCount(signal)), before);
  });

  it('starts and stops without a consumer', async () => {
    const runtime = new WorkerRuntime();

    await runtime.start();

    assert.deepEqual(await runtime.stop(), []);
  });

  it('opens no database or Redis resources without a registered task handler', () => {
    const inactive = new Proxy({}, { get() { throw new Error('Unexpected resource use'); } });
    const result = startDocumentQueue(() => { throw new Error('Unexpected cleanup registration'); },
      inactive as DatabaseClient, { redisUrl: '', prefix: '' }, new Map(), () => {}, { mode: 'global' });
    assert.equal(result, undefined);
  });

  it('rejects an empty isolation scope or a shared queue before opening resources', () => {
    const inactive = new Proxy({}, { get() { throw new Error('Unexpected resource use'); } }) as DatabaseClient;
    const register = () => { throw new Error('Unexpected cleanup registration'); };
    const ownerId = '00000000-0000-4000-8000-000000000001';
    const handlers = new Map([['reindex_document' as const, async () => {}]]);
    const config = { redisUrl: '', prefix: 'akh-development' };
    assert.throws(() => startDocumentQueue(register, inactive, config, handlers, () => {},
      { mode: 'isolated', ownerId, outboxEventIds: [] }), /non-empty list/);
    assert.throws(() => startDocumentQueue(register, inactive, config, handlers, () => {},
      { mode: 'isolated', ownerId, outboxEventIds: [ownerId] }), /dedicated queue prefix/);
  });

  it('initializes once and shares shutdown across repeated calls', async () => {
    const calls: string[] = [];
    const runtime = new WorkerRuntime(register => {
      calls.push('start');
      register('dependency', () => { calls.push('dependency'); });
      register('consumer', async () => {
        await Promise.resolve();
        calls.push('consumer');
      });
    });

    assert.equal(runtime.start(), runtime.start());
    await runtime.start();
    const shutdown = runtime.stop();
    assert.equal(runtime.stop(), shutdown);
    await shutdown;
    assert.equal(runtime.stop(), shutdown);

    assert.deepEqual(calls, ['start', 'consumer', 'dependency']);
  });

  it('keeps releasing resources when a cleanup hook fails', async () => {
    const calls: string[] = [];
    const runtime = new WorkerRuntime(register => {
      register('dependency', () => { calls.push('dependency'); });
      register('consumer', () => {
        calls.push('consumer');
        throw new Error('cleanup fixture failed');
      });
    });

    await runtime.start();

    assert.deepEqual(await runtime.stop(), ['consumer']);
    assert.deepEqual(calls, ['consumer', 'dependency']);
  });

  it('cleans up resources acquired by an in-flight startup that fails', async () => {
    const ready = Promise.withResolvers<void>();
    const calls: string[] = [];
    const runtime = new WorkerRuntime(async register => {
      await ready.promise;
      register('dependency', () => { calls.push('dependency'); });
      throw new Error('startup fixture failed');
    });

    const startup = assert.rejects(runtime.start(), /startup fixture failed/);
    const shutdown = runtime.stop();
    ready.resolve();

    await startup;
    assert.deepEqual(await shutdown, []);
    assert.deepEqual(calls, ['dependency']);
  });
});
