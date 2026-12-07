import { shallowRef, watch } from 'vue'
import type { DocumentMetadata, DocumentTask, MarkdownContentResponse } from '@ai-knowledge-hub/shared'
import { HttpError } from '@/api/http'
import { getDocument, getDocumentTask } from '@/api/modules/documents'

export const indexPollInterval = 5_000
export const maximumIndexQueries = 7

export function useDocumentTask(current: () => Pick<MarkdownContentResponse, 'id' | 'contentVersion' | 'taskId' | 'indexingAvailable'> | undefined,
  updateStatus: (entry: DocumentMetadata) => void) {
  const task = shallowRef<DocumentTask>()
  watch([() => current()?.id, () => current()?.contentVersion, () => current()?.taskId],
    ([documentId, version, taskId], _, onCleanup) => {
      task.value = undefined
      if (!documentId || !taskId) return
      const id = documentId
      const target = taskId
      const request = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let queries = 0
      let reflectedStatus: DocumentTask['status'] | undefined
      onCleanup(() => {
        request.abort()
        clearTimeout(timer)
      })

      function schedule() {
        if (!request.signal.aborted && queries < maximumIndexQueries) timer = setTimeout(() => { void refresh() }, indexPollInterval)
      }

      async function refresh() {
        queries += 1
        try {
          const entry = await getDocumentTask(target, request.signal)
          if (request.signal.aborted || entry.resourceId !== id || entry.resourceVersion !== version) return
          task.value = entry
          if (!entry.processingAvailable) return
          if (entry.status !== reflectedStatus) {
            const metadata = await getDocument(id, request.signal)
            if (request.signal.aborted || metadata.contentVersion !== version) return
            updateStatus(metadata)
            reflectedStatus = entry.status
          }
          if (entry.status === 'queued' || entry.status === 'running') schedule()
        } catch (error) {
          if (error instanceof HttpError && [401, 403, 404].includes(error.status ?? 0)) return
          // An intermittent failure only uses the remaining refresh budget for an enabled queue.
          if (current()?.indexingAvailable) schedule()
        }
      }

      void refresh()
    }, { immediate: true })
  return task
}
