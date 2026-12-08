import { randomUUID } from 'node:crypto';
import { readEventStream } from '@ai-knowledge-hub/shared/sse';
import type { AiCallContext } from '../ai-log-queue.js';
import type { ChatCompletionConfig } from './config.js';

export const chatConcurrency = 2;
export const chatTimeoutMs = 90_000;

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export type ChatCompletionErrorCode = 'aborted' | 'timeout' | 'network' | 'authentication' |
  'rate_limited' | 'upstream' | 'invalid_request' | 'invalid_response' | 'incomplete' | 'busy';

export class ChatCompletionError extends Error {
  constructor(readonly code: ChatCompletionErrorCode) {
    super(`Chat completion failed (${code}).`);
  }
}

interface ChatUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
}

export interface ChatCompletion {
  content: string;
  model: string;
  usage: ChatUsage;
}

export interface ChatCompletionMetrics extends ChatUsage {
  provider: 'siliconflow';
  model: string;
  requestId: string;
  durationMs: number;
  error: ChatCompletionErrorCode | null;
}

export interface ChatCompletionProvider {
  complete(messages: readonly ChatMessage[], signal: AbortSignal, context?: AiCallContext): Promise<ChatCompletion>;
  stream?(messages: readonly ChatMessage[], signal: AbortSignal, onDelta: (delta: string) => void, context?: AiCallContext): Promise<ChatCompletion>;
}

const emptyUsage: ChatUsage = { inputTokens: null, outputTokens: null, totalTokens: null };
const maxContentLength = 12_000;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChatCompletionError('invalid_response');
  return value as Record<string, unknown>;
}

function count(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ChatCompletionError('invalid_response');
  return value;
}

function readUsage(value: unknown): ChatUsage {
  const tokens = value == null ? {} : record(value);
  return { inputTokens: count(tokens.prompt_tokens), outputTokens: count(tokens.completion_tokens), totalTokens: count(tokens.total_tokens) };
}

function validContent(content: unknown): content is string {
  return typeof content === 'string' && !!content.trim() && content.isWellFormed() && !content.includes('\0') &&
    [...content].length <= maxContentLength;
}

function parseCompletion(value: unknown, expectedModel: string): ChatCompletion {
  const { object, model, choices, usage } = record(value);
  if (object !== 'chat.completion' || model !== expectedModel || !Array.isArray(choices) || choices.length !== 1) {
    throw new ChatCompletionError('invalid_response');
  }
  const { finish_reason: finish, index, message } = record(choices[0]);
  if (typeof finish !== 'string' || index !== 0) throw new ChatCompletionError('invalid_response');
  if (finish !== 'stop') throw new ChatCompletionError('incomplete');
  const { role, content, tool_calls: toolCalls, function_call: functionCall } = record(message);
  if (role !== 'assistant' || !validContent(content) ||
    (toolCalls != null && (!Array.isArray(toolCalls) || toolCalls.length !== 0)) || functionCall != null) {
    throw new ChatCompletionError('invalid_response');
  }
  return { content: content.trim(), model, usage: readUsage(usage) };
}

