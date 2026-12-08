import { randomUUID } from 'node:crypto';
import type { AiCallContext } from '../ai-log-queue.js';
import { embeddingDimensions, type EmbeddingConfig } from './config.js';

export const embeddingBatchSize = 8;
export const embeddingInputLimit = 1000;

type EmbeddingErrorCode = 'aborted' | 'timeout' | 'network' | 'rate_limited' | 'upstream' |
  'authentication' | 'invalid_input' | 'invalid_response' | 'invalid_dimensions' | 'invalid_vector';

export class EmbeddingError extends Error {
  constructor(readonly code: EmbeddingErrorCode) {
    super(`Embedding request failed (${code}).`);
  }

  get retryable() {
    return ['timeout', 'network', 'rate_limited', 'upstream'].includes(this.code);
  }
}

export interface EmbeddingMetrics {
  provider: 'siliconflow';
  model: string;
  requestId: string;
  durationMs: number;
  inputs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  error: EmbeddingErrorCode | null;
}

export interface EmbeddingProvider {
  readonly modelId: string;
  embedBatch(input: readonly string[], signal: AbortSignal, context?: AiCallContext): Promise<readonly (readonly number[])[]>;
  embedQuery(input: string, signal: AbortSignal, context?: AiCallContext): Promise<readonly number[]>;
}

export function validateVector(value: unknown): asserts value is readonly number[] {
  if (!Array.isArray(value)) throw new EmbeddingError('invalid_response');
  if (value.length !== embeddingDimensions) throw new EmbeddingError('invalid_dimensions');
  let nonzero = false;
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isFinite(Math.fround(entry))) throw new EmbeddingError('invalid_vector');
    nonzero ||= Math.fround(entry) !== 0;
  }
  if (!nonzero) throw new EmbeddingError('invalid_vector');
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new EmbeddingError('invalid_response');
  return value as Record<string, unknown>;
}

function tokenCount(value: unknown): number | null {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new EmbeddingError('invalid_response');
  return value;
}

function parseResponse(value: unknown, count: number, model: string) {
  const { data, usage, model: returnedModel } = record(value);
  if (returnedModel !== model || !Array.isArray(data) || data.length !== count) {
    throw new EmbeddingError('invalid_response');
  }
  const vectors = new Array<readonly number[]>(count);
  for (const entry of data) {
    const { index, embedding } = record(entry);
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= count || vectors[index]) {
      throw new EmbeddingError('invalid_response');
    }
    validateVector(embedding);
    vectors[index] = embedding;
  }
  const tokens = usage == null ? {} : record(usage);
  return { vectors, usage: { inputTokens: tokenCount(tokens.prompt_tokens), outputTokens: tokenCount(tokens.completion_tokens),
    totalTokens: tokenCount(tokens.total_tokens) } };
}

function classifyStatus(status: number): EmbeddingErrorCode {
  if (status === 401 || status === 403) return 'authentication';
  if (status === 429) return 'rate_limited';
  if (status === 408 || status >= 500) return 'upstream';
  return 'invalid_input';
}

export class SiliconFlowEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;

  constructor(private readonly config: EmbeddingConfig,
    private readonly observe: (metrics: EmbeddingMetrics, context?: AiCallContext) => void,
    private readonly request: typeof fetch = fetch, private readonly timeoutMs = 10_000) {
    this.modelId = `${config.provider}:${config.model}`;
  }

  async embedQuery(input: string, signal: AbortSignal, context?: AiCallContext) {
    const [vector] = await this.embedBatch([input], signal, context);
    return vector;
  }

  async embedBatch(input: readonly string[], signal: AbortSignal, context?: AiCallContext) {
    if (signal.aborted) throw new EmbeddingError('aborted');
    if (input.length < 1 || input.length > embeddingBatchSize || input.some(text =>
      !text.trim() || !text.isWellFormed() || [...text].length > embeddingInputLimit)) {
      throw new EmbeddingError('invalid_input');
    }

    const { provider, model, endpoint, apiKey } = this.config;
    const requestId = randomUUID();
    const started = performance.now();
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, deadline]);
    let usage: Pick<EmbeddingMetrics, 'inputTokens' | 'outputTokens' | 'totalTokens'> = {
      inputTokens: null, outputTokens: null, totalTokens: null,
    };
    let failure: EmbeddingErrorCode | null = null;
    try {
      const response = await this.request(endpoint, {
        method: 'POST', signal: combined, redirect: 'manual',
        headers: { Authorization: `Bearer ${apiKey.export().toString()}`, 'Content-Type': 'application/json', 'X-Trace-Id': requestId },
        body: JSON.stringify({ model, input, encoding_format: 'float' }),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new EmbeddingError(classifyStatus(response.status));
      }
      const result = parseResponse(await response.json(), input.length, model);
      usage = result.usage;
      combined.throwIfAborted();
      return result.vectors;
    } catch (error) {
      failure = signal.aborted ? 'aborted' : deadline.aborted ? 'timeout' :
        error instanceof EmbeddingError ? error.code : error instanceof SyntaxError ? 'invalid_response' : 'network';
      throw new EmbeddingError(failure);
    } finally {
      this.observe({ provider, model, requestId, durationMs: Math.round(performance.now() - started),
        inputs: input.length, ...usage, error: failure }, context);
    }
  }
}
