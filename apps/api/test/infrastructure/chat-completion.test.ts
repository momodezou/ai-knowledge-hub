import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { defaultChatModel, readChatCompletionConfig } from '../../src/infrastructure/chat-completion/config.js';
import { SiliconFlowChatProvider, type ChatCompletionMetrics } from '../../src/infrastructure/chat-completion/provider.js';

const secret = 'offline-test-key';
const config = readChatCompletionConfig({ LLM_API_KEY: secret })!;
const messages = [{ role: 'user' as const, content: 'fixture prompt' }];
const envelope = (content: string | null = 'fixture answer', finish = 'stop') => ({
  object: 'chat.completion', model: defaultChatModel,
  choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content, reasoning_content: 'private reasoning' } }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});
const signal = () => new AbortController().signal;

describe('SiliconFlow non-streaming chat completion', () => {
  it('requires safe configuration and sends the expected parameters without leaking request data to metrics', async () => {
    for (const values of [{}, { LLM_API_KEY: 'two words' }, { LLM_PROVIDER: 'other', LLM_API_KEY: secret },
      { LLM_BASE_URL: 'https://name:pass@example.invalid', LLM_API_KEY: secret }]) {
      assert.equal(readChatCompletionConfig(values), undefined);
    }
    const metrics: ChatCompletionMetrics[] = [];
    const provider = new SiliconFlowChatProvider(config, item => metrics.push(item), async (url, init) => {
      assert.equal(url, 'https://api.siliconflow.cn/v1/chat/completions');
      assert.equal(init?.method, 'POST');
      assert.equal(init?.redirect, 'manual');
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + secret);
      assert.deepEqual(JSON.parse(String(init?.body)), {
        model: defaultChatModel, messages, stream: false, temperature: 0.2, max_tokens: 2048, enable_thinking: false,
      });
      return Response.json(envelope());
    });
    assert.deepEqual(await provider.complete(messages, signal()), {
      content: 'fixture answer', model: defaultChatModel, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    assert.equal(metrics.length, 1);
    assert.equal(metrics[0].totalTokens, 15);
    assert.equal(metrics[0].error, null);
    for (const privateValue of [secret, 'fixture prompt', 'fixture answer', 'private reasoning']) {
      assert.ok(!JSON.stringify(metrics).includes(privateValue));
    }
  });

  it('classifies authentication, limit, upstream, network and malformed or incomplete results without retry', async () => {
    const cases: [string, typeof fetch][] = [
      ['authentication', async () => new Response('sensitive error', { status: 401 })],
      ['rate_limited', async () => new Response('', { status: 429 })],
      ['upstream', async () => new Response('', { status: 503 })],
      ['network', async () => { throw new TypeError('sensitive failure'); }],
      ['invalid_response', async () => new Response('not JSON')],
      ['invalid_response', async () => Response.json(envelope(null))],
      ['invalid_response', async () => Response.json({ ...envelope(), model: 'other' })],
      ['incomplete', async () => Response.json(envelope('truncated', 'length'))],
      ['incomplete', async () => Response.json(envelope('tool result', 'tool_calls'))],
    ];
    for (const [code, request] of cases) {
      const metrics: ChatCompletionMetrics[] = [];
      const provider = new SiliconFlowChatProvider(config, item => metrics.push(item), request);
      await assert.rejects(provider.complete(messages, signal()), { code });
      assert.deepEqual(metrics.map(item => item.error), [code]);
      assert.ok(!JSON.stringify(metrics).includes('sensitive'));
    }
  });

  it('enforces concurrent request capacity and passes external abort and timeout upstream', async () => {
    const controller = new AbortController();
    const metrics: ChatCompletionMetrics[] = [];
    const provider = new SiliconFlowChatProvider(config, item => metrics.push(item), async (_, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }), 25);
    const one = provider.complete(messages, controller.signal);
    const two = provider.complete(messages, signal());
    await assert.rejects(provider.complete(messages, signal()), { code: 'busy' });
    controller.abort();
    const hold = setTimeout(() => undefined, 100);
    try {
      await Promise.all([assert.rejects(one, { code: 'aborted' }), assert.rejects(two, { code: 'timeout' })]);
    } finally { clearTimeout(hold); }
    assert.deepEqual(metrics.map(item => item.error), ['aborted', 'timeout']);
  });
});
