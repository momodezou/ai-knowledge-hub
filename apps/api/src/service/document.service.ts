import type {
  CreateMarkdownDocumentRequest, DocumentListResponse, DocumentMetadata, DocumentRetryResponse, MarkdownContentResponse,
  MarkdownWriteResponse, SaveMarkdownDocumentRequest,
} from '@ai-knowledge-hub/shared';
import { Inject, Provide } from '@midwayjs/core';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import type { Document as DocumentRecord, Prisma } from '../generated/prisma/client.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { assertDocumentChunkSchema, isDocumentIndexConfigured } from '../infrastructure/document-queue/capability.js';
import type { DocumentFilters } from '../utils/document-validation.js';
import { encodeResourceCursor, escapeLike } from '../utils/resource-query.js';

type DocumentMetadataRecord = Omit<DocumentRecord, 'ownerId' | 'objectKey' | 'deletedAt'>;

function toDocument(row: DocumentMetadataRecord, hasSearchableContent?: boolean): DocumentMetadata {
  return {
    id: row.id, knowledgeBaseId: row.knowledgeBaseId, fileName: row.fileName, sourceType: row.sourceType,
    mimeType: row.mimeType, sizeBytes: row.sizeBytes, contentVersion: row.contentVersion,
    indexedVersion: row.indexedVersion, status: row.status, errorCode: row.errorCode,
    indexingAvailable: isDocumentIndexConfigured(appEnv),
    ...(hasSearchableContent === undefined ? {} : { hasSearchableContent }),
    createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
  };
}

async function lockWritableKnowledgeBase(tx: Prisma.TransactionClient, ownerId: string, id: string) {
  // A row-level share lock conflicts with the knowledge base archive UPDATE until this transaction ends.
  const [base] = await tx.$queryRaw<{ archivedAt: Date | null }[]>`
    SELECT archived_at AS "archivedAt"
    FROM knowledge_bases
    WHERE id = ${id}::uuid AND owner_id = ${ownerId}::uuid
    FOR SHARE
  `;
  if (!base) throw new ApiError('KNOWLEDGE_BASE_NOT_FOUND');
  if (base.archivedAt) throw new ApiError('KNOWLEDGE_BASE_ARCHIVED');
}

async function stageMarkdownVersion(tx: Prisma.TransactionClient, document: DocumentRecord, content: string) {
  const { id: documentId, ownerId, contentVersion } = document;
  await tx.documentMarkdownVersion.create({ data: { documentId, contentVersion, content } });
  return { ...toDocument(document), ...await enqueueReindex(tx, ownerId, documentId, contentVersion) };
}

async function enqueueReindex(tx: Prisma.TransactionClient, ownerId: string, documentId: string, contentVersion: number) {
  const task = await tx.asyncTask.create({
    data: { ownerId, resourceId: documentId, resourceVersion: contentVersion, type: 'reindex_document', status: 'queued' },
    select: { id: true },
  });
  await tx.outboxEvent.create({
    data: { taskId: task.id, documentId, contentVersion, eventType: 'reindex_document', state: 'pending' },
  });
  return { taskId: task.id };
}

async function countPublishedChunks(client: Prisma.TransactionClient, ownerId: string,
  documents: readonly DocumentMetadataRecord[]) {
  const versions = documents.filter(row => row.status === 'ready' && row.contentVersion === row.indexedVersion)
    .map(row => ({ documentId: row.id, contentVersion: row.contentVersion }));
  if (!versions.length) return new Map<string, boolean>();
  const indexed = await client.documentMarkdownVersion.findMany({
    where: { OR: versions, document: { is: { ownerId, deletedAt: null } } },
    select: { documentId: true, _count: { select: { chunks: true } } },
  });
  return new Map(indexed.map(row => [row.documentId, row._count.chunks > 0]));
}

@Provide()
export class DocumentService {
  @Inject()
  prisma!: PrismaProvider;

