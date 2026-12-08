import { randomUUID } from 'node:crypto';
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
  complete(messages: readonly ChatMessage[], signal: AbortSignal): Promise<ChatCompletion>;
}

const emptyUsage: ChatUsage = { inputTokens: null, outputTokens: null, totalTokens: null };

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ChatCompletionError('invalid_response');
  return value as Record<string, unknown>;
}

function count(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ChatCompletionError('invalid_response');
  return value;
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
  if (role !== 'assistant' || typeof content !== 'string' || !content.trim() || !content.isWellFormed() ||
    content.includes('\0') || [...content].length > 12_000 ||
    (toolCalls != null && (!Array.isArray(toolCalls) || toolCalls.length !== 0)) || functionCall != null) {
    throw new ChatCompletionError('invalid_response');
  }
  const tokens = usage == null ? {} : record(usage);
  return {
    content: content.trim(), model,
    usage: { inputTokens: count(tokens.prompt_tokens), outputTokens: count(tokens.completion_tokens), totalTokens: count(tokens.total_tokens) },
  };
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

  constructor(private readonly config: ChatCompletionConfig, private readonly observe: (metrics: ChatCompletionMetrics) => void,
    private readonly request: typeof fetch = fetch, private readonly timeoutMs = chatTimeoutMs) {}

  async complete(messages: readonly ChatMessage[], signal: AbortSignal): Promise<ChatCompletion> {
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
        headers: { Authorization: `Bearer ${apiKey.export().toString()}`, 'Content-Type': 'application/json', 'X-Trace-Id': requestId },
        body: JSON.stringify({
          model, messages, stream: false, temperature: 0.2, max_tokens: 2048,
          ...(/(?:^|\/)Qwen3(?:[.-]|$)/i.test(model) && { enable_thinking: false }),
        }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new ChatCompletionError(classifyStatus(response.status));
      }
      const result = parseCompletion(await response.json(), model);
      combined.throwIfAborted();
      usage = result.usage;
      return result;
    } catch (cause) {
      error = signal.aborted ? 'aborted' : deadline.aborted ? 'timeout' : cause instanceof ChatCompletionError
        ? cause.code : cause instanceof SyntaxError ? 'invalid_response' : 'network';
      throw new ChatCompletionError(error);
    } finally {
      this.active -= 1;
      this.observe({ provider, model, requestId, durationMs: Math.round(performance.now() - started), ...usage, error });
    }
  }
}
