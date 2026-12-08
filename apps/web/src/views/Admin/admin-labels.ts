import type { AdminAuditAction, AsyncTaskStatus, DocumentTaskType } from '@ai-knowledge-hub/shared'

const dates = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', timeZone: 'Asia/Shanghai' })
export const formatAdminDate = (date: string) => dates.format(new Date(date))

export const actionLabel: Record<AdminAuditAction, string> = { enable_user: '启用账号', disable_user: '停用账号' }
export const taskStatusLabel: Record<AsyncTaskStatus, string> = {
  queued: '等待处理', running: '处理中', succeeded: '成功', failed: '失败', superseded: '已过时',
}
export const taskTypeLabel: Record<DocumentTaskType, string> = {
  parse_document: '解析文档', embed_document: '文档向量化', reindex_document: '重建索引',
  summarize_document: '生成摘要', cleanup_document: '清理文档',
}
