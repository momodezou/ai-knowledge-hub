import { createSecretKey } from 'node:crypto';

export const embeddingDimensions = 1024;
export const embeddingModel = 'BAAI/bge-m3';
export const embeddingBaseUrl = 'https://api.siliconflow.cn/v1';

export function readEmbeddingConfig(values: NodeJS.Dict<string>) {
  const provider = values.EMBEDDING_PROVIDER?.trim() || 'siliconflow';
  const model = values.EMBEDDING_MODEL?.trim() || embeddingModel;
  const dimensions = values.EMBEDDING_DIMENSIONS?.trim() || String(embeddingDimensions);
  const base = URL.parse(values.EMBEDDING_BASE_URL?.trim() || embeddingBaseUrl);
  const key = values.EMBEDDING_API_KEY?.trim();
  if (provider !== 'siliconflow' || model !== embeddingModel || dimensions !== String(embeddingDimensions) ||
    !key || !/^[\w.-]+$/.test(key) || !base || base.protocol !== 'https:' ||
    base.username || base.password || base.search || base.hash) return undefined;

  return {
    provider, model, dimensions: embeddingDimensions,
    endpoint: `${base.href.replace(/\/+$/, '')}/embeddings`,
    apiKey: createSecretKey(Buffer.from(key)),
  } as const;
}

export type EmbeddingConfig = NonNullable<ReturnType<typeof readEmbeddingConfig>>;
