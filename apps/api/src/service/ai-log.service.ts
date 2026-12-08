import { Inject, Logger, Provide, Scope, ScopeEnum } from '@midwayjs/core';
import type { ILogger } from '@midwayjs/logger';
import type { AiOperation } from '../generated/prisma/client.js';
import { AiLogQueue, writeAiLog, type AiCallContext, type AiCallMetrics } from '../infrastructure/ai-log-queue.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';

@Provide()
@Scope(ScopeEnum.Singleton)
export class AiLogService {
  @Inject() prisma!: PrismaProvider;
  @Logger() logger!: ILogger;
  private readonly queue = new AiLogQueue(row => writeAiLog(this.prisma.client, row),
    (reason, count) => this.logger.warn('AI usage log dropped (%s, %d total).', reason, count));

  observe(operation: AiOperation, metrics: AiCallMetrics, context?: AiCallContext) {
    this.queue.observe(operation, metrics, context);
  }

  close() { return this.queue.close(); }
}
