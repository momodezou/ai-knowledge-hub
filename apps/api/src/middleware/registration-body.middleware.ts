import { MIMEType } from 'node:util';
import { Middleware } from '@midwayjs/core';
import type { Context, NextFunction } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import { validateRegistrationOrigin } from './registration-origin.js';

const maxBodyBytes = 8 * 1024;
// Match the case-sensitive controller path and Koa's optional trailing slash.
const registrationPath = /^\/api\/v1\/auth\/register\/?$/;

function requireJson(ctx: Context): void {
  let mediaType: MIMEType;
  try {
    mediaType = new MIMEType(ctx.get('Content-Type'));
  } catch {
    throw new ApiError('UNSUPPORTED_MEDIA_TYPE');
  }
  const charset = mediaType.params.get('charset');
  const encoding = ctx.get('Content-Encoding').toLowerCase();
  if (mediaType.essence !== 'application/json' || (charset && charset.toLowerCase() !== 'utf-8') ||
    (encoding && encoding !== 'identity')) {
    throw new ApiError('UNSUPPORTED_MEDIA_TYPE');
  }
}

function tooLarge(ctx: Context): never {
  ctx.set('Connection', 'close');
  throw new ApiError('PAYLOAD_TOO_LARGE');
}

async function readRegistrationJson(ctx: Context): Promise<unknown> {
  if (Number(ctx.get('Content-Length')) > maxBodyBytes) {
    tooLarge(ctx);
  }

  const chunks: Buffer[] = [];
  let size = 0;
  // Leaving a chunked request early must keep the socket alive long enough to send 413.
  for await (const chunk of ctx.req.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > maxBodyBytes) {
      tooLarge(ctx);
    }
    chunks.push(bytes);
  }

  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size));
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiError('VALIDATION_ERROR', [{ field: 'body', reason: 'invalid_format' }]);
  }
}

@Middleware()
export class RegistrationBodyMiddleware {
  resolve() {
    return async (ctx: Context, next: NextFunction) => {
      if (ctx.method !== 'POST' || !registrationPath.test(ctx.path)) {
        return next();
      }

      ctx.set('Cache-Control', 'no-store');
      validateRegistrationOrigin(ctx.get('Origin'));
      requireJson(ctx);
      // koa-bodyparser skips requests whose body has already been set.
      ctx.request.body = await readRegistrationJson(ctx);
      return next();
    };
  }
}
