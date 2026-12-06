import type { DocumentTask, DocumentTaskError } from '@ai-knowledge-hub/shared';
import { Inject, Provide } from '@midwayjs/core';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { documentHandlers } from '../infrastructure/document-queue/handlers.js';

function publicError(code: string | null): DocumentTaskError | null {
  switch (code) {
    case 'DOCUMENT_DISPATCH_FAILED':
    case 'DOCUMENT_JOB_LOST':
    case 'DOCUMENT_TASK_FAILED':
      return code;
    default:
      return null;
  }
}

@Provide()
export class DocumentTaskService {
  @Inject() prisma!: PrismaProvider;

  async get(ownerId: string, id: string): Promise<DocumentTask> {
    const row = await this.prisma.client.asyncTask.findUnique({
      where: {
        id, ownerId,
        document: { is: { ownerId, deletedAt: null, knowledgeBase: { is: { ownerId } } } },
      },
      select: {
        id: true, type: true, resourceId: true, resourceVersion: true, status: true, errorCode: true,
        createdAt: true, updatedAt: true,
      },
    });
    if (!row) throw new ApiError('TASK_NOT_FOUND');
    return {
      ...row, errorCode: publicError(row.errorCode),
      processingAvailable: appEnv.documentQueueEnabled && documentHandlers.has(row.type),
      createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    };
  }
}
