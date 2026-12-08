import { createSecretKey } from 'node:crypto';

export const defaultChatModel = 'Qwen/Qwen3.6-27B';
export const defaultChatBaseUrl = 'https://api.siliconflow.cn/v1';

export function readChatCompletionConfig(values: NodeJS.Dict<string>) {
  const provider = values.LLM_PROVIDER?.trim() || 'siliconflow';
  const model = values.LLM_MODEL?.trim() || defaultChatModel;
  const base = URL.parse(values.LLM_BASE_URL?.trim() || defaultChatBaseUrl);
  const key = values.LLM_API_KEY?.trim();
  if (provider !== 'siliconflow' || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(model) ||
    !key || !/^[\w.-]+$/.test(key) || !base || base.protocol !== 'https:' ||
    base.username || base.password || base.search || base.hash) return undefined;

  return {
    provider, model, endpoint: `${base.href.replace(/\/+$/, '')}/chat/completions`,
    apiKey: createSecretKey(Buffer.from(key)),
  } as const;
}

export type ChatCompletionConfig = NonNullable<ReturnType<typeof readChatCompletionConfig>>;
