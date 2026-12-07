import type { SemanticSearchInput } from '../service/semantic-search.service.js';
import { invalid, readObject } from './resource-query.js';

export function readSemanticSearch(value: unknown): SemanticSearchInput {
  const { query, topK = 5 } = readObject(value, ['query', 'topK']);
  if (typeof query !== 'string') invalid('query', query === undefined ? 'required' : 'invalid_type');
  const text = query.trim();
  if (!text) invalid('query', 'too_short');
  if (!text.isWellFormed() || text.includes('\0')) invalid('query');
  if ([...text].length > 500) invalid('query', 'too_long');
  if (typeof topK !== 'number' || !Number.isInteger(topK) || topK < 1 || topK > 20) invalid('topK');
  return { query: text, topK };
}
