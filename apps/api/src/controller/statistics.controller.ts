import { randomUUID } from 'node:crypto';
import { Controller, Get, Inject } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { AuthenticationMiddleware, getAuthenticatedSession } from '../middleware/authentication.middleware.js';
import { readActivityRange, StatisticsService } from '../service/statistics.service.js';

@Controller('/stats', { sensitive: true, middleware: [AuthenticationMiddleware] })
export class StatisticsController {
  @Inject() ctx!: Context;
  @Inject() statistics!: StatisticsService;

  @Get('/overview')
  async overview() {
    this.ctx.set('Cache-Control', 'no-store');
    const { user } = getAuthenticatedSession(this.ctx);
    return { data: await this.statistics.overview(user.id), requestId: randomUUID() };
  }

  @Get('/activity')
  async activity() {
    this.ctx.set('Cache-Control', 'no-store');
    const { user } = getAuthenticatedSession(this.ctx);
    return { data: await this.statistics.activity(user.id, readActivityRange(this.ctx.query)), requestId: randomUUID() };
  }
}
