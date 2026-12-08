import { onScopeDispose, ref, shallowRef } from 'vue'
import type { PageResponse } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'

export function useAdminList<Row extends { id: string }>(read: (cursor: string | undefined, signal: AbortSignal) => Promise<PageResponse<Row>>) {
  const rows = shallowRef<Row[]>([])
  const nextCursor = ref<string | null>(null)
  const loading = ref(false)
  const error = ref('')
  let current: AbortController | undefined
  let retryAppend = false

  async function load(append = false) {
    if (append && (loading.value || !nextCursor.value)) return
    current?.abort()
    const request = new AbortController()
    current = request
    if (!append) {
      rows.value = []
      nextCursor.value = null
    }
    loading.value = true
    error.value = ''
    retryAppend = append
    try {
      const result = await read(append ? nextCursor.value ?? undefined : undefined, request.signal)
      if (request.signal.aborted) return
      const seen = new Set(rows.value.map(row => row.id))
      rows.value = append ? [...rows.value, ...result.items.filter(row => !seen.has(row.id))] : result.items
      nextCursor.value = result.nextCursor
    } catch (cause) {
      if (request.signal.aborted) return
      error.value = cause instanceof HttpError && cause.status === 403 ? '当前账号无权访问。'
        : cause instanceof HttpError && cause.status === 400 ? '筛选条件无效，请检查后再试。'
          : '无法加载列表，请稍后重试。'
    } finally {
      if (current === request) loading.value = false
    }
  }

  onScopeDispose(() => current?.abort())
  return { rows, nextCursor, loading, error, load, retry: () => load(retryAppend) }
}
