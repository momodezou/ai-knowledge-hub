import type { KnowledgeBase } from '@ai-knowledge-hub/shared'
import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import ElementPlus from 'element-plus'
import { flushPromises, mount, RouterLinkStub, type VueWrapper } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { http } from '@/api/http'
import KnowledgeBases from './index.vue'

const originalAdapter = http.defaults.adapter
const date = '2026-12-05T08:00:00.000Z'
const entry: KnowledgeBase = {
  id: '9f087913-148a-460e-aa92-ccbcfbaaff93', name: '读书笔记', description: '第一版',
  archivedAt: null, documentCount: 2, createdAt: date, updatedAt: date,
}
let wrapper: VueWrapper | undefined

function open(adapter: AxiosAdapter) {
  http.defaults.adapter = adapter
  wrapper = mount(KnowledgeBases, {
    attachTo: document.body, global: { plugins: [ElementPlus], stubs: { RouterLink: RouterLinkStub } },
  })
  return wrapper
}

function reply(config: InternalAxiosRequestConfig, data: unknown, status = 200) {
  return { data: { data, requestId: 'fixture' }, status, statusText: '', config, headers: {} }
}

function page(config: InternalAxiosRequestConfig, items: KnowledgeBase[] = [], nextCursor: string | null = null) {
  return reply(config, { items, nextCursor })
}

function fail(config: InternalAxiosRequestConfig, message: string): never {
  throw new AxiosError('fixture', undefined, config, undefined, {
    config, status: 503, statusText: '', headers: {},
    data: { error: { code: 'INTERNAL_SERVER_ERROR', message }, requestId: 'fixture' },
  })
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function button(view: VueWrapper, label: string) {
  const match = view.findAll('button').find(element => element.text() === label)
  if (!match) throw new Error(`Missing button: ${label}`)
  return match
}

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  http.defaults.adapter = originalAdapter
})

