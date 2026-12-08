import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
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

function waitForRelease() {
  let resolve!: () => void
  const promise = new Promise<void>(release => { resolve = release })
  return { promise, resolve }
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
})

describe('Knowledge base conversations', () => {
  it('sends once on Enter, waits for a complete answer, and renders authorized source links and historical status', async () => {
    const done = waitForRelease()
    const sent = vi.fn()
    const { view } = await open(async config => {
      if (config.url === listApi) return reply(config, { items: [thread], nextCursor: null })
      if (config.method === 'get') return reply(config, empty)
      expect(config.url).toBe(messagesApi)
      const input = JSON.parse(config.data)
      sent(input, config.headers.get('X-CSRF-Token'))
      await done.promise
      return reply(config, turn(input.clientMessageId), 201)
    })
    const field = view.get('textarea')
    await field.setValue('如何记录测量值？')
    await field.trigger('keydown', { key: 'Enter', shiftKey: true })
    expect(sent).not.toHaveBeenCalled()
    await field.trigger('keydown', { key: 'Enter' })
    await view.get('.composer').trigger('submit')
    await flushPromises()
    expect(sent).toHaveBeenCalledTimes(1)
    expect(sent).toHaveBeenCalledWith({ content: '如何记录测量值？', clientMessageId: expect.any(String) }, 'fixture-csrf')
    expect(view.text()).toContain('正在生成回答')
    expect(view.text()).not.toContain('完成回答')
    done.resolve()
    await flushPromises()
    expect(view.get('.assistant > strong').text()).toBe('助手')
    expect(view.get('.assistant').text()).toContain('完成回答')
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
    let sent = 0
    const { view } = await open(async config => {
      if (config.url === listApi) return reply(config, { items: [thread], nextCursor: null })
      if (config.method === 'post') {
        sent += 1
        id = JSON.parse(config.data).clientMessageId
        throw new AxiosError('offline fixture disconnect', AxiosError.ERR_NETWORK, config)
      }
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
    expect(sent).toBe(1)
    await view.findAll('button').find(button => button.text() === '重新提问')!.trigger('click')
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('如何记录测量值？')
    expect(sent).toBe(1)
  })

  it('aborts a pending POST on route change and discards the previous thread result', async () => {
    const done = waitForRelease()
    let submittedSignal: InternalAxiosRequestConfig['signal']
    const { router, view } = await open(async config => {
      if (config.url === listApi) return reply(config, { items: [thread], nextCursor: null })
      if (config.url === '/conversations/second') return reply(config, { ...thread, id: 'second', title: '第二个对话' })
      if (config.method === 'get') return reply(config, empty)
      submittedSignal = config.signal
      await done.promise
      return reply(config, turn('old'), 201)
    })
    await view.get('textarea').setValue('如何记录测量值？')
    await view.get('.composer').trigger('submit')
    await flushPromises()
    await router.push(page + '/second')
    await flushPromises()
    expect(submittedSignal?.aborted).toBe(true)
    done.resolve()
    await flushPromises()
    expect(view.get('h2').text()).toBe('第二个对话')
    expect(view.text()).not.toContain('完成回答')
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
