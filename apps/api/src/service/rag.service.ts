import type { AskConversationRequest, AskConversationResponse, KnowledgeBaseSearchResponse } from '@ai-knowledge-hub/shared';
import { Inject, Logger, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import type { ILogger } from '@midwayjs/logger';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import type { AiCallContext } from '../infrastructure/ai-log-queue.js';
import {
  chatConcurrency, chatTimeoutMs, ChatCompletionError, SiliconFlowChatProvider, type ChatCompletionProvider,
} from '../infrastructure/chat-completion/provider.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { readAskConversation } from '../utils/conversation-validation.js';
import { AiLogService } from './ai-log.service.js';
import { toMessage } from './conversation-data.js';
import { generationAvailable } from './conversation.service.js';
import { buildRagPrompt, insufficientEvidence, parseRagAnswer, previewRagAnswer, retrievalQuery, searchTopK, type RagAnswer } from './rag-context.js';
import { generationErrors, RagState, type GenerationErrorCode, type ReservedTurn } from './rag-state.js';
import { SemanticSearchService, type SemanticSearchInput } from './semantic-search.service.js';

type State = Pick<RagState, 'authorize' | 'reserve' | 'history' | 'publish' | 'settle'>;
type Search = (ownerId: string, knowledgeBaseId: string, input: SemanticSearchInput,
  signal: AbortSignal, context?: AiCallContext) => Promise<KnowledgeBaseSearchResponse>;
type Models = { embeddingId: string; chat: ChatCompletionProvider };

export interface RagProgress {
  start(turn: AskConversationResponse): void;
  delta(text: string): void;
}

function isGenerationError(code: string | null): code is GenerationErrorCode {
  return code !== null && generationErrors.some(value => value === code);
}

function failureCode(error: unknown, client: AbortSignal, deadline: AbortSignal): GenerationErrorCode {
  if (deadline.aborted) return 'RAG_GENERATION_TIMEOUT';
  if (client.aborted) return 'RAG_GENERATION_CANCELLED';
  if (error instanceof ApiError) {
    if (isGenerationError(error.code)) return error.code;
    if (error.code === 'CONVERSATION_NOT_FOUND' || error.code === 'KNOWLEDGE_BASE_NOT_FOUND' ||
      error.code === 'KNOWLEDGE_BASE_ARCHIVED') return 'RAG_CONTEXT_CHANGED';
    if (error.code === 'EMBEDDING_SEARCH_TIMEOUT') return 'RAG_GENERATION_TIMEOUT';
    if (error.code === 'DOCUMENT_INDEX_UNAVAILABLE') return 'RAG_UNAVAILABLE';
  }
  if (error instanceof ChatCompletionError) {
    if (error.code === 'timeout') return 'RAG_GENERATION_TIMEOUT';
    if (error.code === 'busy' || error.code === 'rate_limited') return 'RATE_LIMITED';
  }
  return 'RAG_GENERATION_FAILED';
}

function abortable<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve().then(run).then(
      result => { signal.removeEventListener('abort', abort); resolve(result); },
      error => { signal.removeEventListener('abort', abort); reject(error); },
    );
  });
}

// Generation and publication depend on the caller's signal and durable state, independent of the HTTP response.
export class RagEngine {
  private active = 0;

  constructor(private readonly state: State, private readonly search: Search, private readonly configuredModels: () => Models | undefined) {}

  async ask(ownerId: string, id: string, input: AskConversationRequest, client: AbortSignal,
    progress?: RagProgress): Promise<AskConversationResponse> {
    await this.state.authorize(ownerId, id);
    input = readAskConversation(input);
    const models = this.configuredModels();
    const stream = progress && models?.chat.stream?.bind(models.chat);
    if (!models || (progress && !stream)) throw new ApiError('RAG_UNAVAILABLE');
    if (client.aborted) throw new ApiError('RAG_GENERATION_CANCELLED');
    const capacity = this.active < chatConcurrency;

    if (capacity) this.active += 1;
    try {
      let turn: ReservedTurn;
      try { turn = await this.state.reserve(ownerId, id, input, client, capacity); }
      catch (error) {
        if (client.aborted && !(error instanceof ApiError)) throw new ApiError('RAG_GENERATION_CANCELLED');
        throw error;
      }
      const deadline = AbortSignal.timeout(Math.max(0, Math.min(chatTimeoutMs, +turn.deadline - Date.now())));
      const signal = AbortSignal.any([client, deadline]);
      const context = { userId: ownerId, messageId: turn.assistant.id, deadline };
      try {
        signal.throwIfAborted();
        progress?.start({ userMessage: toMessage(turn.user), assistantMessage: toMessage(turn.assistant) });
        const history = await abortable(signal, () => this.state.history(turn));
        const result = await abortable(signal, () => this.search(ownerId, turn.knowledgeBaseId,
          { query: retrievalQuery(input.content, history), topK: searchTopK }, signal, context));
        const { messages, sources } = buildRagPrompt(input.content, history, result.items);
        let answer: RagAnswer = { content: insufficientEvidence, citations: [] };
        if (sources.length) {
          const completion = await abortable(signal, () => stream && progress
            ? stream(messages, signal, previewRagAnswer(delta => { if (!signal.aborted) progress.delta(delta); }), context)
            : models.chat.complete(messages, signal, context));
          answer = parseRagAnswer(completion.content, sources);
        }
        signal.throwIfAborted();
        return await this.state.publish(turn, answer, sources, models.embeddingId, signal);
      } catch (error) {
        const code = failureCode(error, client, deadline);
        const stored = await this.state.settle(turn, code);
        throw new ApiError(isGenerationError(stored) ? stored : code);
      }
    } finally {
      if (capacity) this.active -= 1;
    }
  }
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class RagService {
  @Inject() prisma!: PrismaProvider;
  @Inject() aiLogs!: AiLogService;
  @Inject() semanticSearch!: SemanticSearchService;
  @Logger() logger!: ILogger;
  private engine?: RagEngine;

  ask(ownerId: string, id: string, input: AskConversationRequest, signal: AbortSignal, progress?: RagProgress) {
    if (!this.engine) {
      const { chatCompletion, embedding } = appEnv;
      const models = generationAvailable() && chatCompletion && embedding ? {
        embeddingId: `${embedding.provider}:${embedding.model}`,
        chat: new SiliconFlowChatProvider(chatCompletion, (metrics, call) => {
          this.logger.info('Chat completion %j', metrics);
          this.aiLogs.observe('chat_completion', metrics, call);
        }),
      } : undefined;
      this.engine = new RagEngine(new RagState(this.prisma.client), this.semanticSearch.search.bind(this.semanticSearch), () => models);
    }
    return this.engine.ask(ownerId, id, input, signal, progress);
  }
}
