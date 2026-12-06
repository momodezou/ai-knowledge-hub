import type {
  CreateKnowledgeBaseRequest, KnowledgeBase, KnowledgeBaseListResponse, UpdateKnowledgeBaseRequest,
} from '@ai-knowledge-hub/shared';
import { Inject, Provide } from '@midwayjs/core';
import { ApiError } from '../errors/api-error.js';
import type { KnowledgeBase as KnowledgeBaseRecord } from '../generated/prisma/client.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { encodeKnowledgeBaseCursor, type KnowledgeBaseFilters } from '../utils/knowledge-base-validation.js';

function toKnowledgeBase(record: KnowledgeBaseRecord): KnowledgeBase {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    archivedAt: record.archivedAt?.toISOString() ?? null,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

@Provide()
export class KnowledgeBaseService {
  @Inject()
  prisma!: PrismaProvider;

  async list(ownerId: string, { status, search, cursor, limit }: KnowledgeBaseFilters): Promise<KnowledgeBaseListResponse> {
    const rows = await this.prisma.client.knowledgeBase.findMany({
      where: {
        ownerId,
        archivedAt: status === 'active' ? null : { not: null },
        // Prisma contains uses ILIKE on PostgreSQL. Treat SQL wildcard characters as literal text.
        ...(search && { name: { contains: search.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' } }),
        ...(cursor && { OR: [
          { updatedAt: { lt: cursor.updatedAt } },
          { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
        ] }),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    return {
      items: page.map(toKnowledgeBase),
      nextCursor: rows.length > limit ? encodeKnowledgeBaseCursor(page[limit - 1]) : null,
    };
  }

  async create(ownerId: string, input: CreateKnowledgeBaseRequest): Promise<KnowledgeBase> {
    const row = await this.prisma.client.knowledgeBase.create({
      data: { ownerId, name: input.name, description: input.description ?? null },
    });
    return toKnowledgeBase(row);
  }

  async get(ownerId: string, id: string): Promise<KnowledgeBase> {
    const row = await this.prisma.client.knowledgeBase.findUnique({ where: { id, ownerId } });
    if (!row) throw new ApiError('KNOWLEDGE_BASE_NOT_FOUND');
    return toKnowledgeBase(row);
  }

  async update(ownerId: string, id: string, input: UpdateKnowledgeBaseRequest): Promise<KnowledgeBase> {
    const [row] = await this.prisma.client.knowledgeBase.updateManyAndReturn({
      where: { id, ownerId, archivedAt: null },
      data: input.archive ? { archivedAt: new Date() } : { name: input.name, description: input.description },
    });
    if (row) return toKnowledgeBase(row);

    const current = await this.get(ownerId, id);
    if (input.archive) return current;
    throw new ApiError('KNOWLEDGE_BASE_ARCHIVED');
  }
}
