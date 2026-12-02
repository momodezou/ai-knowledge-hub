import { randomUUID } from 'node:crypto';
import { Controller, Get, Inject } from '@midwayjs/core';
import { HealthService } from '../service/health.service.js';

@Controller('/health')
export class HealthController {
  @Inject()
  healthService!: HealthService;

  @Get('/')
  health() {
    return { data: this.healthService.getHealth(), requestId: randomUUID() };
  }
}
