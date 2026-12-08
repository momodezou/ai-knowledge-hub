import type { AxiosAdapter, InternalAxiosRequestConfig } from 'axios'
import type { Conversation, ConversationMessage, KnowledgeBase } from '@ai-knowledge-hub/shared'
import { flushPromises, mount } from '@vue/test-utils'
import ElementPlus from 'element-plus'
import { createPinia, disposePinia } from 'pinia'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory } from 'vue-router'
import App from '@/App.vue'
import { connectHttpAuth, http } from '@/api/http'
import { createAppRouter } from '@/router'
import { useAuthStore } from '@/stores/auth'

const at = '2026-12-07T10:00:00.000Z'
const library: KnowledgeBase = {
  id: 'base', name: '研究笔记', description: null, documentCount: 1, archivedAt: null, createdAt: at, updatedAt: at,
}
const thread: Conversation = { id: 'first', knowledgeBaseId: library.id, title: '问答记录', generationAvailable: true,
  archivedAt: null, createdAt: at, updatedAt: at }
const listApi = '/knowledge-bases/base/conversations'
const messagesApi = '/conversations/first/messages'
const page = '/app/knowledge-bases/base/conversations'
const empty = { items: [], nextCursor: null }
const originalAdapter = http.defaults.adapter
let cleanup: (() => void) | undefined

function reply(config: InternalAxiosRequestConfig, data?: unknown, status = 200) {
  return { config, data: { data, requestId: 'offline' }, status, statusText: '', headers: {} }
}

function turn(clientMessageId: string, status: ConversationMessage['status'] = 'completed') {
  const userMessage: ConversationMessage = { id: 'a-user', role: 'user', status: 'completed', content: '如何记录测量值？',
    clientMessageId, replyToMessageId: null, generationDeadlineAt: null, createdAt: at, finishedAt: at, errorCode: null, citations: [] }
  const assistantMessage: ConversationMessage = { id: 'b-assistant', role: 'assistant', status,
    content: status === 'completed' ? '**完成回答** [1] <script>bad()</script> [危险](javascript:alert(1))' : null,
    clientMessageId: null, replyToMessageId: userMessage.id, generationDeadlineAt: at, createdAt: at, finishedAt: at,
    errorCode: status === 'failed' ? 'RAG_CONTEXT_CHANGED' : null, citations: status === 'completed' ? [
      { id: 'one', sourceNumber: 1, sourceTitle: '实验记录', sourceDocumentId: 'doc', sourceContentVersion: 1, pageNumber: null,
        position: 0, sourceStatus: 'updated' },
      { id: 'two', sourceNumber: 2, sourceTitle: '旧资料', sourceDocumentId: 'removed-doc', sourceContentVersion: 1,
        pageNumber: null, position: 2, sourceStatus: 'removed' },
    ] : [] }
  return { userMessage, assistantMessage }
}

function streamResponse(body: ReadableStream<Uint8Array>) {
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
}

function frame(event: string, data: unknown) {
  return new TextEncoder().encode('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
}

function mockStream(handler: (input: { clientMessageId: string; content: string }, init: RequestInit) => Response | Promise<Response>) {
  const request = vi.fn(async (path: string, init: RequestInit) => {
    expect(path).toBe('/api/v1' + messagesApi + '/stream')
    return handler(JSON.parse(String(init.body)), init)
  })
  vi.stubGlobal('fetch', request)
  return request
}

async function open(adapter: AxiosAdapter, path = page + '/first', selected = thread) {
  http.defaults.adapter = async config => {
    if (config.url === '/auth/me') return reply(config, {
      user: { id: 'alice', email: 'alice@example.invalid', role: 'user', status: 'active', createdAt: at }, csrfToken: 'fixture-csrf',
    })
    if (config.url === '/knowledge-bases/base') return reply(config, { ...library, archivedAt: selected.archivedAt })
    if (config.method === 'get' && config.url === '/conversations/first') return reply(config, selected)
    return adapter(config)
  }
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  const router = createAppRouter(pinia, createMemoryHistory())
  const disconnect = connectHttpAuth({ snapshot: auth.snapshot, expire: auth.expire })
  await router.push(path)
  const view = mount(App, { attachTo: document.body, global: { plugins: [router, pinia, ElementPlus] } })
  cleanup = () => { view.unmount(); disconnect(); disposePinia(pinia) }
  await flushPromises()
  return { view, router }
}

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  http.defaults.adapter = originalAdapter
  vi.unstubAllGlobals()
})

