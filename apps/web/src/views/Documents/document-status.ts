import type { DocumentStatus } from '@ai-knowledge-hub/shared'

export const statusLabel: Record<DocumentStatus, string> = {
  pending_upload: '待上传',
  queued: '待索引',
  processing: '索引中',
  ready: '已索引',
  failed: '索引失败',
}
