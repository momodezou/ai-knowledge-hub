import { Inject, Middleware } from '@midwayjs/core';
import type { Context, NextFunction } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import { SessionService, type AuthenticatedSession } from '../service/session.service.js';
import { readSessionCookie } from '../utils/session-cookie.js';
import { checkCsrfToken } from '../utils/session-token.js';
import { validateRequestOrigin } from './registration-origin.js';

interface AuthContext extends Context {
  state: Context['state'] & { authSession?: AuthenticatedSession };
}

const unsafeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function getAuthenticatedSession(ctx: AuthContext): AuthenticatedSession {
  if (!ctx.state.authSession) {
    throw new ApiError('UNAUTHENTICATED');
  }
  return ctx.state.authSession;
}

@Middleware()
export class AuthenticationMiddleware {
  @Inject()
  sessionService!: SessionService;

  resolve() {
    return async (ctx: AuthContext, next: NextFunction) => {
      const session = await this.sessionService.authenticate(readSessionCookie(ctx));
      if (!session) {
        throw new ApiError('UNAUTHENTICATED');
      }
      if (unsafeMethods.has(ctx.method)) {
        validateRequestOrigin(ctx.get('Origin'));
        checkCsrfToken(session.id, ctx.get('X-CSRF-Token'));
      }
      ctx.state.authSession = session;
      return next();
    };
  }
}
