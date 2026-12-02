import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { Catch, HttpStatus, Logger, MidwayHttpError } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import type { ILogger } from '@midwayjs/logger';

@Catch()
export class ApiErrorFilter {
  @Logger()
  logger!: ILogger;

  catch(error: unknown, ctx: Context): void {
    const status = error instanceof MidwayHttpError ? error.status : HttpStatus.INTERNAL_SERVER_ERROR;
    const isServerError = status >= HttpStatus.INTERNAL_SERVER_ERROR;
    const requestId = randomUUID();
    const logFields = { requestId, method: ctx.method, status };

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
    ctx.body = {
      error: {
        code: HttpStatus[status] ?? 'HTTP_ERROR',
        message: isServerError ? 'Internal Server Error' : (STATUS_CODES[status] ?? 'Request Failed'),
      },
      requestId,
    };
  }
}
