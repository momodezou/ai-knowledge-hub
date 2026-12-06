import { randomUUID } from 'node:crypto';
import { Controller, Get, Inject, Param } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { AuthenticationMiddleware, getAuthenticatedSession } from '../middleware/authentication.middleware.js';
import { DocumentTaskService } from '../service/document-task.service.js';
import { readResourceId } from '../utils/resource-query.js';

@Controller('/tasks', { sensitive: true, middleware: [AuthenticationMiddleware] })
export class DocumentTaskController {
  @Inject() ctx!: Context;
  @Inject() tasks!: DocumentTaskService;

  @Get('/:id')
  async detail(@Param('id') id: string) {
    const { user } = getAuthenticatedSession(this.ctx);
    const data = await this.tasks.get(user.id, readResourceId(id));
    this.ctx.set('Cache-Control', 'no-store');
    return { data, requestId: randomUUID() };
  }
}
