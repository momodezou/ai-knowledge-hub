import { MIMEType } from 'node:util';
import { Middleware } from '@midwayjs/core';
import type { Context, NextFunction } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import { validateRequestOrigin } from './registration-origin.js';

const maxBodyBytes = 8 * 1024;
const logoutBodyDeadlineMs = 5_000;
// Match the case-sensitive controller path and Koa's optional trailing slash.
const authPath = /^\/api\/v1\/auth\/(register|login|logout|me)\/?$/;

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

async function readAuthJson(ctx: Context): Promise<unknown> {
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

function countLogoutBody(ctx: Context): Promise<number> {
  const { req } = ctx;
  if (req.readableEnded) {
    return Promise.resolve(0);
  }

  return new Promise((resolve, reject) => {
    let size = 0;
    const finish = (error?: Error) => {
      clearTimeout(deadline);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onFailure);
      req.off('aborted', onFailure);
      if (error || size > maxBodyBytes) {
        req.pause();
      }
      if (error) {
        reject(error);
      } else {
        resolve(size);
      }
    };
    const onEnd = () => finish();
    const onFailure = () => finish(new ApiError('VALIDATION_ERROR', [{ field: 'body', reason: 'invalid_format' }]));
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBodyBytes) {
        finish();
      }
    };
    // An absolute deadline bounds even clients that keep sending tiny chunks.
    const deadline = setTimeout(onFailure, logoutBodyDeadlineMs);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onFailure);
    req.once('aborted', onFailure);
    if (req.destroyed) {
      onFailure();
    }
  });
}

async function requireEmptyLogoutBody(ctx: Context): Promise<void> {
  const size = Number(ctx.get('Content-Length')) || await countLogoutBody(ctx).catch(error => {
    ctx.set('Connection', 'close');
    throw error;
  });
  if (size > maxBodyBytes) {
    tooLarge(ctx);
  }
  if (size > 0) {
    ctx.set('Connection', 'close');
    throw new ApiError('VALIDATION_ERROR', [{ field: 'body', reason: 'unexpected_body' }]);
  }
}

@Middleware()
export class AuthRequestMiddleware {
  resolve() {
    return async (ctx: Context, next: NextFunction) => {
      const route = authPath.exec(ctx.path)?.[1];
      if (!route || ctx.method !== (route === 'me' ? 'GET' : 'POST')) {
        return next();
      }

      ctx.set('Cache-Control', 'no-store');
      if (route !== 'me') {
        validateRequestOrigin(ctx.get('Origin'));
      }
      if (route === 'logout') {
        await requireEmptyLogoutBody(ctx);
      }
      if (route === 'logout' || route === 'me') {
        ctx.request.body = {};
        return next();
      }
      requireJson(ctx);
      // koa-bodyparser skips requests whose body has already been set.
      ctx.request.body = await readAuthJson(ctx);
      return next();
    };
  }
}