describe('Knowledge base workspace', () => {
  it('shows loading, cards, the next page, and empty search or archived results', async () => {
    const initial = deferred()
    const adapter = vi.fn<AxiosAdapter>(async config => {
      const { cursor, status, search } = config.params
      if (status === 'archived' || search) return page(config)
      if (cursor) return page(config, [{ ...entry, id: 'second', name: '算法' }])
      await initial.promise
      return page(config, [entry], 'next-page')
    })
    const view = open(adapter)
    expect(view.get('[role="status"]').text()).toContain('正在加载')
    initial.resolve()
    await flushPromises()
    expect(view.get('h2').text()).toBe(entry.name)
    expect(view.text()).toContain('2 篇文档')
    expect(view.getComponent(RouterLinkStub).props('to')).toEqual({ name: 'documents', params: { knowledgeBaseId: entry.id } })
    await button(view, '加载更多').trigger('click')
    await flushPromises()
    expect(view.findAll('h2').map(title => title.text())).toEqual(['读书笔记', '算法'])
    expect(adapter.mock.calls[1]?.[0].params.cursor).toBe('next-page')

    await view.get('input[type="search"]').setValue('不存在')
    await view.get('form[role="search"]').trigger('submit')
    await flushPromises()
    expect(view.text()).toContain('没有匹配的知识库。')
    await view.get('input[type="search"]').setValue('')
    await view.get('form[role="search"]').trigger('submit')
    await button(view, '已归档').trigger('click')
    await flushPromises()
    expect(adapter.mock.lastCall?.[0].params.status).toBe('archived')
    expect(view.text()).toContain('没有已归档的知识库。')
  })

  it('creates a library and suppresses a second submission while saving', async () => {
    const pending = deferred()
    const writes = vi.fn()
    let items: KnowledgeBase[] = []
    const view = open(async config => {
      if (config.method === 'get') return page(config, items)
      writes(config.method, config.url, JSON.parse(config.data))
      await pending.promise
      items = [entry]
      return reply(config, entry, 201)
    })
    await flushPromises()
    expect(view.text()).toContain('还没有知识库。')
    await button(view, '新建知识库').trigger('click')
    await view.get('#knowledge-base-name').setValue('  读书笔记 ')
    await view.get('#knowledge-base-description').setValue(' 第一版 ')
    const form = view.get('.editor')
    const submit = view.get<HTMLButtonElement>('.editor button[type="submit"]')
    submit.element.click()
    await form.trigger('submit')
    await flushPromises()
    expect(writes).toHaveBeenCalledExactlyOnceWith('post', '/knowledge-bases', { name: '读书笔记', description: '第一版' })
    expect(submit.element.disabled).toBe(true)

    pending.resolve()
    await flushPromises()
    expect(view.text()).toContain('已创建知识库。')
    expect(view.get('h2').text()).toBe(entry.name)
  })

  it('prefills editing and saves a cleared description', async () => {
    const writes = vi.fn()
    let item = entry
    const view = open(async config => {
      if (config.method === 'get') return page(config, [item])
      const input = JSON.parse(config.data)
      writes(config.method, config.url, input)
      item = { ...item, ...input }
      return reply(config, item)
    })
    await flushPromises()
    await view.get('button[aria-label="编辑 读书笔记"]').trigger('click')
    const name = view.get<HTMLInputElement>('#knowledge-base-name')
    const description = view.get<HTMLTextAreaElement>('#knowledge-base-description')
    expect(name.element.value).toBe(entry.name)
    expect(description.element.value).toBe(entry.description)
    await name.setValue(' ')
    await view.get('.editor').trigger('submit')
    expect(view.get('[role="alert"]').text()).toContain('请输入')
    expect(writes).not.toHaveBeenCalled()

    await name.setValue('学习摘录')
    await description.setValue('')
    await view.get('.editor').trigger('submit')
    await flushPromises()
    expect(writes).toHaveBeenCalledExactlyOnceWith('patch', `/knowledge-bases/${entry.id}`,
      { name: '学习摘录', description: null })
    expect(view.get('h2').text()).toBe('学习摘录')
  })

  it('requires confirmation to archive, then displays the item only in the archived view', async () => {
    const writes = vi.fn()
    let item = entry
    const view = open(async config => {
      if (config.method === 'get') {
        return page(config, !!item.archivedAt === (config.params.status === 'archived') ? [item] : [])
      }
      writes(config.url, JSON.parse(config.data))
      item = { ...item, archivedAt: date }
      return reply(config, item)
    })
    await flushPromises()
    await view.get('button[aria-label="归档 读书笔记"]').trigger('click')
    expect(view.get('.editor').text()).toContain('确认归档「读书笔记」')
    expect(writes).not.toHaveBeenCalled()
    await button(view, '取消').trigger('click')
    expect(writes).not.toHaveBeenCalled()
    await view.get('button[aria-label="归档 读书笔记"]').trigger('click')
    await view.get('.editor').trigger('submit')
    await flushPromises()
    expect(writes).toHaveBeenCalledExactlyOnceWith(`/knowledge-bases/${entry.id}`, { archive: true })
    expect(view.text()).toContain('已归档知识库。')
    expect(view.find('h2').exists()).toBe(false)
    await button(view, '已归档').trigger('click')
    await flushPromises()
    expect(view.get('h2').text()).toBe(entry.name)
    expect(view.find('button[aria-label="编辑 读书笔记"]').exists()).toBe(false)
  })

  it('shows retriable list and save failures without dropping the form input', async () => {
    let reads = 0
    let writes = 0
    const view = open(async config => {
      if (config.method === 'get') {
        if (++reads === 1) return fail(config, '列表失败')
        return page(config)
      }
      if (++writes === 1) return fail(config, '暂时无法保存')
      return reply(config, entry, 201)
    })
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toContain('暂时无法加载')
    await button(view, '重试').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('还没有知识库。')
    await button(view, '新建知识库').trigger('click')
    await view.get('#knowledge-base-name').setValue('读书笔记')
    await view.get('.editor').trigger('submit')
    await flushPromises()
    expect(view.get('[role="alert"]').text()).toBe('暂时无法保存')
    expect((view.get('#knowledge-base-name').element as HTMLInputElement).value).toBe('读书笔记')
    await view.get('.editor').trigger('submit')
    await flushPromises()
    expect(writes).toBe(2)
    expect(view.text()).toContain('已创建知识库。')
  })
})
