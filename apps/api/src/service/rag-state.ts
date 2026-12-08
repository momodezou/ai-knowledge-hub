import { randomUUID } from 'node:crypto';
import type { AskConversationRequest, AskConversationResponse } from '@ai-knowledge-hub/shared';
import { ApiError } from '../errors/api-error.js';
import { Prisma, type Message } from '../generated/prisma/client.js';
import type { DatabaseClient } from '../infrastructure/database/prisma.types.js';
import { chatTimeoutMs } from '../infrastructure/chat-completion/provider.js';
import {
  expireConversationTurns, lockConversation, readConversation, requireWritableBase, toCitation, toMessage,
} from './conversation-data.js';
import { historyRounds, type HistoryRound, type RagAnswer, type RagSource } from './rag-context.js';

export const generationErrors = [
  'RAG_UNAVAILABLE', 'RAG_GENERATION_FAILED', 'RAG_INVALID_ANSWER', 'RAG_GENERATION_TIMEOUT',
  'RAG_GENERATION_CANCELLED', 'RAG_CONTEXT_CHANGED', 'RATE_LIMITED',
] as const;
export type GenerationErrorCode = typeof generationErrors[number];

export interface ReservedTurn {
  conversationId: string;
  ownerId: string;
  knowledgeBaseId: string;
  deadline: Date;
  user: Message;
  assistant: Message;
}

async function validateSources(tx: Prisma.TransactionClient, turn: ReservedTurn, sources: readonly RagSource[], model: string) {
  if (!sources.length) return;
  const documents = [...new Set(sources.map(source => source.documentId))];
  const locked = await tx.$queryRaw<{ id: string; version: number }[]>(Prisma.sql`
    SELECT id, content_version AS version FROM documents
    WHERE id IN (${Prisma.join(documents.map(id => Prisma.sql`${id}::uuid`))})
      AND owner_id = ${turn.ownerId}::uuid AND knowledge_base_id = ${turn.knowledgeBaseId}::uuid
      AND deleted_at IS NULL AND status = 'ready' AND indexed_version = content_version
    ORDER BY id FOR SHARE
  `);
  const versions = new Map(locked.map(row => [row.id, row.version]));
  if (sources.some(source => versions.get(source.documentId) !== source.contentVersion)) throw new ApiError('RAG_CONTEXT_CHANGED');
  const chunks = await tx.$queryRaw<{
    id: string; documentId: string; version: number; content: string; position: number; pageNumber: number | null;
  }[]>(Prisma.sql`
    SELECT id, document_id AS "documentId", content_version AS version, content, position, page_number AS "pageNumber"
    FROM document_chunks WHERE id IN (${Prisma.join(sources.map(source => Prisma.sql`${source.chunkId}::uuid`))})
      AND embedding_model = ${model}
    ORDER BY id FOR SHARE
  `);
  const byId = new Map(chunks.map(chunk => [chunk.id, chunk]));
  if (sources.some(source => {
    const chunk = byId.get(source.chunkId);
    return !chunk || chunk.documentId !== source.documentId || chunk.version !== source.contentVersion ||
      chunk.content !== source.content || chunk.position !== source.position || chunk.pageNumber !== source.pageNumber;
  })) throw new ApiError('RAG_CONTEXT_CHANGED');
}

export class RagState {
  constructor(private readonly db: DatabaseClient) {}

  async authorize(ownerId: string, id: string) {
    const scope = await readConversation(this.db, ownerId, id);
    requireWritableBase(scope.knowledgeBase);
  }

