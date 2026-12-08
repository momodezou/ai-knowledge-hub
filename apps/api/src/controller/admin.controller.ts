import { randomUUID } from 'node:crypto';
import { Controller, Get, Inject, Param, Patch } from '@midwayjs/core';
import type { Context } from '@midwayjs/koa';
import { AdminAuthorizationMiddleware } from '../middleware/admin-authorization.middleware.js';
import { AuthenticationMiddleware, getAuthenticatedSession } from '../middleware/authentication.middleware.js';
import { readMarkdownJson } from '../middleware/markdown-request.middleware.js';
import { AdminService } from '../service/admin.service.js';
import { StatisticsService } from '../service/statistics.service.js';
import { readAdminPage, readAuditActor } from '../utils/admin-pagination.js';
import { invalid, readObject, readResourceId } from '../utils/resource-query.js';

@Controller('/admin', { sensitive: true, middleware: [AuthenticationMiddleware, AdminAuthorizationMiddleware] })
export class AdminController {
  @Inject() ctx!: Context;
  @Inject() admin!: AdminService;
  @Inject() statistics!: StatisticsService;

  @Get('/stats')
  async system() {
    return { data: await this.statistics.system(), requestId: randomUUID() };
  }

  @Get('/users')
  async users() {
    const page = readAdminPage(this.ctx.query, ['search']);
    const search = this.ctx.query.search;
    if (search !== undefined && (typeof search !== 'string' || search.length > 254 || !search.isWellFormed() ||
      /[\u0000-\u001f\u007f]/.test(search))) invalid('search');
    return { data: await this.admin.users(page, search?.trim().toLowerCase()), requestId: randomUUID() };
  }

  @Patch('/users/:id')
  async changeUserStatus(@Param('id') id: string) {
    const userId = readResourceId(id);
    const { status } = readObject(await readMarkdownJson(this.ctx, 8 * 1024), ['status']);
    if (status !== 'active' && status !== 'disabled') invalid('status');
    const data = await this.admin.changeUserStatus(getAuthenticatedSession(this.ctx), userId, status);
    return { data, requestId: randomUUID() };
  }

  @Get('/tasks')
  async failedTasks() {
    return { data: await this.admin.failedTasks(readAdminPage(this.ctx.query)), requestId: randomUUID() };
  }

  @Get('/audit-logs')
  async auditLogs() {
    const page = readAdminPage(this.ctx.query, ['actorId', 'action']);
    const actorId = readAuditActor(this.ctx.query.actorId);
    const action = this.ctx.query.action;
    if (action !== undefined && action !== 'enable_user' && action !== 'disable_user') invalid('action');
    return { data: await this.admin.auditLogs(page, actorId, action), requestId: randomUUID() };
  }
}
