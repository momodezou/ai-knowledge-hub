import { randomUUID } from 'node:crypto';
import { Controller, HttpStatus, Inject, Post } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { AuthService } from '../service/auth.service.js';
import { validateRegistrationInput } from '../utils/auth-validation.js';

@Controller('/auth', { sensitive: true })
export class AuthController {
  @Inject()
  ctx!: Context;

  @Inject()
  authService!: AuthService;

  @Post('/register')
  async register() {
    const input = validateRegistrationInput(this.ctx.request.body);
    const { id, email, role, status, createdAt } = await this.authService.register(input);
    this.ctx.status = HttpStatus.CREATED;
    return { data: { id, email, role, status, createdAt: createdAt.toISOString() }, requestId: randomUUID() };
  }
}
