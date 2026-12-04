import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Controller, Get, HttpStatus, Inject, Post } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { ApiError } from '../errors/api-error.js';
import { AuthenticationMiddleware, getAuthenticatedSession } from '../middleware/authentication.middleware.js';
import { AuthService } from '../service/auth.service.js';
import { LoginService } from '../service/login.service.js';
import { SessionService } from '../service/session.service.js';
import { validateLoginInput, validateRegistrationInput } from '../utils/auth-validation.js';
import { readSessionCookie, writeSessionCookie } from '../utils/session-cookie.js';
import { createCsrfToken } from '../utils/session-token.js';

export function trustedClientIp(ctx: Context): string {
  const address = ctx.req.socket.remoteAddress?.split('%')[0];
  if (!address || !isIP(address)) {
    throw new ApiError('RATE_LIMITER_UNAVAILABLE');
  }
  const mappedAddress = address.slice(7);
  if (address.startsWith('::ffff:') && isIP(mappedAddress) === 4) {
    return mappedAddress;
  }
  return isIP(address) === 6 ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address;
}

@Controller('/auth', { sensitive: true })
export class AuthController {
  @Inject()
  ctx!: Context;

  @Inject()
  authService!: AuthService;

  @Inject()
  loginService!: LoginService;

  @Inject()
  sessionService!: SessionService;

  @Post('/register')
  async register() {
    const input = validateRegistrationInput(this.ctx.request.body);
    const { id, email, role, status, createdAt } = await this.authService.register(input);
    this.ctx.status = HttpStatus.CREATED;
    return { data: { id, email, role, status, createdAt: createdAt.toISOString() }, requestId: randomUUID() };
  }

  @Post('/login')
  async login() {
    const input = validateLoginInput(this.ctx.request.body);
    const { user, id, token, expiresAt } = await this.loginService.login(input, trustedClientIp(this.ctx), readSessionCookie(this.ctx));
    const csrfToken = createCsrfToken(id);
    writeSessionCookie(this.ctx, token, expiresAt);
    this.ctx.status = HttpStatus.OK;
    return { data: { user, csrfToken }, requestId: randomUUID() };
  }

  @Get('/me', { middleware: [AuthenticationMiddleware] })
  me() {
    const { user, id } = getAuthenticatedSession(this.ctx);
    return { data: { user, csrfToken: createCsrfToken(id) }, requestId: randomUUID() };
  }

  @Post('/logout')
  async logout() {
    await this.sessionService.logout(readSessionCookie(this.ctx), this.ctx.get('X-CSRF-Token'));
    writeSessionCookie(this.ctx);
    this.ctx.status = HttpStatus.NO_CONTENT;
  }
}
