import { readEventStream, type ServerSentEvent } from '@ai-knowledge-hub/shared/sse'
import { describe, expect, it, vi } from 'vitest'

function bytes(parts: Uint8Array[]) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(part)
      controller.close()
    },
  })
}

async function collect(parts: Uint8Array[]) {
  const events: ServerSentEvent[] = []
  for await (const event of readEventStream(bytes(parts), new AbortController().signal)) events.push(event)
  return events
}

describe('SSE event reader', () => {
  it('decodes UTF-8, all line endings and repeated data fields across byte splits', async () => {
    const source = ': heartbeat\r\n\r\nevent: message.delta\rdata: 中文😀\r\ndata: 第二行\n\n' +
      'event: message.done\r\ndata: {"status":"completed"}\r\n\r\n'
    const encoded = new TextEncoder().encode(source)
    for (const parts of [[encoded], [...encoded].map(byte => Uint8Array.of(byte))]) {
      const events = await collect(parts)
      expect(events).toEqual([
        { event: 'message.delta', data: '中文😀\n第二行' },
        { event: 'message.done', data: '{"status":"completed"}' },
      ])
    }
  })

  it('discards unterminated events and handles unnamed or empty data events', async () => {
    const encoded = new TextEncoder().encode('id: test\nretry: 8000\ndata:\n\n:event\n\nevent: message.done\ndata: incomplete\n')
    const events = await collect([encoded])
    expect(events).toEqual([{ event: 'message', data: '' }])
  })

  it('cancels an ongoing read and unlocks the stream when the caller aborts', async () => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({ cancel })
    const control = new AbortController()
    const events = readEventStream(body, control.signal)
    const pending = events.next()
    control.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  })
})