async function readCompletionStream(response: Response, expectedModel: string, signal: AbortSignal,
  onDelta: (delta: string) => void, onUsage: (usage: ChatUsage) => void): Promise<ChatCompletion> {
  if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    void response.body?.cancel().catch(() => undefined);
    throw new ChatCompletionError('invalid_response');
  }
  let content = '';
  let finished = false;
  let usage = emptyUsage;
  for await (const frame of readEventStream(response.body, signal)) {
    if (frame.event === 'error') throw new ChatCompletionError('upstream');
    if (frame.event !== 'message') continue;
    if (frame.data.trim() === '[DONE]') {
      if (!finished) throw new ChatCompletionError('incomplete');
      if (!validContent(content)) throw new ChatCompletionError('invalid_response');
      return { content: content.trim(), model: expectedModel, usage };
    }

    const chunk = record(JSON.parse(frame.data));
    if (chunk.error != null || (typeof chunk.code === 'number' && typeof chunk.message === 'string')) {
      throw new ChatCompletionError('upstream');
    }
    const { object, model, choices } = chunk;
    if (object !== 'chat.completion.chunk' || model !== expectedModel || !Array.isArray(choices) || choices.length > 1) {
      throw new ChatCompletionError('invalid_response');
    }
    if (chunk.usage != null) {
      const reported = readUsage(chunk.usage);
      usage = {
        inputTokens: reported.inputTokens ?? usage.inputTokens,
        outputTokens: reported.outputTokens ?? usage.outputTokens,
        totalTokens: reported.totalTokens ?? usage.totalTokens,
      };
      onUsage(usage);
    }
    if (!choices.length) continue;
    const { index, delta, finish_reason: finish } = record(choices[0]);
    if (finished || index !== 0 || (finish != null && typeof finish !== 'string')) {
      throw new ChatCompletionError('invalid_response');
    }
    if (finish != null && finish !== 'stop') throw new ChatCompletionError('incomplete');
    const part = delta == null && finish === 'stop' ? {} : record(delta);
    if ((part.role != null && part.role !== 'assistant') || part.function_call != null ||
      (part.tool_calls != null && (!Array.isArray(part.tool_calls) || part.tool_calls.length !== 0)) ||
      (part.content != null && typeof part.content !== 'string')) throw new ChatCompletionError('invalid_response');

    if (typeof part.content === 'string' && part.content) {
      content += part.content;
      if (content.length > maxContentLength * 2 || part.content.includes('\0')) throw new ChatCompletionError('invalid_response');
      onDelta(part.content);
    }
    if (finish === 'stop') finished = true;
  }
  throw new ChatCompletionError('incomplete');
}

function classifyStatus(status: number): ChatCompletionErrorCode {
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status === 504) return 'timeout';
  if (status >= 500) return 'upstream';
  return 'invalid_request';
}

export class SiliconFlowChatProvider implements ChatCompletionProvider {
  private active = 0;

  constructor(private readonly config: ChatCompletionConfig, private readonly observe: (metrics: ChatCompletionMetrics, context?: AiCallContext) => void,
    private readonly request: typeof fetch = fetch, private readonly timeoutMs = chatTimeoutMs) {}

  complete(messages: readonly ChatMessage[], signal: AbortSignal, context?: AiCallContext): Promise<ChatCompletion> {
    return this.generate(messages, signal, context);
  }

  stream(messages: readonly ChatMessage[], signal: AbortSignal, onDelta: (delta: string) => void, context?: AiCallContext): Promise<ChatCompletion> {
    return this.generate(messages, signal, context, onDelta);
  }

  private async generate(messages: readonly ChatMessage[], signal: AbortSignal, context?: AiCallContext,
    onDelta?: (delta: string) => void): Promise<ChatCompletion> {
    if (signal.aborted) throw new ChatCompletionError('aborted');
    if (this.active >= chatConcurrency) throw new ChatCompletionError('busy');
    const { provider, model, endpoint, apiKey } = this.config;
    const requestId = randomUUID();
    const started = performance.now();
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, deadline]);
    let error: ChatCompletionErrorCode | null = null;
    let usage = emptyUsage;
    this.active += 1;
    try {
      const response = await this.request(endpoint, {
        method: 'POST', redirect: 'manual', signal: combined,
        headers: {
          Authorization: `Bearer ${apiKey.export().toString()}`, 'Content-Type': 'application/json', 'X-Trace-Id': requestId,
          ...(onDelta && { Accept: 'text/event-stream' }),
        },
        body: JSON.stringify({
          model, messages, stream: onDelta !== undefined, temperature: 0.2, max_tokens: 2048,
          ...(/(?:^|\/)Qwen3(?:[.-]|$)/i.test(model) && { enable_thinking: false }),
        }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ChatCompletionError(classifyStatus(response.status));
      }
      const result = onDelta
        ? await readCompletionStream(response, model, combined, onDelta, reported => { usage = reported; })
        : parseCompletion(await response.json(), model);
      usage = result.usage;
      combined.throwIfAborted();
      return result;
    } catch (cause) {
      error = signal.aborted ? 'aborted' : deadline.aborted ? 'timeout' : cause instanceof ChatCompletionError
        ? cause.code : cause instanceof SyntaxError ? 'invalid_response' : 'network';
      throw new ChatCompletionError(error);
    } finally {
      this.active -= 1;
      this.observe({ provider, model, requestId, durationMs: Math.round(performance.now() - started), ...usage, error }, context);
    }
  }
}
