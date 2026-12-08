import { randomUUID } from 'node:crypto';
import { Prisma } from '../generated/prisma/client.js';
import type { DatabaseClient } from '../infrastructure/database/prisma.types.js';
import {
  PermanentDocumentTaskError, type DocumentHandlers, type DocumentTaskHandler,
} from '../infrastructure/document-queue/handlers.js';
import { EmbeddingError, embeddingBatchSize, validateVector, type EmbeddingProvider } from '../infrastructure/embedding/provider.js';
import { chunkMarkdown, MarkdownChunkLimitError } from '../service/markdown-chunks.js';

function reindexDocument(db: DatabaseClient, provider: EmbeddingProvider): DocumentTaskHandler {
  return async ({ documentId, contentVersion, ownerId, taskId }, signal) => {
    signal.throwIfAborted();
    const version = await db.documentMarkdownVersion.findUnique({
      where: {
        documentId_contentVersion: { documentId, contentVersion },
        document: { is: { ownerId, deletedAt: null, contentVersion, knowledgeBase: { is: { ownerId, archivedAt: null } } } },
      },
      select: { content: true },
    });
    if (!version) throw new PermanentDocumentTaskError('Current Markdown version unavailable.');

    const rows: Prisma.Sql[] = [];
    try {
      const chunks = chunkMarkdown(version.content);
      for (let start = 0; start < chunks.length; start += embeddingBatchSize) {
        signal.throwIfAborted();
        const batch = chunks.slice(start, start + embeddingBatchSize);
        const vectors = await provider.embedBatch(batch.map(chunk => chunk.content), signal, { userId: ownerId, taskId });
        if (vectors.length !== batch.length) throw new EmbeddingError('invalid_response');
        for (const [index, chunk] of batch.entries()) {
          const vector = vectors[index];
          validateVector(vector);
          rows.push(Prisma.sql`(${randomUUID()}::uuid, ${documentId}::uuid, ${contentVersion},
            ${chunk.position}, ${chunk.content}, ${JSON.stringify(vector)}::vector(1024), ${provider.modelId})`);
        }
      }
    } catch (error) {
      if (error instanceof MarkdownChunkLimitError) {
        throw new PermanentDocumentTaskError('Document exceeds embedding limits.', 'DOCUMENT_INDEX_LIMIT_EXCEEDED');
      }
      if (error instanceof EmbeddingError && !error.retryable && error.code !== 'aborted') {
        throw new PermanentDocumentTaskError(error.message);
      }
      throw error;
    }
    signal.throwIfAborted();

    // TaskStore holds the base, document and task locks and fences this callback with the execution token.
    return async tx => {
      await tx.$executeRaw`DELETE FROM document_chunks WHERE document_id = ${documentId}::uuid`;
      if (rows.length) {
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO document_chunks (id, document_id, content_version, position, content, embedding, embedding_model)
          VALUES ${Prisma.join(rows)}
        `);
      }
      await tx.document.update({
        where: { id: documentId, ownerId, deletedAt: null, contentVersion },
        data: { indexedVersion: contentVersion, status: 'ready', errorCode: null },
      });
    };
  };
}

export function createDocumentHandlers(db: DatabaseClient, provider?: EmbeddingProvider): DocumentHandlers {
  return provider ? new Map([['reindex_document', reindexDocument(db, provider)]]) : new Map();
}
