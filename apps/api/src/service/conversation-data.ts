import type { ConversationMessage, MessageCitation as PublicCitation } from '@ai-knowledge-hub/shared';
import { ApiError } from '../errors/api-error.js';
import type { Conversation, Message, MessageCitation, Prisma } from '../generated/prisma/client.js';

export type ConversationScope = Conversation & { knowledgeBase: { archivedAt: Date | null } };

export async function readConversation(db: Prisma.TransactionClient, ownerId: string, id: string): Promise<ConversationScope> {
  const conversation = await db.conversation.findUnique({
    where: { id, ownerId, deletedAt: null },
    include: { knowledgeBase: { select: { archivedAt: true } } },
  });
  if (!conversation) throw new ApiError('CONVERSATION_NOT_FOUND');
  return conversation;
}

export async function lockKnowledgeBase(tx: Prisma.TransactionClient, ownerId: string, id: string) {
  const [base] = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
    SELECT archived_at AS "archivedAt" FROM knowledge_bases
    WHERE id = ${id}::uuid AND owner_id = ${ownerId}::uuid FOR SHARE
  `;
  if (!base) throw new ApiError('KNOWLEDGE_BASE_NOT_FOUND');
  return base;
}

export async function lockConversation(tx: Prisma.TransactionClient, ownerId: string, id: string): Promise<ConversationScope> {
  const { knowledgeBaseId } = await readConversation(tx, ownerId, id);
  // Match the existing document write order. Archive must serialize with conversation and evidence publication.
  const knowledgeBase = await lockKnowledgeBase(tx, ownerId, knowledgeBaseId);
  const [row] = await tx.$queryRaw<Conversation[]>`
    SELECT id, owner_id AS "ownerId", knowledge_base_id AS "knowledgeBaseId", title, auto_title AS "autoTitle", deleted_at AS "deletedAt",
      created_at AS "createdAt", updated_at AS "updatedAt"
    FROM conversations WHERE id = ${id}::uuid AND owner_id = ${ownerId}::uuid
      AND knowledge_base_id = ${knowledgeBaseId}::uuid AND deleted_at IS NULL FOR NO KEY UPDATE
  `;
  if (!row) throw new ApiError('CONVERSATION_NOT_FOUND');
  return { ...row, knowledgeBase };
}

export function requireWritableBase(base: { archivedAt: Date | null }) {
  if (base.archivedAt) throw new ApiError('KNOWLEDGE_BASE_ARCHIVED');
}

export function expireConversationTurns(db: Prisma.TransactionClient, ownerId: string, conversationId: string) {
  return db.$executeRaw`
    UPDATE messages m SET status = 'failed', error_code = 'RAG_GENERATION_TIMEOUT',
      finished_at = clock_timestamp()
    WHERE m.conversation_id = ${conversationId}::uuid AND m.status = 'generating'
      AND m.generation_deadline_at <= clock_timestamp()
      AND EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id AND c.owner_id = ${ownerId}::uuid AND c.deleted_at IS NULL)
  `;
}

export function toMessage(row: Message, citations: PublicCitation[] = []): ConversationMessage {
  return {
    id: row.id, role: row.role, status: row.status, content: row.content, clientMessageId: row.clientMessageId,
    replyToMessageId: row.replyToMessageId, generationDeadlineAt: row.generationDeadlineAt?.toISOString() ?? null,
    finishedAt: row.finishedAt?.toISOString() ?? null, errorCode: row.errorCode, createdAt: row.createdAt.toISOString(),
    citations,
  };
}

export function toCitation(row: MessageCitation, currentVersion?: number): PublicCitation {
  return {
    id: row.id, sourceNumber: row.sourceNumber, sourceDocumentId: row.sourceDocumentId,
    sourceContentVersion: row.sourceContentVersion, sourceTitle: row.sourceTitle, pageNumber: row.pageNumber,
    position: row.position,
    sourceStatus: currentVersion === undefined ? 'removed' : currentVersion === row.sourceContentVersion ? 'current' : 'updated',
  };
}

export async function presentMessages(db: Prisma.TransactionClient, conversation: ConversationScope,
  rows: readonly (Message & { citations: MessageCitation[] })[]) {
  const ids = [...new Set(rows.flatMap(row => row.citations.map(citation => citation.sourceDocumentId)))];
  const sources = ids.length ? await db.document.findMany({
    where: {
      id: { in: ids }, ownerId: conversation.ownerId, knowledgeBaseId: conversation.knowledgeBaseId, deletedAt: null,
    },
    select: { id: true, contentVersion: true },
  }) : [];
  const versions = new Map(sources.map(source => [source.id, source.contentVersion]));
  return rows.map(row => toMessage(row, row.citations.map(citation => toCitation(citation, versions.get(citation.sourceDocumentId)))));
}
