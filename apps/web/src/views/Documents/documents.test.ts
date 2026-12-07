import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import type { DocumentTask, KnowledgeBase, MarkdownContentResponse } from '@ai-knowledge-hub/shared'
import ElementPlus from 'element-plus'
import { createPinia, disposePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory } from 'vue-router'
import { connectHttpAuth, http } from '@/api/http'
import App from '@/App.vue'
import { createAppRouter } from '@/router'
import { useAuthStore } from '@/stores/auth'

const date = '2026-12-06T10:12:00.000Z'
const user = { id: 'alice', email: 'alice@example.invalid', role: 'user', status: 'active', createdAt: date }
const library: KnowledgeBase = { id: 'library', name: '读书笔记', description: null, archivedAt: null, documentCount: 1,
  createdAt: date, updatedAt: date }
const entry: MarkdownContentResponse = { id: 'entry', knowledgeBaseId: library.id, fileName: '第一篇', mimeType: 'text/markdown',
  sourceType: 'markdown_editor', sizeBytes: 8, contentVersion: 1, indexedVersion: null, status: 'queued',
  errorCode: null, createdAt: date, updatedAt: date, content: '# 原文' }
const listPath = '/app/knowledge-bases/library/documents'
const editorPath = `${listPath}/entry`
const listApi = '/knowledge-bases/library/documents'
const contentApi = '/documents/entry/content'
const originalAdapter = http.defaults.adapter
let cleanup: (() => void) | undefined

function reply(config: InternalAxiosRequestConfig, data?: unknown, status = 200) {
  return { config, data: data === undefined ? undefined : { data, requestId: 'fixture' }, status, statusText: '', headers: {} }
}

function problem(config: InternalAxiosRequestConfig, status: number, code: string, message: string): never {
  throw new AxiosError(message, undefined, config, undefined, {
    ...reply(config, undefined, status), data: { error: { code, message }, requestId: 'fixture' },
  })
}

