import type { DocumentTaskError, DocumentTaskType } from '@ai-knowledge-hub/shared';
import type { Prisma } from '../../generated/prisma/client.js';

export interface DocumentJob {
  outboxEventId: string;
  taskId: string;
  documentId: string;
  contentVersion: number;
}

export type PublishDocumentResult = (tx: Prisma.TransactionClient) => Promise<void>;
export type DocumentTaskHandler = (job: Readonly<DocumentJob & { ownerId: string }>, signal: AbortSignal) =>
  Promise<void | PublishDocumentResult>;
export type DocumentHandlers = ReadonlyMap<DocumentTaskType, DocumentTaskHandler>;

export class PermanentDocumentTaskError extends Error {
  constructor(message: string, readonly code: DocumentTaskError = 'DOCUMENT_TASK_FAILED') { super(message); }
}

export const queueName = 'document-processing';
export const leaseMs = 60_000;
export const pollMs = 5_000;
export const jobAttempts = 3;
export const dispatchAttempts = 5;
export const batchSize = 10;

export function parseDocumentJob(value: unknown): DocumentJob | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const { outboxEventId, taskId, documentId, contentVersion } = value as Partial<DocumentJob>;
  if (Object.keys(value).length !== 4 || typeof outboxEventId !== 'string' || !uuid.test(outboxEventId) ||
    typeof taskId !== 'string' || !uuid.test(taskId) || typeof documentId !== 'string' || !uuid.test(documentId) ||
    typeof contentVersion !== 'number' || !Number.isSafeInteger(contentVersion) || contentVersion < 1 ||
    contentVersion > 2_147_483_647) return undefined;
  return { outboxEventId, taskId, documentId, contentVersion };
}
