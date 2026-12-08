import type { AdminAuditAction, AdminAuditEntry, AdminFailedTask, AdminStatistics, AdminUser, AdminUserStatusResult, PageResponse } from '@ai-knowledge-hub/shared'
import { http } from '@/api/http'
import type { ApiResponse } from '@/types/http'

type Page = { cursor?: string }

async function read<Data>(path: string, signal: AbortSignal, params?: object) {
  const { data } = await http.get<ApiResponse<Data>>(path, { signal, params })
  return data.data
}

export function getAdminStatistics(signal: AbortSignal) {
  return read<AdminStatistics>('/admin/stats', signal)
}

export function listAdminUsers(params: Page & { search?: string }, signal: AbortSignal) {
  return read<PageResponse<AdminUser>>('/admin/users', signal, params)
}

export function listFailedTasks(params: Page, signal: AbortSignal) {
  return read<PageResponse<AdminFailedTask>>('/admin/tasks', signal, params)
}

export function listAuditLogs(params: Page & { actorId?: string; action?: AdminAuditAction }, signal: AbortSignal) {
  return read<PageResponse<AdminAuditEntry>>('/admin/audit-logs', signal, params)
}

export async function changeAdminUserStatus(id: string, status: AdminUser['status'], signal: AbortSignal) {
  const { data } = await http.patch<ApiResponse<AdminUserStatusResult>>('/admin/users/' + encodeURIComponent(id), { status }, { signal })
  return data.data
}
