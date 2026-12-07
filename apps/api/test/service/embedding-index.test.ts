import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { describe, it } from 'mocha';
import { resolveAppEnv } from '../../src/config/env.js';
import { assertDocumentChunkSchema, isDocumentIndexConfigured } from '../../src/infrastructure/document-queue/capability.js';
import { embeddingModel, readEmbeddingConfig } from '../../src/infrastructure/embedding/config.js';
import {
  EmbeddingError, SiliconFlowEmbeddingProvider, type EmbeddingMetrics,
} from '../../src/infrastructure/embedding/provider.js';
import { chunkMarkdown, MarkdownChunkLimitError } from '../../src/service/markdown-chunks.js';

const config = readEmbeddingConfig({ EMBEDDING_API_KEY: 'offline-fixture-key' })!;
const vector = (value: number) => Array<number>(1024).fill(value);
const success = (data: unknown) => Response.json({ model: embeddingModel, data, usage: { total_tokens: 21 } });
const liveSignal = () => new AbortController().signal;

describe('Markdown embedding chunks', () => {
  it('preserves heading hierarchy, order, multilingual text and fenced blocks', () => {
    const lines = ['# Vue 3', '## 计算属性', '', '缓存 reactive values 🔍。', '', '~~~ts', '# literal', '', 'const n = 1', '~~~',
      '', '另一个段落。', '', 'Other topic', '-----------', '', 'English'];
    const chunks = chunkMarkdown(lines.join('\r\n'));
    assert.deepEqual(chunks.map(chunk => chunk.position), [0, 1, 2]);
    assert.deepEqual(chunks[1].headingPath, ['# Vue 3', '## 计算属性']);
    assert.equal(chunks[1].content, '# Vue 3\n## 计算属性\n\n缓存 reactive values 🔍。\n\n~~~ts\n# literal\n\nconst n = 1\n~~~\n\n另一个段落。');
    assert.ok(chunks[2].content.endsWith('Other topic\n-----------\n\nEnglish'));
    assert.deepEqual(chunks, chunkMarkdown(lines.join('\n')));
  });

  it('packs paragraphs and preserves complete code fences when within the hard limit', () => {
    const fence = ['~~~ts', 'x'.repeat(850), '~~~'].join('\n');
    const [first, code, last] = chunkMarkdown(['# Example', '', 'intro', '', fence, '', 'outro'].join('\n'));
    assert.ok(first.content.endsWith('intro'));
    assert.ok(code.content.endsWith(fence));
    assert.ok(last.content.endsWith('outro'));
    const indented = ['    ' + 'x'.repeat(448), '', '    ' + 'y'.repeat(448)].join('\n');
    assert.ok(chunkMarkdown('intro\n\n' + indented + '\n\noutro').some(chunk => chunk.content === indented));
  });

  it('splits long Unicode paragraphs and code with bounded overlap and no source gaps', () => {
    const source = ['~~~', '汉字🚀abc'.repeat(510), '~~~'].join('\n');
    for (const value of [source, '汉字🚀abc'.repeat(510)]) {
      const prefix = '## 指南\n\n';
      const chunks = chunkMarkdown(prefix + value);
      assert.ok(chunks.length > 3);
      assert.ok(chunks.every(chunk => chunk.content.startsWith(prefix) && chunk.content.isWellFormed() &&
        [...chunk.content].length <= 1000));
      const fragments = chunks.map(chunk => [...chunk.content.slice(prefix.length)]);
      for (let index = 1; index < fragments.length; index++) {
        assert.deepEqual(fragments[index - 1].slice(-100), fragments[index].slice(0, 100));
      }
      assert.equal(fragments[0].join('') + fragments.slice(1).map(fragment => fragment.slice(100).join('')).join(''), value);
    }
  });

  it('rejects chunk, total input and heading limits explicitly, and accepts blank content', () => {
    assert.deepEqual(chunkMarkdown(' \r\n\u3000\t'), []);
    assert.throws(() => chunkMarkdown('x'.repeat(110_000)), MarkdownChunkLimitError);
    assert.throws(() => chunkMarkdown(Array.from({ length: 129 }, (_, index) => '# ' + index).join('\n')), MarkdownChunkLimitError);
    assert.throws(() => chunkMarkdown('# ' + '标题'.repeat(251)), MarkdownChunkLimitError);
  });
});

