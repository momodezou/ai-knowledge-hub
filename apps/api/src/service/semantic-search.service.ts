import type { DocumentSearchHit, KnowledgeBaseSearchResponse } from '@ai-knowledge-hub/shared';
import { Inject, Logger, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import type { ILogger } from '@midwayjs/logger';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import { Prisma } from '../generated/prisma/client.js';
import type { AiCallContext } from '../infrastructure/ai-log-queue.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import type { DatabaseClient } from '../infrastructure/database/prisma.types.js';
import { isDocumentIndexConfigured } from '../infrastructure/document-queue/capability.js';
import { EmbeddingError, SiliconFlowEmbeddingProvider, validateVector, type EmbeddingProvider } from '../infrastructure/embedding/provider.js';
import { AiLogService } from './ai-log.service.js';

export interface SemanticSearchInput {
  query: string;
  topK: number;
}

const maximumConcurrentEmbeddings = 4;

function eligibleChunks(ownerId: string, knowledgeBaseId: string, model: string) {
  return Prisma.sql`
    FROM document_chunks c
    JOIN documents d ON d.id = c.document_id AND c.content_version = d.content_version
    JOIN knowledge_bases b ON b.id = d.knowledge_base_id AND b.owner_id = d.owner_id
    WHERE b.id = ${knowledgeBaseId}::uuid AND d.owner_id = ${ownerId}::uuid
      AND b.archived_at IS NULL AND d.deleted_at IS NULL AND d.status = 'ready'
      AND d.indexed_version = d.content_version AND c.embedding_model = ${model}
  `;
}

export class SemanticSearch {
  private activeEmbeddings = 0;

  constructor(private readonly db: DatabaseClient, private readonly provider?: EmbeddingProvider) {}

  async search(ownerId: string, knowledgeBaseId: string, input: SemanticSearchInput,
    signal: AbortSignal, context: AiCallContext = { userId: ownerId }): Promise<KnowledgeBaseSearchResponse> {
    const base = await this.db.knowledgeBase.findUnique({
      where: { id: knowledgeBaseId, ownerId }, select: { archivedAt: true },
    });
    if (!base) throw new ApiError('KNOWLEDGE_BASE_NOT_FOUND');
    if (base.archivedAt) throw new ApiError('KNOWLEDGE_BASE_ARCHIVED');
    if (!this.provider) throw new ApiError('DOCUMENT_INDEX_UNAVAILABLE');

    const eligible = eligibleChunks(ownerId, knowledgeBaseId, this.provider.modelId);
    let candidates;
    try {
      [candidates] = await this.db.$queryRaw<{ present: boolean }[]>(
        Prisma.sql`SELECT EXISTS (SELECT 1 ${eligible}) AS present`);
    } catch {
      throw new ApiError('DOCUMENT_INDEX_UNAVAILABLE');
    }
    if (!candidates?.present) return { items: [] };

    const vector = JSON.stringify(await this.embed(input.query, signal, this.provider, context));
    const items = await this.db.$queryRaw<DocumentSearchHit[]>(Prisma.sql`
      SELECT c.id AS "chunkId", d.id AS "documentId", d.file_name AS "documentTitle",
        c.content_version AS "contentVersion", c.position, c.content, c.page_number AS "pageNumber",
        1 - (c.embedding <=> ${vector}::vector(1024)) AS similarity
      ${eligible}
      ORDER BY (c.embedding <=> ${vector}::vector(1024)) ASC, c.id ASC LIMIT ${input.topK}
    `);
    return { items };
  }

  private async embed(query: string, signal: AbortSignal, provider: EmbeddingProvider, context: AiCallContext) {
    if (signal.aborted) throw new ApiError('EMBEDDING_SEARCH_TIMEOUT');
    if (this.activeEmbeddings >= maximumConcurrentEmbeddings) throw new ApiError('RATE_LIMITED');
    this.activeEmbeddings += 1;
    try {
      const vector = await provider.embedQuery(query, signal, context);
      signal.throwIfAborted();
      validateVector(vector);
      return vector;
    } catch (error) {
      if (signal.aborted || (error instanceof EmbeddingError && error.code === 'timeout')) {
        throw new ApiError('EMBEDDING_SEARCH_TIMEOUT');
      }
      if (error instanceof EmbeddingError && error.code === 'rate_limited') throw new ApiError('RATE_LIMITED');
      throw new ApiError('EMBEDDING_SEARCH_FAILED');
    } finally {
      this.activeEmbeddings -= 1;
    }
  }
}

@Provide()
@Scope(ScopeEnum.Singleton)
export class SemanticSearchService {
  @Inject() prisma!: PrismaProvider;
  @Inject() aiLogs!: AiLogService;
  @Logger() logger!: ILogger;
  private searcher?: SemanticSearch;

  search(ownerId: string, knowledgeBaseId: string, input: SemanticSearchInput, signal: AbortSignal, context?: AiCallContext) {
    if (!this.searcher) {
      const provider = appEnv.embedding && isDocumentIndexConfigured(appEnv)
        ? new SiliconFlowEmbeddingProvider(appEnv.embedding, (metrics, call) => {
          this.logger.info('Embedding call %j', metrics);
          this.aiLogs.observe('query_embedding', metrics, call);
        })
        : undefined;
      this.searcher = new SemanticSearch(this.prisma.client, provider);
    }
    return this.searcher.search(ownerId, knowledgeBaseId, input, signal, context);
  }
}
