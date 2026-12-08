import { Middleware } from '@midwayjs/core';
import type { Context, NextFunction } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import { getAuthenticatedSession } from './authentication.middleware.js';

@Middleware()
export class AdminAuthorizationMiddleware {
  resolve() {
    return (ctx: Context, next: NextFunction) => {
      ctx.set('Cache-Control', 'no-store');
      if (getAuthenticatedSession(ctx).user.role !== 'admin') throw new ApiError('ADMIN_REQUIRED');
      return next();
    };
  }
}