describe('SiliconFlow embeddings', () => {
  it('validates configuration without enabling the queue or logging the key', () => {
    const environment = { DOCUMENT_QUEUE_ENABLED: 'true', DATABASE_URL: 'postgresql://offline.invalid/db',
      REDIS_URL: 'rediss://offline.invalid', EMBEDDING_API_KEY: 'offline-fixture-key' };
    assert.equal(isDocumentIndexConfigured(resolveAppEnv(environment, {})), true);
    for (const delta of [
      { DOCUMENT_QUEUE_ENABLED: 'false' }, { EMBEDDING_API_KEY: '' }, { EMBEDDING_DIMENSIONS: '768' },
      { EMBEDDING_MODEL: 'another-model' }, { EMBEDDING_PROVIDER: 'other' }, { EMBEDDING_BASE_URL: 'http://offline.invalid' },
    ]) assert.equal(isDocumentIndexConfigured(resolveAppEnv({ ...environment, ...delta }, {})), false);
    assert.equal(isDocumentIndexConfigured(resolveAppEnv(environment, { NODE_ENV: 'unittest' })), false);
    assert.ok(!JSON.stringify(config).includes('offline-fixture-key'));
  });

  it('requires the expected vector column before probing cosine support', async () => {
    let checks = 0;
    type SchemaProbe = Parameters<typeof assertDocumentChunkSchema>[0];
    const missing = { async $queryRaw<T>() { checks++; return [] as T; } };
    await assert.rejects(assertDocumentChunkSchema(missing as SchemaProbe), /schema is unavailable/);
    assert.equal(checks, 1);
    const valid = { async $queryRaw<T>(sql: TemplateStringsArray) {
      checks++;
      if (sql[0].includes('pg_catalog.pg_attribute')) return [{ type: 'vector(1024)' }] as T;
      assert.match(sql[0], /embedding <=> embedding/);
      return [] as T;
    } };
    await assertDocumentChunkSchema(valid as SchemaProbe);
    assert.equal(checks, 3);
  });

  it('orders vectors by index, posts the requested texts once, and reports only safe batch usage', async () => {
    const metrics: EmbeddingMetrics[] = [];
    const provider = new SiliconFlowEmbeddingProvider(config, value => metrics.push(value), async (url, request) => {
      assert.equal(url, 'https://api.siliconflow.cn/v1/embeddings');
      assert.equal(request?.redirect, 'manual');
      assert.deepEqual(JSON.parse(String(request?.body)), { model: embeddingModel, input: ['first', '第二'], encoding_format: 'float' });
      return success([{ index: 1, embedding: vector(2) }, { index: 0, embedding: vector(1) }]);
    });
    const result = await provider.embedBatch(['first', '第二'], liveSignal());
    assert.deepEqual(result.map(value => value[0]), [1, 2]);
    assert.equal(provider.modelId, 'siliconflow:BAAI/bge-m3');
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].totalTokens, 21);
    assert.equal(metrics[0].inputs, 2);
    assert.ok(metrics[0].requestId && Number.isFinite(metrics[0].durationMs));
    assert.ok(!/offline-fixture-key|first|第二/.test(JSON.stringify(metrics)));
  });

  it('rejects missing, duplicate and invalid indices, dimensions and non-storable vectors', async () => {
    for (const [data, count, code] of [
      [[], 1, 'invalid_response'],
      [[{ index: 1, embedding: vector(1) }], 1, 'invalid_response'],
      [[{ index: 0, embedding: vector(1) }, { index: 0, embedding: vector(1) }], 2, 'invalid_response'],
      [[{ index: 0, embedding: [1] }], 1, 'invalid_dimensions'],
      [[{ index: 0, embedding: vector(0) }], 1, 'invalid_vector'],
      [[{ index: 0, embedding: vector(1e-48) }], 1, 'invalid_vector'],
      [[{ index: 0, embedding: vector(1e40) }], 1, 'invalid_vector'],
      [[{ index: 0, embedding: vector(Infinity) }], 1, 'invalid_vector'],
    ] as const) {
      const provider = new SiliconFlowEmbeddingProvider(config, () => {}, async () => success(data));
      await assert.rejects(provider.embedBatch(Array<string>(count).fill('q'), liveSignal()), { code, retryable: false });
    }
  });

  it('classifies upstream errors using one request, and enforces timeout and cancellation', async () => {
    let calls = 0;
    for (const [status, code, retryable] of [
      [401, 'authentication', false], [403, 'authentication', false], [400, 'invalid_input', false],
      [429, 'rate_limited', true], [503, 'upstream', true],
    ] as const) {
      const provider = new SiliconFlowEmbeddingProvider(config, () => {}, async () => {
        calls++;
        return new Response('private upstream body', { status });
      });
      await assert.rejects(provider.embedQuery('q', liveSignal()), { code, retryable });
    }
    assert.equal(calls, 5);
    const lost = new SiliconFlowEmbeddingProvider(config, () => {}, async () => { throw new TypeError('private reason'); });
    await assert.rejects(lost.embedQuery('q', liveSignal()), new EmbeddingError('network'));
    const stalled = new SiliconFlowEmbeddingProvider(config, () => {}, async (_url, request) => {
      await sleep(200, undefined, { signal: request?.signal ?? undefined });
      return success([]);
    }, 15);
    await assert.rejects(stalled.embedQuery('q', liveSignal()), { code: 'timeout', retryable: true });
    const control = new AbortController();
    const cancelled = stalled.embedQuery('q', control.signal);
    control.abort();
    await assert.rejects(cancelled, { code: 'aborted', retryable: false });
  });
});
