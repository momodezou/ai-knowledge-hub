import type { appEnv } from '../../config/env.js';
import type { Prisma } from '../../generated/prisma/client.js';

export function isDocumentIndexConfigured(env: Pick<typeof appEnv, 'documentQueueEnabled' | 'embedding' | 'databaseUrl' | 'redisUrl'>) {
  return !!(env.documentQueueEnabled && env.embedding && env.databaseUrl && env.redisUrl?.startsWith('rediss://'));
}

export async function assertDocumentChunkSchema(db: Pick<Prisma.TransactionClient, '$queryRaw'>) {
  const [column] = await db.$queryRaw<{ type: string }[]>`
    SELECT pg_catalog.format_type(atttypid, atttypmod) AS type
    FROM pg_catalog.pg_attribute
    WHERE attrelid = pg_catalog.to_regclass('public.document_chunks') AND attname = 'embedding'
      AND NOT attisdropped AND attnotnull
  `;
  if (column?.type !== 'vector(1024)') throw new Error('Document chunk schema is unavailable.');
  // The read-only probe checks the published column contract and cosine operator before queue startup.
  await db.$queryRaw`
    SELECT id, document_id, content_version, position, content, page_number, token_count, embedding_model,
      embedding <=> embedding AS distance FROM public.document_chunks LIMIT 0
  `;
}
