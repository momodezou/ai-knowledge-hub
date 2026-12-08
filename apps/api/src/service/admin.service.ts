import type { AdminAuditAction, AdminAuditEntry, AdminFailedTask, AdminUser, AdminUserStatusResult } from '@ai-knowledge-hub/shared';
import { Inject, Provide } from '@midwayjs/core';
import { ApiError } from '../errors/api-error.js';
import { Prisma } from '../generated/prisma/client.js';
import { PrismaProvider } from '../infrastructure/database/prisma.provider.js';
import { adminPage, beforeCursor, sortTime, type AdminPage } from '../utils/admin-pagination.js';
import { escapeLike } from '../utils/resource-query.js';
import { publicTaskError } from './document-task.service.js';
import { publicUserSelect, SessionService, type AuthenticatedSession } from './session.service.js';

type UserRow = Prisma.UserGetPayload<{ select: typeof publicUserSelect }>;
type TaskRow = Omit<AdminFailedTask, 'errorCode' | 'createdAt' | 'updatedAt'> & { errorCode: string | null; createdAt: Date; updatedAt: Date };
type AuditRow = Omit<AdminAuditEntry, 'createdAt'> & { createdAt: Date };

function userItem({ id, email, role, status, createdAt }: UserRow): AdminUser {
  return { id, email, role, status, createdAt: createdAt.toISOString() };
}

export function adminUsersQuery(page: AdminPage, search?: string) {
  const time = Prisma.sql`created_at`;
  const filter = search ? Prisma.sql`AND email LIKE ${"%" + escapeLike(search) + "%"}` : Prisma.empty;
  return Prisma.sql`SELECT id, email, role::text, status::text, created_at AS "createdAt", ${sortTime(time)} AS "sortTime"
    FROM users WHERE TRUE ${filter} ${beforeCursor(time, page.cursor)}
    ORDER BY created_at DESC, id DESC LIMIT ${page.limit + 1}`;
}

export function failedTasksQuery(page: AdminPage) {
  const time = Prisma.sql`updated_at`;
  return Prisma.sql`SELECT id, type::text, status::text, resource_id AS "resourceId", resource_version AS "resourceVersion",
    error_code AS "errorCode", created_at AS "createdAt", updated_at AS "updatedAt", ${sortTime(time)} AS "sortTime"
    FROM async_tasks WHERE status = 'failed' ${beforeCursor(time, page.cursor)}
    ORDER BY updated_at DESC, id DESC LIMIT ${page.limit + 1}`;
}

export function auditLogsQuery(page: AdminPage, actorId?: string, action?: AdminAuditAction) {
  const time = Prisma.sql`created_at`;
  const actorFilter = actorId ? Prisma.sql`AND actor_id = ${actorId}::uuid` : Prisma.empty;
  const actionFilter = action ? Prisma.sql`AND action = ${action}::"AuditAction"` : Prisma.empty;
  return Prisma.sql`SELECT id, actor_id AS "actorId", action::text, target_type AS "targetType",
    target_id AS "targetId", result::text, created_at AS "createdAt", ${sortTime(time)} AS "sortTime"
    FROM audit_logs WHERE TRUE ${actorFilter} ${actionFilter} ${beforeCursor(time, page.cursor)}
    ORDER BY created_at DESC, id DESC LIMIT ${page.limit + 1}`;
}

@Provide()
export class AdminService {
  @Inject() prisma!: PrismaProvider;
  @Inject() sessions!: SessionService;

  async users(page: AdminPage, search?: string) {
    const rows = await this.prisma.client.$queryRaw<(UserRow & { sortTime: string })[]>(adminUsersQuery(page, search));
    return adminPage(rows, page.limit, userItem);
  }

  async failedTasks(page: AdminPage) {
    const rows = await this.prisma.client.$queryRaw<(TaskRow & { sortTime: string })[]>(failedTasksQuery(page));
    return adminPage(rows, page.limit, ({ id, type, resourceId, resourceVersion, status, errorCode, createdAt, updatedAt }): AdminFailedTask =>
      ({ id, type, resourceId, resourceVersion, status, errorCode: publicTaskError(errorCode),
        createdAt: createdAt.toISOString(), updatedAt: updatedAt.toISOString() }));
  }

  async auditLogs(page: AdminPage, actorId?: string, action?: AdminAuditAction) {
    const rows = await this.prisma.client.$queryRaw<(AuditRow & { sortTime: string })[]>(auditLogsQuery(page, actorId, action));
    return adminPage(rows, page.limit, ({ id, actorId, action, targetType, targetId, result, createdAt }): AdminAuditEntry =>
      ({ id, actorId, action, targetType, targetId, result, createdAt: createdAt.toISOString() }));
  }

  async changeUserStatus(session: AuthenticatedSession, targetId: string, status: AdminUser['status']): Promise<AdminUserStatusResult> {
    return this.prisma.client.$transaction(async tx => {
      const actorId = session.user.id;
      // All status writers and session creation serialize on user rows.
      const rows = await tx.$queryRaw<UserRow[]>`
        SELECT id, email, role::text, status::text, created_at AS "createdAt" FROM users
        WHERE id IN (${actorId}::uuid, ${targetId}::uuid) ORDER BY id FOR UPDATE
      `;
      const actor = rows.find(row => row.id === actorId);
      if (actor?.status !== 'active') throw new ApiError('UNAUTHENTICATED');
      if (actor.role !== 'admin') throw new ApiError('ADMIN_REQUIRED');
      const activeSession = await tx.session.findFirst({
        where: { id: session.id, userId: actorId, revokedAt: null, expiresAt: { gt: new Date() } }, select: { id: true },
      });
      if (!activeSession) throw new ApiError('UNAUTHENTICATED');
      const target = rows.find(row => row.id === targetId);
      if (!target) throw new ApiError('ADMIN_USER_NOT_FOUND');
      if (target.status === status) return { user: userItem(target), result: 'no_change' };

      if (status === 'disabled') {
        if (target.role === 'admin' && await tx.user.count({ where: { role: 'admin', status: 'active' } }) <= 1) {
          throw new ApiError('LAST_ACTIVE_ADMIN');
        }
        if (actorId === targetId) throw new ApiError('ADMIN_SELF_DISABLE');
        await this.sessions.disableLockedAccount(tx, targetId, target.status);
      } else {
        await this.sessions.revokeAccountSessions(tx, targetId);
        await tx.user.update({ where: { id: targetId }, data: { status: 'active' } });
      }
      await tx.auditLog.create({ data: { actorId, targetId, targetType: 'user',
        action: status === 'disabled' ? 'disable_user' : 'enable_user', result: 'success' } });
      return { user: userItem({ ...target, status }), result: 'success' };
    });
  }
}