  async list(ownerId: string, knowledgeBaseId: string, { search, cursor, limit }: DocumentFilters): Promise<DocumentListResponse> {
    const client = this.prisma.client;
    const base = await client.knowledgeBase.findUnique({ where: { id: knowledgeBaseId, ownerId }, select: { id: true } });
    if (!base) throw new ApiError('KNOWLEDGE_BASE_NOT_FOUND');

    const rows = await client.document.findMany({
      where: {
        ownerId, knowledgeBaseId, deletedAt: null,
        ...(search && { fileName: { contains: escapeLike(search), mode: 'insensitive' } }),
        ...(cursor && { OR: [
          { updatedAt: { lt: cursor.updatedAt } },
          { updatedAt: cursor.updatedAt, id: { lt: cursor.id } },
        ] }),
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const indexed = await countPublishedChunks(client, ownerId, page);
    return {
      items: page.map(row => toDocument(row, indexed.get(row.id))),
      nextCursor: rows.length > limit ? encodeResourceCursor(page[limit - 1]) : null,
    };
  }

  async createMarkdown(ownerId: string, knowledgeBaseId: string, input: CreateMarkdownDocumentRequest): Promise<MarkdownWriteResponse> {
    return this.prisma.client.$transaction(async tx => {
      await lockWritableKnowledgeBase(tx, ownerId, knowledgeBaseId);
      const document = await tx.document.create({ data: {
        ownerId, knowledgeBaseId, sourceType: 'markdown_editor', fileName: input.title, mimeType: 'text/markdown',
        sizeBytes: Buffer.byteLength(input.content, 'utf8'), contentVersion: 1, indexedVersion: null, status: 'queued',
      } });
      return stageMarkdownVersion(tx, document, input.content);
    }, { isolationLevel: 'ReadCommitted' });
  }

  async get(ownerId: string, id: string): Promise<DocumentMetadata> {
    const db = this.prisma.client;
    const row = await this.findOwned(db, ownerId, id);
    const indexed = await countPublishedChunks(db, ownerId, [row]);
    return toDocument(row, indexed.get(row.id));
  }

  async getContent(ownerId: string, id: string): Promise<MarkdownContentResponse> {
    // One statement reads the current pointer and that exact immutable version from the same snapshot.
    const [row] = await this.prisma.client.$queryRaw<(DocumentMetadataRecord & { content: string | null; taskId: string | null })[]>`
      SELECT d.id, d.knowledge_base_id AS "knowledgeBaseId", d.file_name AS "fileName",
             d.source_type::text AS "sourceType", d.mime_type AS "mimeType", d.size_bytes AS "sizeBytes",
             d.content_version AS "contentVersion", d.indexed_version AS "indexedVersion", d.status::text AS status,
             d.error_code AS "errorCode", d.created_at AS "createdAt", d.updated_at AS "updatedAt", v.content, latest.id AS "taskId"
      FROM documents d
      LEFT JOIN document_markdown_versions v ON v.document_id = d.id AND v.content_version = d.content_version
      LEFT JOIN LATERAL (
        SELECT t.id FROM async_tasks t
        WHERE t.resource_id = d.id AND t.owner_id = d.owner_id AND t.resource_version = d.content_version
          AND t.type = 'reindex_document'
        ORDER BY t.created_at DESC, t.id DESC LIMIT 1
      ) latest ON true
      WHERE d.id = ${id}::uuid AND d.owner_id = ${ownerId}::uuid AND d.deleted_at IS NULL
    `;
    if (!row) throw new ApiError('DOCUMENT_NOT_FOUND');
    if (row.content === null) throw new ApiError('DOCUMENT_CONTENT_UNAVAILABLE');
    return { ...toDocument(row), content: row.content, taskId: row.taskId };
  }

  async saveMarkdown(ownerId: string, id: string, input: SaveMarkdownDocumentRequest): Promise<MarkdownWriteResponse> {
    return this.prisma.client.$transaction(async tx => {
      const current = await this.findOwned(tx, ownerId, id);
      await lockWritableKnowledgeBase(tx, ownerId, current.knowledgeBaseId);
      if (current.sourceType !== 'markdown_editor') throw new ApiError('DOCUMENT_CONTENT_UNAVAILABLE');

      const [updated] = await tx.document.updateManyAndReturn({
        where: { id, ownerId, knowledgeBaseId: current.knowledgeBaseId, deletedAt: null, contentVersion: input.expectedContentVersion },
        data: {
          contentVersion: { increment: 1 }, sizeBytes: Buffer.byteLength(input.content, 'utf8'),
          status: 'queued', errorCode: null,
        },
      });
      if (!updated) {
        await this.findOwned(tx, ownerId, id);
        throw new ApiError('DOCUMENT_VERSION_CONFLICT');
      }
      return stageMarkdownVersion(tx, updated, input.content);
    }, { isolationLevel: 'ReadCommitted' });
  }

  async retry(ownerId: string, id: string): Promise<DocumentRetryResponse> {
    return this.prisma.client.$transaction(async tx => {
      const current = await this.findOwned(tx, ownerId, id);
      await lockWritableKnowledgeBase(tx, ownerId, current.knowledgeBaseId);
      const [locked] = await tx.$queryRaw<{ contentVersion: number; status: DocumentRecord['status'] }[]>`
        SELECT content_version AS "contentVersion", status::text AS status FROM documents
        WHERE id = ${id}::uuid AND owner_id = ${ownerId}::uuid AND knowledge_base_id = ${current.knowledgeBaseId}::uuid
          AND deleted_at IS NULL FOR NO KEY UPDATE
      `;
      if (!locked) throw new ApiError('DOCUMENT_NOT_FOUND');
      if (!isDocumentIndexConfigured(appEnv)) throw new ApiError('DOCUMENT_INDEX_UNAVAILABLE');
      const { contentVersion } = locked;
      const active = await tx.asyncTask.findFirst({
        where: { ownerId, resourceId: id, resourceVersion: contentVersion,
          type: { in: ['embed_document', 'reindex_document'] }, status: { in: ['queued', 'running'] } },
        select: { id: true },
      });
      if (active) return { taskId: active.id };
      if (locked.status !== 'failed') throw new ApiError('DOCUMENT_RETRY_NOT_ALLOWED');
      const version = await tx.documentMarkdownVersion.findUnique({
        where: { documentId_contentVersion: { documentId: id, contentVersion } }, select: { documentId: true },
      });
      if (!version) throw new ApiError('DOCUMENT_CONTENT_UNAVAILABLE');
      try { await assertDocumentChunkSchema(tx); }
      catch { throw new ApiError('DOCUMENT_INDEX_UNAVAILABLE'); }
      await tx.document.update({ where: { id, ownerId }, data: { status: 'queued', errorCode: null } });
      return enqueueReindex(tx, ownerId, id, contentVersion);
    }, { isolationLevel: 'ReadCommitted' });
  }

  async delete(ownerId: string, id: string): Promise<void> {
    await this.prisma.client.$transaction(async tx => {
      const current = await this.findOwned(tx, ownerId, id);
      await lockWritableKnowledgeBase(tx, ownerId, current.knowledgeBaseId);
      const result = await tx.document.updateMany({
        where: { id, ownerId, knowledgeBaseId: current.knowledgeBaseId, deletedAt: null },
        data: { deletedAt: new Date() },
      });
      if (result.count === 0) throw new ApiError('DOCUMENT_NOT_FOUND');
    }, { isolationLevel: 'ReadCommitted' });
  }

  private async findOwned(client: Prisma.TransactionClient, ownerId: string, id: string): Promise<DocumentRecord> {
    const row = await client.document.findUnique({ where: { id, ownerId, deletedAt: null } });
    if (!row) throw new ApiError('DOCUMENT_NOT_FOUND');
    return row;
  }
}
