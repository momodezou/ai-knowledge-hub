import { randomUUID } from 'node:crypto';
import { Controller, Get, HttpStatus, Inject } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { HealthService } from '../service/health.service.js';

@Controller('/health')
export class HealthController {
  @Inject()
  ctx!: Context;

  @Inject()
  healthService!: HealthService;

  @Get('/')
  health() {
    return { data: this.healthService.getHealth(), requestId: randomUUID() };
  }

  @Get('/ready')
  async ready() {
    const ready = await this.healthService.isReady();
    this.ctx.status = ready ? HttpStatus.OK : HttpStatus.SERVICE_UNAVAILABLE;
    this.ctx.set('Cache-Control', 'no-store');
    return { data: { status: ready ? 'ready' : 'not ready' }, requestId: randomUUID() };
  }
}
