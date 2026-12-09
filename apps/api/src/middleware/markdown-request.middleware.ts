import { MIMEType } from 'node:util';
import { Middleware } from '@midwayjs/core';
import type { Context, NextFunction } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import { maxMarkdownBytes } from '../utils/document-validation.js';
import { invalid } from '../utils/resource-query.js';

// JSON may encode a single ASCII character as six bytes (\uXXXX).
const maxJsonBytes = maxMarkdownBytes * 6 + 4096;
const knowledgeBaseCollection = /^\/api\/v1\/knowledge-bases\/?$/;
const knowledgeBaseDetail = /^\/api\/v1\/knowledge-bases\/[^/]+\/?$/;
const createPath = /^\/api\/v1\/knowledge-bases\/[^/]+\/documents\/markdown\/?$/;
const savePath = /^\/api\/v1\/documents\/[^/]+\/content\/?$/;
const searchPath = /^\/api\/v1\/knowledge-bases\/[^/]+\/search\/?$/;
const conversationCollections = /^\/api\/v1\/knowledge-bases\/[^/]+\/conversations\/?$/;
const conversationDetail = /^\/api\/v1\/conversations\/[^/]+\/?$/;
const conversationMessages = /^\/api\/v1\/conversations\/[^/]+\/messages(?:\/stream)?\/?$/;
const adminUser = /^\/api\/v1\/admin\/users\/[^/]+\/?$/;

@Middleware()
export class MarkdownRequestMiddleware {
  resolve() {
    return (ctx: Context, next: NextFunction) => {
      if ((ctx.method === 'POST' && (knowledgeBaseCollection.test(ctx.path) || createPath.test(ctx.path))) ||
        (ctx.method === 'PATCH' && (knowledgeBaseDetail.test(ctx.path) || savePath.test(ctx.path) || adminUser.test(ctx.path)))) {
        ctx.disableBodyParser = true;
      }
      if (ctx.method === 'POST' && searchPath.test(ctx.path)) {
        ctx.disableBodyParser = true;
        ctx.set('Cache-Control', 'no-store');
      }
      if (conversationCollections.test(ctx.path) || conversationDetail.test(ctx.path) || conversationMessages.test(ctx.path)) {
        ctx.set('Cache-Control', 'no-store');
        if (ctx.method === 'POST' || ctx.method === 'PATCH') ctx.disableBodyParser = true;
      }
      return next();
    };
  }
}

export async function readMarkdownJson(ctx: Context, maxBytes = maxJsonBytes): Promise<unknown> {
  let type: MIMEType;
  try {
    type = new MIMEType(ctx.get('Content-Type'));
  } catch {
    throw new ApiError('UNSUPPORTED_MEDIA_TYPE');
  }
  const charset = type.params.get('charset')?.toLowerCase();
  const encoding = ctx.get('Content-Encoding').toLowerCase();
  if (type.essence !== 'application/json' || (charset && charset !== 'utf-8') || (encoding && encoding !== 'identity')) {
    throw new ApiError('UNSUPPORTED_MEDIA_TYPE');
  }

  const rejectOversize = () => {
    ctx.set('Connection', 'close');
    throw new ApiError('PAYLOAD_TOO_LARGE');
  };
  if (Number(ctx.get('Content-Length')) > maxBytes) rejectOversize();

  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of ctx.req.iterator({ destroyOnReturn: false })) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > maxBytes) rejectOversize();
    chunks.push(buffer);
  }

  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as unknown;
  } catch {
    return invalid('body');
  }
}
