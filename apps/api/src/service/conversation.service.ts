import type { Conversation, ConversationMessage, PageResponse } from '@ai-knowledge-hub/shared';
import { Inject, Provide } from '@midwayjs/core';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { isDocumentIndexConfigured } from '../infrastructure/document-queue/capability.js';
import { defaultConversationTitle, type ConversationPage } from '../utils/conversation-validation.js';
import { encodeResourceCursor } from '../utils/resource-query.js';
import {
  expireConversationTurns, lockConversation, lockKnowledgeBase, presentMessages, readConversation, requireWritableBase,
  type ConversationScope,
} from './conversation-data.js';

export function generationAvailable() {
  return Boolean(appEnv.chatCompletion && isDocumentIndexConfigured(appEnv));
}

function toConversation(row: ConversationScope): Conversation {
  return {
    id: row.id, title: row.title, knowledgeBaseId: row.knowledgeBaseId,
    archivedAt: row.knowledgeBase.archivedAt?.toISOString() ?? null,
    generationAvailable: generationAvailable(),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

const citations = { citations: { orderBy: { sourceNumber: 'asc' as const } } };

@Provide()
export class ConversationService {
  @Inject() prisma!: PrismaProvider;

  async list(ownerId: string, knowledgeBaseId: string, { cursor, limit }: ConversationPage): Promise<PageResponse<Conversation>> {
    const db = this.prisma.client;
    const knowledgeBase = await db.knowledgeBase.findUnique({
      where: { id: knowledgeBaseId, ownerId }, select: { archivedAt: true },
    });
    if (!knowledgeBase) throw new ApiError('KNOWLEDGE_BASE_NOT_FOUND');
    const rows = await db.conversation.findMany({
      where: {
        ownerId, knowledgeBaseId, deletedAt: null,
        ...(cursor && { OR: [{ updatedAt: { lt: cursor.updatedAt } }, { updatedAt: cursor.updatedAt, id: { lt: cursor.id } }] }),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }], take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map(row => toConversation({ ...row, knowledgeBase })),
      nextCursor: rows.length > limit ? encodeResourceCursor(page[limit - 1]) : null,
    };
  }

  async create(ownerId: string, knowledgeBaseId: string, title?: string): Promise<Conversation> {
    return this.prisma.client.$transaction(async tx => {
      const knowledgeBase = await lockKnowledgeBase(tx, ownerId, knowledgeBaseId);
      requireWritableBase(knowledgeBase);
      const row = await tx.conversation.create({ data: { ownerId, knowledgeBaseId, title: title ?? defaultConversationTitle, autoTitle: title === undefined } });
      return toConversation({ ...row, knowledgeBase });
    });
  }

  async get(ownerId: string, id: string): Promise<Conversation> {
    const db = this.prisma.client;
    const row = await readConversation(db, ownerId, id);
    await expireConversationTurns(db, ownerId, id);
    return toConversation(row);
  }

  async rename(ownerId: string, id: string, title: string): Promise<Conversation> {
    return this.prisma.client.$transaction(async tx => {
      const { knowledgeBase } = await lockConversation(tx, ownerId, id);
      requireWritableBase(knowledgeBase);
      const row = await tx.conversation.update({ where: { id, ownerId, deletedAt: null }, data: { title, autoTitle: false } });
      return toConversation({ ...row, knowledgeBase });
    });
  }

  async remove(ownerId: string, id: string): Promise<void> {
    await this.prisma.client.$transaction(async tx => {
      const { knowledgeBase } = await lockConversation(tx, ownerId, id);
      requireWritableBase(knowledgeBase);
      await expireConversationTurns(tx, ownerId, id);
      const active = await tx.message.findFirst({ where: { conversationId: id, status: 'generating' }, select: { id: true } });
      if (active) throw new ApiError('CONVERSATION_BUSY');
      await tx.conversation.update({ where: { id, ownerId, deletedAt: null }, data: { deletedAt: new Date() } });
    });
  }

  async messages(ownerId: string, id: string, { cursor, limit, clientMessageId }: ConversationPage): Promise<PageResponse<ConversationMessage>> {
    const db = this.prisma.client;
    const scope = await readConversation(db, ownerId, id);
    await expireConversationTurns(db, ownerId, id);
    const owned = { conversationId: id, conversation: { ownerId, deletedAt: null } };
    if (clientMessageId) {
      const user = await db.message.findFirst({ where: { ...owned, role: 'user', clientMessageId }, include: citations });
      if (!user) return { items: [], nextCursor: null };
      const reply = await db.message.findFirst({
        where: { ...owned, role: 'assistant', replyToMessageId: user.id }, include: citations,
      });
      return { items: await presentMessages(db, scope, reply ? [user, reply] : [user]), nextCursor: null };
    }

    const rows = await db.message.findMany({
      where: {
        ...owned,
        ...(cursor && { OR: [{ createdAt: { lt: cursor.updatedAt } }, { createdAt: cursor.updatedAt, id: { lt: cursor.id } }] }),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1, include: citations,
    });
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: await presentMessages(db, scope, page),
      nextCursor: rows.length > limit && last ? encodeResourceCursor({ updatedAt: last.createdAt, id: last.id }) : null,
    };
  }
}