describe('Knowledge base conversations', () => {
  it('sends once, displays plain deltas and replaces the preview with one persisted answer and citations', async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>
    let clientMessageId = ''
    const sent = mockStream((input, init) => {
      expect(input).toEqual({ content: '如何记录测量值？', clientMessageId: expect.any(String) })
      expect(new Headers(init.headers).get('X-CSRF-Token')).toBe('fixture-csrf')
      expect(new Headers(init.headers).get('Accept')).toBe('text/event-stream')
      expect(init.credentials).toBe('same-origin')
      clientMessageId = input.clientMessageId
      return streamResponse(new ReadableStream({
        start(controller) {
          stream = controller
          controller.enqueue(frame('message.start', turn(clientMessageId, 'generating')))
        },
      }))
    })
    const { view } = await open(async config => config.url === listApi
      ? reply(config, { items: [thread], nextCursor: null }) : reply(config, empty))
    const field = view.get('textarea')
    await field.setValue('如何记录测量值？')
    await field.trigger('keydown', { key: 'Enter', shiftKey: true })
    expect(sent).not.toHaveBeenCalled()
    await field.trigger('keydown', { key: 'Enter' })
    await view.get('.composer').trigger('submit')
    await flushPromises()
    expect(sent).toHaveBeenCalledTimes(1)
    expect(view.text()).toContain('正在生成回答')
    stream.enqueue(frame('message.delta', { assistantMessageId: 'b-assistant', delta: '**预览** <b>' }))
    await flushPromises()
    stream.enqueue(frame('message.delta', { assistantMessageId: 'b-assistant', delta: '第二段' }))
    await flushPromises()
    expect(view.get('.answer-preview').text()).toBe('**预览** <b>第二段')
    expect(view.find('.citations').exists()).toBe(false)
    expect(view.find('.assistant b').exists()).toBe(false)
    stream.enqueue(frame('message.done', turn(clientMessageId)))
    stream.close()
    await flushPromises()
    expect(view.findAll('.assistant')).toHaveLength(1)
    expect(view.get('.assistant > strong').text()).toBe('助手')
    expect(view.get('.assistant').text()).toContain('完成回答')
    expect(view.text()).not.toContain('预览')
    expect(view.find('script').exists()).toBe(false)
    expect(view.find('a[href^="javascript:"]').exists()).toBe(false)
    expect(view.get('.citations a').attributes('href')).toBe('/app/knowledge-bases/base/documents/doc')
    expect(view.get('.citations').text()).toContain('来源已更新')
    expect(view.get('.citations').text()).toContain('来源已移除')
    expect(view.get('.citations').findAll('a')).toHaveLength(1)
  })

  it('reconciles an uncertain submission by client ID and permits a new question only by user action', async () => {
    let id = ''
    let confirmations = 0
    const sent = mockStream(input => {
      id = input.clientMessageId
      throw new TypeError('offline fixture disconnect')
    })
    const { view } = await open(async config => {
      if (config.url === listApi) return reply(config, { items: [thread], nextCursor: null })
      if (!config.params?.clientMessageId) return reply(config, empty)
      expect(config.params.clientMessageId).toBe(id)
      if (++confirmations === 1) return reply(config, empty)
      const { userMessage, assistantMessage } = turn(id, 'failed')
      return reply(config, { items: [userMessage, assistantMessage], nextCursor: null })
    })
    await view.get('textarea').setValue('如何记录测量值？')
    await view.get('.composer').trigger('submit')
    await flushPromises()
    await view.findAll('button').find(button => button.text() === '重新读取状态')!.trigger('click')
    await flushPromises()
    expect(view.text()).toContain('回答依据已变更')
    expect(sent).toHaveBeenCalledTimes(1)
    await view.findAll('button').find(button => button.text() === '重新提问')!.trigger('click')
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('如何记录测量值？')
    expect(sent).toHaveBeenCalledTimes(1)
  })

  it('aborts a pending POST on route change and discards the previous thread result', async () => {
    let submittedSignal: RequestInit['signal']
    const cancelled = vi.fn()
    mockStream((input, init) => {
      submittedSignal = init.signal
      return streamResponse(new ReadableStream({
        start(controller) { controller.enqueue(frame('message.start', turn(input.clientMessageId, 'generating'))) },
        cancel: cancelled,
      }))
    })
    const { router, view } = await open(async config => {
      if (config.url === listApi) return reply(config, { items: [thread], nextCursor: null })
      if (config.url === '/conversations/second') return reply(config, { ...thread, id: 'second', title: '第二个对话' })
      return reply(config, empty)
    })
    await view.get('textarea').setValue('如何记录测量值？')
    await view.get('.composer').trigger('submit')
    await flushPromises()
    await router.push(page + '/second')
    await flushPromises()
    expect(submittedSignal?.aborted).toBe(true)
    expect(cancelled).toHaveBeenCalledOnce()
    expect(view.get('h2').text()).toBe('第二个对话')
    expect(view.text()).not.toContain('完成回答')
  })

  it('stops the active fetch, clears its preview and recovers a cancelled turn before another send', async () => {
    let submittedSignal: RequestInit['signal']
    const sent = mockStream((input, init) => {
      submittedSignal = init.signal
      return streamResponse(new ReadableStream({
        start(controller) {
          controller.enqueue(frame('message.start', turn(input.clientMessageId, 'generating')))
          controller.enqueue(frame('message.delta', { assistantMessageId: 'b-assistant', delta: '未保存片段' }))
        },
      }))
    })
    const { view } = await open(async config => {
      if (config.url === listApi) return reply(config, { items: [thread], nextCursor: null })
      if (!config.params?.clientMessageId) return reply(config, empty)
      const saved = turn(config.params.clientMessageId, 'cancelled')
      return reply(config, { items: [saved.userMessage, saved.assistantMessage], nextCursor: null })
    })
    await view.get('textarea').setValue('如何记录测量值？')
    await view.get('.composer').trigger('submit')
    await flushPromises()
    expect(view.text()).toContain('未保存片段')
    await view.findAll('button').find(button => button.text() === '停止生成')!.trigger('click')
    await flushPromises()
    expect(submittedSignal?.aborted).toBe(true)
    expect(view.text()).not.toContain('未保存片段')
    expect(view.text()).toContain('生成已取消')
    expect(view.findAll('.assistant')).toHaveLength(1)
    await view.findAll('button').find(button => button.text() === '重新提问')!.trigger('click')
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('如何记录测量值？')
    expect(sent).toHaveBeenCalledTimes(1)
  })

  it.each(['disconnect', 'error'])('reconciles %s after start and uses the persisted message without resending', async (mode) => {
    let id = ''
    const sent = mockStream(input => {
      id = input.clientMessageId
      return streamResponse(new ReadableStream({
        start(controller) {
          controller.enqueue(frame('message.start', turn(id, 'generating')))
          controller.enqueue(frame('message.delta', { assistantMessageId: 'b-assistant', delta: '未保存片段' }))
          if (mode === 'error') controller.enqueue(frame('message.error', { requestId: 'fixture',
            assistantMessageId: 'b-assistant', code: 'RAG_CONTEXT_CHANGED', message: '资料在生成期间发生变化' }))
          controller.close()
        },
      }))
    })
    const { view } = await open(async config => {
      if (config.url === listApi) return reply(config, { items: [thread], nextCursor: null })
      if (!config.params?.clientMessageId) return reply(config, empty)
      expect(config.params.clientMessageId).toBe(id)
      const saved = turn(id, mode === 'error' ? 'failed' : 'completed')
      return reply(config, { items: [saved.userMessage, saved.assistantMessage], nextCursor: null })
    })
    await view.get('textarea').setValue('如何记录测量值？')
    await view.get('.composer').trigger('submit')
    await flushPromises()
    expect(view.findAll('.assistant')).toHaveLength(1)
    expect(view.text()).not.toContain('未保存片段')
    if (mode === 'error') {
      expect(view.get('[role="alert"]').text()).toBe('资料在生成期间发生变化')
      expect(view.find('.citations').exists()).toBe(false)
    } else {
      expect(view.text()).toContain('完成回答')
      expect(view.text()).not.toContain('连接中断')
      expect(view.get('.citations').findAll('a')).toHaveLength(1)
    }
    expect(sent).toHaveBeenCalledTimes(1)
  })

  it('restores archived history while omitting the composer', async () => {
    const history = turn('saved')
    const { view } = await open(async config => config.url === listApi
      ? reply(config, { items: [thread], nextCursor: null })
      : reply(config, { items: [history.assistantMessage, history.userMessage], nextCursor: null }),
    page + '/first', { ...thread, archivedAt: at })
    expect(view.text()).toContain('知识库已归档')
    expect(view.get('.assistant').text()).toContain('完成回答')
    expect(view.find('textarea').exists()).toBe(false)
  })
})