  async reserve(ownerId: string, id: string, input: AskConversationRequest, signal: AbortSignal, capacity = true): Promise<ReservedTurn> {
    const result = await this.db.$transaction(async tx => {
      const scope = await lockConversation(tx, ownerId, id);
      requireWritableBase(scope.knowledgeBase);
      signal.throwIfAborted();
      await expireConversationTurns(tx, ownerId, id);
      const duplicate = await tx.message.findFirst({
        where: { conversationId: id, role: 'user', clientMessageId: input.clientMessageId }, select: { id: true },
      });
      if (duplicate) return { conflict: 'MESSAGE_ALREADY_SUBMITTED' } as const;
      const generating = await tx.message.findFirst({ where: { conversationId: id, status: 'generating' }, select: { id: true } });
      if (generating) return { conflict: 'CONVERSATION_BUSY' } as const;
      if (!capacity) return { conflict: 'RATE_LIMITED' } as const;

      const previous = await tx.message.findFirst({
        where: { conversationId: id }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true },
      });
      const [clock] = await tx.$queryRaw<{ now: Date }[]>`SELECT date_trunc('milliseconds', clock_timestamp()) AS now`;
      const createdAt = new Date(Math.max(+clock.now, previous ? +previous.createdAt + 1 : 0));
      const deadline = new Date(+createdAt + chatTimeoutMs);
      // IDs order the two messages sharing one millisecond. Later turns use a strictly newer timestamp.
      const [userId, assistantId] = [randomUUID(), randomUUID()].sort();
      const user = await tx.message.create({
        data: {
          id: userId, conversationId: id, role: 'user', status: 'completed', content: input.content,
          clientMessageId: input.clientMessageId, createdAt, finishedAt: createdAt,
        },
      });
      const assistant = await tx.message.create({
        data: {
          id: assistantId, conversationId: id, role: 'assistant', status: 'generating',
          replyToMessageId: userId, replyToRole: 'user', createdAt, generationDeadlineAt: deadline,
        },
      });
      const title = scope.autoTitle
        ? [...input.content.replace(/\s+/gu, ' ')].slice(0, 40).join('') : scope.title;
      await tx.conversation.update({ where: { id, ownerId, deletedAt: null }, data: { title, autoTitle: false, updatedAt: createdAt } });
      return { turn: { conversationId: id, ownerId, knowledgeBaseId: scope.knowledgeBaseId, deadline, user, assistant } };
    });
    if (!result.turn) throw new ApiError(result.conflict);
    return result.turn;
  }

  async history(turn: ReservedTurn): Promise<HistoryRound[]> {
    const rows = await this.db.message.findMany({
      where: {
        conversationId: turn.conversationId, conversation: { ownerId: turn.ownerId, deletedAt: null },
        role: 'assistant', status: 'completed', createdAt: { lt: turn.user.createdAt },
      },
      select: { content: true, replyTo: { select: { content: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: historyRounds,
    });
    return rows.flatMap(row => row.content && row.replyTo?.content ? [{ question: row.replyTo.content, answer: row.content }] : []);
  }

  async publish(turn: ReservedTurn, answer: RagAnswer, sources: readonly RagSource[], model: string,
    signal: AbortSignal): Promise<AskConversationResponse> {
    return this.db.$transaction(async tx => {
      const scope = await lockConversation(tx, turn.ownerId, turn.conversationId);
      if (scope.knowledgeBase.archivedAt || scope.knowledgeBaseId !== turn.knowledgeBaseId) throw new ApiError('RAG_CONTEXT_CHANGED');
      await validateSources(tx, turn, sources, model);
      signal.throwIfAborted();
      const [finished] = await tx.$queryRaw<{ finishedAt: Date }[]>`
        UPDATE messages SET content = ${answer.content}, status = 'completed', finished_at = clock_timestamp()
        WHERE id = ${turn.assistant.id}::uuid AND conversation_id = ${turn.conversationId}::uuid
          AND role = 'assistant' AND status = 'generating' AND generation_deadline_at > clock_timestamp()
        RETURNING finished_at AS "finishedAt"
      `;
      if (!finished) throw new ApiError('RAG_GENERATION_TIMEOUT');
      const citations = answer.citations.map(source => ({
        id: randomUUID(), messageId: turn.assistant.id, messageRole: 'assistant' as const, messageStatus: 'completed' as const,
        chunkId: source.chunkId, sourceNumber: source.sourceNumber, sourceDocumentId: source.documentId,
        sourceContentVersion: source.contentVersion, sourceTitle: source.documentTitle,
        pageNumber: source.pageNumber, position: source.position,
      }));
      if (citations.length) await tx.messageCitation.createMany({ data: citations });
      await tx.conversation.update({
        where: { id: turn.conversationId, ownerId: turn.ownerId, deletedAt: null }, data: { updatedAt: finished.finishedAt },
      });
      const assistant = await tx.message.findUniqueOrThrow({ where: { id: turn.assistant.id, conversationId: turn.conversationId } });
      signal.throwIfAborted();
      return {
        userMessage: toMessage(turn.user),
        assistantMessage: toMessage(assistant, citations.map(citation => toCitation(citation, citation.sourceContentVersion))),
      };
    });
  }

  async settle(turn: ReservedTurn, code: GenerationErrorCode): Promise<string | null> {
    const status = code === 'RAG_GENERATION_CANCELLED' ? 'cancelled' : 'failed';
    const [row] = await this.db.$queryRaw<{ errorCode: string }[]>`
      WITH instant AS (SELECT clock_timestamp() AS now)
      UPDATE messages m SET status = CASE WHEN m.generation_deadline_at <= instant.now THEN 'failed'::"MessageStatus"
        ELSE ${status}::"MessageStatus" END,
        error_code = CASE WHEN m.generation_deadline_at <= instant.now THEN 'RAG_GENERATION_TIMEOUT' ELSE ${code} END,
        finished_at = instant.now
      FROM instant WHERE m.id = ${turn.assistant.id}::uuid AND m.conversation_id = ${turn.conversationId}::uuid
        AND m.role = 'assistant' AND m.status = 'generating'
        AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id AND c.owner_id = ${turn.ownerId}::uuid)
      RETURNING error_code AS "errorCode"
    `;
    if (row) return row.errorCode;
    const current = await this.db.message.findUnique({
      where: { id: turn.assistant.id, conversationId: turn.conversationId, conversation: { ownerId: turn.ownerId } },
      select: { errorCode: true },
    });
    return current?.errorCode ?? null;
  }
}