function session(account = user) {
  return { user: account, csrfToken: 'fixture-csrf' }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function button(view: VueWrapper, label: string) {
  const match = view.findAll('button').find(item => item.text() === label)
  if (!match) throw new Error(`Missing button ${label}`)
  return match
}

async function open(path: string, adapter: AxiosAdapter, base = library) {
  http.defaults.adapter = async config => {
    if (config.url === '/auth/me') return reply(config, session())
    if (config.url === '/knowledge-bases') return reply(config, { items: [base], nextCursor: null })
    if (config.url === '/knowledge-bases/library') return reply(config, base)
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
  return { view, router, auth }
}

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  http.defaults.adapter = originalAdapter
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('Document workspace', () => {
  it('lists, loads more, searches, and creates a Markdown once before opening the editor', async () => {
    const pending = deferred()
    const create = vi.fn()
    const { view, router } = await open(listPath, async config => {
      if (config.url === `${listApi}/markdown`) {
        create(JSON.parse(config.data), config.headers.get('X-CSRF-Token'))
        await pending.promise
        return reply(config, { ...entry, taskId: 'task' }, 201)
      }
      if (config.url === contentApi) return reply(config, entry)
      expect(config.url).toBe(listApi)
      if (config.params.search) return reply(config, { items: [], nextCursor: null })
      if (config.params.cursor) return reply(config, { items: [{ ...entry, id: 'second', fileName: '第二篇' }], nextCursor: null })
      return reply(config, { items: [entry], nextCursor: 'next' })
    })
    expect(view.get('h1').text()).toBe(library.name)
    expect(view.text()).toContain('1 篇文档')
    expect(view.text()).toContain('待索引')
    await button(view, '加载更多').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('第二篇')
    await view.get('input[type="search"]').setValue('无匹配')
    await view.get('form[role="search"]').trigger('submit')
    await flushPromises()
    expect(view.text()).toContain('没有匹配的文档')
    await button(view, '新建 Markdown').trigger('click')
    await view.get('#document-title-input').setValue('  第一篇 ')
    const form = view.get('form.create-document')
    await form.trigger('submit')
    await form.trigger('submit')
    expect(create).toHaveBeenCalledExactlyOnceWith({ title: '第一篇', content: '' }, 'fixture-csrf')
    pending.resolve()
    await vi.waitFor(() => {
      expect(router.currentRoute.value.path).toBe(editorPath)
      expect(view.get('h1').text()).toBe(entry.fileName)
    })
  })

  it('updates the sanitized live preview, switches views and blocks duplicate saves', async () => {
    const pending = deferred()
    const patch = vi.fn()
    const { view } = await open(editorPath, async config => {
      if (config.method === 'get') return reply(config, entry)
      expect(config.url).toBe(contentApi)
      patch(JSON.parse(config.data))
      await pending.promise
      return reply(config, { ...entry, contentVersion: 2, taskId: 'task' })
    })
    const text = '# 新标题\n\n**安全文本**\n\n[合法链接](https://example.invalid)\n\n' +
      '<img src="x" onerror="alert(1)"><script>bad()</script>\n\n[危险](javascript:alert(1))\n\n![远程](https://example.invalid/a.png)'
    await view.get('textarea').setValue(text)
    const preview = view.get('[aria-label="Markdown 预览"]')
    expect(preview.get('h1').text()).toBe('新标题')
    expect(preview.get('strong').text()).toBe('安全文本')
    expect(preview.findAll('a').map(link => link.attributes('href'))).toEqual(['https://example.invalid'])
    expect(preview.find('img, script, [onerror]').exists()).toBe(false)
    expect(preview.text()).toContain('远程')
    await button(view, '原文').trigger('click')
    expect(view.find('[aria-label="Markdown 预览"]').exists()).toBe(false)
    await button(view, '预览').trigger('click')
    expect(view.find('textarea').exists()).toBe(false)
    await button(view, '分屏').trigger('click')
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe(text)
    const save = button(view, '保存')
    await save.trigger('click')
    await save.trigger('click')
    expect(patch).toHaveBeenCalledExactlyOnceWith({ content: text, expectedContentVersion: 1 })
    pending.resolve()
    await flushPromises()
    expect(view.text()).toContain('已保存版本 2')
    expect(view.text()).not.toContain('有未保存的修改')
  })

  it('preserves the draft on failure and conflict, then requires explicit resolution before a new save', async () => {
    const patch = vi.fn()
    let reading = 0
    const { view } = await open(editorPath, async config => {
      if (config.method === 'get') return reply(config, ++reading === 1 ? entry : { ...entry, contentVersion: 2, content: '他人保存的内容' })
      patch(JSON.parse(config.data))
      if (patch.mock.calls.length === 1) return problem(config, 503, 'UNAVAILABLE', '暂时无法保存')
      if (patch.mock.calls.length === 2) return problem(config, 409, 'DOCUMENT_VERSION_CONFLICT', '冲突')
      return reply(config, { ...entry, contentVersion: 3, taskId: 'task' })
    })
    await view.get('textarea').setValue('我的草稿')
    await button(view, '保存').trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toBe('暂时无法保存')
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('我的草稿')
    await button(view, '保存').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('你的草稿已保留')
    await button(view, '保存').trigger('click')
    expect(patch).toHaveBeenCalledTimes(2)
    await button(view, '查看服务器版本').trigger('click')
    await flushPromises()
    expect(view.get('pre').text()).toBe('他人保存的内容')
    expect((view.get('textarea').element as HTMLTextAreaElement).value).toBe('我的草稿')
    await button(view, '保留草稿并以最新版本继续编辑').trigger('click')
    await button(view, '保存').trigger('click')
    await flushPromises()
    expect(patch).toHaveBeenLastCalledWith({ content: '我的草稿', expectedContentVersion: 2 })
    expect(view.text()).toContain('已保存版本 3')
  })

  it('warns before leaving dirty content and only deletes after confirmation', async () => {
    const pending = deferred()
    const remove = vi.fn()
    const confirmation = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { view, router } = await open(editorPath, async config => {
      if (config.method === 'delete') {
        remove(config.url)
        await pending.promise
        return reply(config, undefined, 204)
      }
      return reply(config, config.url === contentApi ? entry : { items: [], nextCursor: null })
    })
    await view.get('textarea').setValue('未保存草稿')
    const leave = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leave)
    expect(leave.defaultPrevented).toBe(true)
    await router.push(listPath)
    expect(router.currentRoute.value.path).toBe(editorPath)
    await button(view, '退出登录').trigger('click')
    expect(confirmation).toHaveBeenCalledTimes(2)
    await button(view, '删除文档').trigger('click')
    await button(view, '取消').trigger('click')
    expect(remove).not.toHaveBeenCalled()
    await button(view, '删除文档').trigger('click')
    const confirmDelete = button(view, '确认删除')
    await confirmDelete.trigger('click')
    await confirmDelete.trigger('click')
    expect(remove).toHaveBeenCalledExactlyOnceWith('/documents/entry')
    pending.resolve()
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(listPath)
    expect(confirmation).toHaveBeenCalledTimes(2)
    const after = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(after)
    expect(after.defaultPrevented).toBe(false)
  })

  it('shows archived documents as read-only and discards an old user’s delayed response', async () => {
    const pending = deferred()
    let reads = 0
    const base = { ...library, archivedAt: date }
    const { view, auth } = await open(editorPath, async config => {
      if (config.url === '/auth/login') return reply(config, session({ ...user, id: 'bob', email: 'bob@example.invalid' }))
      if (++reads === 1) {
        await pending.promise
        return reply(config, { ...entry, content: '上一账号的私有正文' })
      }
      return reply(config, { ...entry, content: '当前账号正文' })
    }, base)
    expect(view.text()).toContain('正在读取文档')
    await auth.login('bob@example.invalid', 'fixture-password')
    await flushPromises()
    pending.resolve()
    await flushPromises()
    expect(view.text()).toContain('当前账号正文')
    expect(view.text()).not.toContain('上一账号的私有正文')
    expect(view.text()).toContain('知识库已归档，只读')
    expect(view.findAll('button').map(control => control.text())).not.toContain('保存')
    expect(view.findAll('button').map(control => control.text())).not.toContain('删除文档')
    await button(view, '原文').trigger('click')
    expect(view.get('textarea').element.readOnly).toBe(true)
  })

  it('shows the queued document and reads its task once while processing is unavailable', async () => {
    const task: DocumentTask = {
      id: 'index-task', type: 'reindex_document', resourceId: entry.id, resourceVersion: 1, status: 'queued',
      errorCode: null, processingAvailable: false, createdAt: date, updatedAt: date,
    }
    const readTask = vi.fn()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { view, router } = await open(listPath, async config => {
      const document = { ...entry, indexingAvailable: false, taskId: task.id }
      if (config.url === listApi) return reply(config, { items: [document], nextCursor: null })
      if (config.url === contentApi) return reply(config, document)
      expect(config.url).toBe('/tasks/index-task')
      readTask()
      return reply(config, task)
    })
    expect(view.text()).toContain('待索引')
    expect(view.text()).toContain('后台索引暂不可用。')
    expect(readTask).not.toHaveBeenCalled()
    await router.push(editorPath)
    await flushPromises()
    expect(view.text()).toContain('待索引')
    expect(view.text()).toContain('后台索引暂不可用。')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(readTask).toHaveBeenCalledTimes(1)
  })

  it('uses the real task and document status, then aborts a pending task refresh on navigation', async () => {
    const next = deferred()
    let requests = 0
    let signal: InternalAxiosRequestConfig['signal']
    const task: DocumentTask = {
      id: 'index-task', type: 'reindex_document', resourceId: entry.id, resourceVersion: 1, status: 'running',
      errorCode: null, processingAvailable: true, createdAt: date, updatedAt: date,
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { view, router } = await open(editorPath, async config => {
      if (config.url === contentApi) return reply(config, { ...entry, indexingAvailable: true, taskId: task.id })
      if (config.url === '/documents/entry') return reply(config, { ...entry, status: 'processing' })
      if (config.url === '/tasks/index-task') {
        if (++requests > 1) {
          signal = config.signal
          await next.promise
        }
        return reply(config, task)
      }
      return reply(config, { items: [], nextCursor: null })
    })
    expect(view.text()).toContain('索引中')
    expect(requests).toBe(1)
    await vi.advanceTimersByTimeAsync(5_000)
    expect(requests).toBe(2)
    expect(signal?.aborted).toBe(false)
    await router.push(listPath)
    expect(signal?.aborted).toBe(true)
    next.resolve()
    await flushPromises()
  })

  it('searches semantically once, shows text snippets, and links to the source document', async () => {
    const pending = deferred()
    const runSearch = vi.fn()
    const endpoint = '/knowledge-bases/library/search'
    const { view, router } = await open(listPath, async config => {
      if (config.url === endpoint) {
        runSearch(JSON.parse(config.data), config.headers.get('X-CSRF-Token'))
        if (runSearch.mock.calls.length === 1) return reply(config, { items: [] })
        if (runSearch.mock.calls.length === 2) return problem(config, 503, 'DOCUMENT_INDEX_UNAVAILABLE', '语义搜索暂不可用')
        await pending.promise
        return reply(config, { items: [{
          chunkId: 'chunk', documentId: entry.id, documentTitle: '源文档', contentVersion: 1, position: 0,
          content: '<img src=x onerror=alert(1)>\n测试片段', pageNumber: null, similarity: 0.8123,
        }] })
      }
      if (config.url === contentApi) return reply(config, entry)
      return reply(config, { items: [entry], nextCursor: null })
    })
    const section = view.get('.semantic-search')
    const form = section.get('form')
    const input = section.get('input')
    await input.setValue('  如何缓存？  ')
    await form.trigger('submit')
    await flushPromises()
    expect(runSearch).toHaveBeenCalledExactlyOnceWith({ query: '如何缓存？' }, 'fixture-csrf')
    expect(section.text()).toContain('没有可检索的片段')
    await form.trigger('submit')
    await flushPromises()
    expect(section.get('[role="alert"]').text()).toBe('语义搜索暂不可用')
    await form.trigger('submit')
    await form.trigger('submit')
    expect(runSearch).toHaveBeenCalledTimes(3)
    expect(section.text()).toContain('正在查找片段')
    pending.resolve()
    await flushPromises()
    expect(section.text()).toContain('余弦相似度 0.812')
    expect(section.text()).toContain('<img src=x onerror=alert(1)>')
    expect(section.find('img').exists()).toBe(false)
    const result = section.get('li a')
    expect(result.attributes('href')).toBe(editorPath)
    await result.trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe(editorPath)
  })

  it('cancels a semantic search when switching knowledge bases and drops its late results', async () => {
    const pending = deferred()
    let signal: InternalAxiosRequestConfig['signal']
    const { view, router } = await open(listPath, async config => {
      if (config.url === '/knowledge-bases/next') return reply(config, { ...library, id: 'next', name: '另一知识库' })
      if (config.url?.endsWith('/search')) {
        signal = config.signal
        await pending.promise
        return reply(config, { items: [{ chunkId: 'late', documentTitle: '旧结果', similarity: 0.7 }] })
      }
      return reply(config, { items: [], nextCursor: null })
    })
    await view.get('.semantic-search input').setValue('旧知识库问题')
    await view.get('.semantic-search form').trigger('submit')
    expect(signal?.aborted).toBe(false)
    await router.push('/app/knowledge-bases/next/documents')
    await flushPromises()
    expect(signal?.aborted).toBe(true)
    pending.resolve()
    await flushPromises()
    expect(view.text()).toContain('另一知识库')
    expect(view.text()).not.toContain('旧结果')
  })

  it('retries one failed index and refreshes editor metadata while leaving a draft intact', async () => {
    const failed = { ...entry, status: 'failed', taskId: null, indexingAvailable: true, content: ' \n\t' }
    let taskRequests = 0
    let retries = 0
    const { view } = await open(editorPath, async config => {
      if (config.url === contentApi) return reply(config, failed)
      if (config.url === '/documents/entry/retry') {
        if (++retries === 1) return problem(config, 503, 'DOCUMENT_INDEX_UNAVAILABLE', '索引暂不可用')
        return reply(config, { taskId: 'retry-task' }, 202)
      }
      if (config.url === '/tasks/retry-task') {
        taskRequests++
        return reply(config, { id: 'retry-task', resourceId: entry.id, resourceVersion: 1, status: 'succeeded',
          processingAvailable: true })
      }
      expect(config.url).toBe('/documents/entry')
      return reply(config, { ...failed, indexedVersion: 1, status: 'ready', hasSearchableContent: false })
    })
    await view.get('textarea').setValue('未保存的新草稿')
    await button(view, '重新索引').trigger('click')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toBe('索引暂不可用')
    await button(view, '重新索引').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('已索引')
    expect(view.text()).toContain('无可检索内容')
    expect(view.get('textarea').element.value).toBe('未保存的新草稿')
    expect(taskRequests).toBe(1)
  })

  it('retries from the document list and displays fresh metadata after indexing', async () => {
    const failed = { ...entry, status: 'failed', indexingAvailable: true }
    const retry = vi.fn()
    const { view } = await open(listPath, async config => {
      if (config.url === listApi) return reply(config, { items: [failed], nextCursor: null })
      if (config.url === '/documents/entry/retry') {
        retry(config.headers.get('X-CSRF-Token'))
        return reply(config, { taskId: 'list-retry' }, 202)
      }
      if (config.url === '/tasks/list-retry') return reply(config, {
        id: 'list-retry', resourceId: entry.id, resourceVersion: 1, status: 'succeeded', processingAvailable: true,
      })
      expect(config.url).toBe('/documents/entry')
      return reply(config, { ...failed, status: 'ready', indexedVersion: 1, hasSearchableContent: false })
    })
    await button(view, '重新索引').trigger('click')
    await flushPromises()
    expect(retry).toHaveBeenCalledExactlyOnceWith('fixture-csrf')
    expect(view.get('.document-list').text()).toContain('已索引 · 无可检索内容')
    expect(view.findAll('button').some(control => control.text() === '重新索引')).toBe(false)
  })
})
