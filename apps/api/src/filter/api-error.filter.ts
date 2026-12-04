import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { Catch, HttpStatus, Logger, MidwayHttpError } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import type { ILogger } from '@midwayjs/logger';
import { ApiError } from '../errors/api-error.js';

@Catch()
export class ApiErrorFilter {
  @Logger()
  logger!: ILogger;

  catch(error: unknown, ctx: Context): void {
    const apiError = error instanceof ApiError ? error : undefined;
    const status = apiError?.status ??
      (error instanceof MidwayHttpError ? error.status : HttpStatus.INTERNAL_SERVER_ERROR);
    const isServerError = status >= HttpStatus.INTERNAL_SERVER_ERROR;
    const requestId = randomUUID();
    const logFields = {
      requestId, method: ctx.method, status,
      ...(apiError?.code === 'RATE_LIMITER_UNAVAILABLE' ? { code: apiError.code } : {}),
    };

    // Exception messages and request data can contain credentials.
    if (isServerError) {
      this.logger.error('API request failed %j', logFields);
    } else {
      this.logger.warn('API request failed %j', logFields);
    }

    if (ctx.headerSent || !ctx.writable) {
      return;
    }
    ctx.status = status;
    if (apiError?.code === 'RATE_LIMITED') {
      ctx.set('Retry-After', String(apiError.retryAfterSeconds));
    }
    ctx.body = {
      error: {
        code: apiError?.code ?? HttpStatus[status] ?? 'HTTP_ERROR',
        message: apiError?.publicMessage ?? (isServerError ? 'Internal Server Error' : (STATUS_CODES[status] ?? 'Request Failed')),
        ...(apiError?.details.length ? { details: apiError.details } : {}),
      },
      requestId,
    };
  }
}
