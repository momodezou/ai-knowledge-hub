import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'mocha';
import type { Prisma } from '../../src/generated/prisma/client.js';
import { aiLogCapacity, aiLogConcurrency, AiLogQueue, type AiCallMetrics } from '../../src/infrastructure/ai-log-queue.js';
import { SiliconFlowEmbeddingProvider } from '../../src/infrastructure/embedding/provider.js';
import { readEmbeddingConfig } from '../../src/infrastructure/embedding/config.js';

const metrics = (error: string | null = null): AiCallMetrics => ({
  provider: 'siliconflow', model: 'fixture', requestId: randomUUID(), durationMs: 7,
  inputTokens: null, outputTokens: null, totalTokens: null, error,
});

describe('AI usage log transport', () => {
  it('bounds pending work and drains before shutdown, rejecting new rows after close', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let active = 0;
    let maxActive = 0;
    let written = 0;
    const warnings: string[] = [];
    const queue = new AiLogQueue(async () => {
      active += 1;
      maxActive = Math.max(active, maxActive);
      if (active === aiLogConcurrency) started.resolve();
      await release.promise;
      written += 1;
      active -= 1;
    }, reason => warnings.push(reason));
    const userId = randomUUID();
    for (let i = 0; i <= aiLogCapacity; i += 1) queue.observe('query_embedding', metrics(), { userId });
    await started.promise;
    assert.equal(written, 0);
    const closing = queue.close();
    assert.equal(queue.close(), closing);
    queue.observe('query_embedding', metrics(), { userId });
    release.resolve();
    await closing;
    assert.equal(maxActive, aiLogConcurrency);
    assert.equal(written, aiLogCapacity);
    assert.deepEqual(warnings, ['capacity', 'shutdown']);
  });

  it('isolates a failed write and maps monitored deadline expiry and cancellation separately', async () => {
    const rows: Prisma.AiLogUncheckedCreateInput[] = [];
    const warnings: string[] = [];
    const queue = new AiLogQueue(async row => {
      if (row.operation === 'document_embedding') throw new Error('fixture private connection string');
      rows.push(row);
    }, reason => warnings.push(reason));
    const userId = randomUUID();
    const messageId = randomUUID();
    queue.observe('document_embedding', metrics(), { userId, taskId: randomUUID() });
    queue.observe('chat_completion', metrics('aborted'), { userId, messageId });
    queue.observe('query_embedding', metrics('aborted'), { userId, messageId, deadline: AbortSignal.abort() });
    await queue.close();
    assert.deepEqual(warnings, ['write_failed']);
    assert.deepEqual(rows.map(row => [row.userId, row.messageId, row.status, row.errorCode, row.inputTokens]), [
      [userId, messageId, 'cancelled', 'aborted', null],
      [userId, messageId, 'failed', 'timeout', null],
    ]);
  });

  it('records the application trace ID, explicit upstream usage and per-call context', async () => {
    const config = readEmbeddingConfig({ EMBEDDING_API_KEY: 'fixture-key' })!;
    const userId = randomUUID();
    const messageId = randomUUID();
    let sentTrace: string | null = null;
    let recorded: Prisma.AiLogUncheckedCreateInput | undefined;
    const queue = new AiLogQueue(async row => { recorded = row; }, () => assert.fail('unexpected usage drop'));
    const vector = Array.from({ length: 1024 }, (_, index) => index === 0 ? 1 : 0);
    const provider = new SiliconFlowEmbeddingProvider(config, (value, context) => queue.observe('query_embedding', value, context),
      async (_input, init) => {
        sentTrace = new Headers(init?.headers).get('X-Trace-Id');
        return Response.json({ id: 'supplier-id', model: config.model, data: [{ index: 0, embedding: vector }],
          usage: { total_tokens: 13 } });
      });
    assert.deepEqual(await provider.embedQuery('fixture', new AbortController().signal, { userId, messageId }), vector);
    await queue.close();
    assert.equal(recorded?.requestId, sentTrace);
    assert.equal(recorded?.userId, userId);
    assert.equal(recorded?.messageId, messageId);
    assert.equal(recorded?.inputTokens, null);
    assert.equal(recorded?.outputTokens, null);
    assert.equal(recorded?.totalTokens, 13);
    assert.equal(recorded?.status, 'success');
  });
});
