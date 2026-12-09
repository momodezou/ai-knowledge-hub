import { AxiosError, type AxiosAdapter } from 'axios'
import { ElButton, ElContainer, ElHeader, ElMain } from 'element-plus'
import { createPinia, disposePinia } from 'pinia'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory } from 'vue-router'
import App from '@/App.vue'
import { connectHttpAuth, http } from '@/api/http'
import { createAppRouter } from '@/router'
import { useAuthStore } from '@/stores/auth'

const charts = vi.hoisted(() => ({
  setOption: vi.fn(), resize: vi.fn(), dispose: vi.fn(),
}))
vi.mock('echarts/core', () => ({ init: () => charts, use: vi.fn() }))

const user = { id: 'signed-in', email: 'reader@example.invalid', status: 'active', createdAt: '2026-12-08T00:00:00.000Z' }
const target = { ...user, id: 'target', email: 'target@example.invalid', role: 'user' }
const recent = { ...target, id: 'recent', email: 'recent@example.invalid' }
const counts = { pending_upload: 0, queued: 0, processing: 0, ready: 0, failed: 0 }
const totals = { knowledgeBaseCount: 0, documentCount: 0, questionCount: 0, documentStatusCounts: counts }
const activity = {
  from: '2026-12-07', to: '2026-12-08', timezone: 'Asia/Shanghai',
  items: [
    { date: '2026-12-07', questionCount: 0, newDocumentCount: 0 },
    { date: '2026-12-08', questionCount: 2, newDocumentCount: 1 },
  ],
}
const originalAdapter = http.defaults.adapter
let dispose: (() => void) | undefined

function response(config: Parameters<AxiosAdapter>[0], data: unknown, status = 200) {
  const reply = { config, status, data: { data, requestId: 'fixture' }, statusText: String(status), headers: {} }
  if (status >= 400) throw new AxiosError('fixture failure', undefined, config, undefined, {
    ...reply, data: { error: { code: 'INTERNAL_SERVER_ERROR', message: 'fixture failure' }, requestId: 'fixture' },
  })
  return reply
}

function button(wrapper: VueWrapper, label: string) {
  const result = wrapper.findAll('button').find(item => item.text() === label)
  if (!result) throw new Error('Missing button ' + label)
  return result
}

async function open(path: string, role: 'user' | 'admin', adapter: AxiosAdapter) {
  http.defaults.adapter = async config => config.url === '/auth/me'
    ? response(config, { user: { ...user, role }, csrfToken: 'fixture-csrf' }) : adapter(config)
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  const router = createAppRouter(pinia, createMemoryHistory())
  const disconnect = connectHttpAuth({ snapshot: auth.snapshot, expire: auth.expire })
  dispose = () => { disconnect(); disposePinia(pinia) }
  await router.push(path)
  const wrapper = mount(App, { attachTo: document.body, global: { plugins: [pinia, router, ElButton, ElContainer, ElHeader, ElMain] } })
  const disposeAuth = dispose
  dispose = () => { wrapper.unmount(); disposeAuth() }
  await flushPromises()
  return { router, wrapper }
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => {
  dispose?.()
  dispose = undefined
  http.defaults.adapter = originalAdapter
})

describe('Statistics dashboard', () => {
  it('renders pie, line and bar data through ECharts and submits both range bounds', async () => {
    const adapter = vi.fn<AxiosAdapter>(async config => config.url === '/stats/overview'
      ? response(config, { ...totals, documentCount: 1, documentStatusCounts: { ...counts, ready: 1 }, questionCount: 2 })
      : response(config, activity))
    const { wrapper } = await open('/app/statistics', 'user', adapter)
    expect(wrapper.findAll('[role="img"]').map(chart => chart.attributes('aria-label'))).toEqual([
      '文档状态分布', '每日提问折线图', '每日新增文档柱状图',
    ])
    const series = charts.setOption.mock.calls.map(([option]) => option.series[0])
    expect(series).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'pie', data: expect.arrayContaining([expect.objectContaining({ value: 1 })]) }),
      expect.objectContaining({ type: 'line', data: [0, 2] }),
      expect.objectContaining({ type: 'bar', data: [0, 1] }),
    ]))
    await wrapper.get('input[type="date"]').setValue('2026-12-08')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(adapter.mock.lastCall?.[0].params).toEqual({ from: '2026-12-08', to: '2026-12-08' })
  })

  it('handles loading, a failed overview, retry, and empty trends without graph instances', async () => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    let attempts = 0
    const { wrapper } = await open('/app/statistics', 'user', async config => {
      if (config.url === '/stats/overview') {
        if (++attempts === 1) {
          await pending
          return response(config, null, 500)
        }
        return response(config, totals)
      }
      return response(config, { ...activity, items: [activity.items[0]] })
    })
    expect(wrapper.get('[role="status"]').text()).toContain('正在加载统计概览')
    finish()
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('无法加载统计概览')
    await button(wrapper, '重试').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('暂无文档')
    expect(wrapper.text()).toContain('该时段暂无提问')
    expect(wrapper.text()).toContain('该时段暂无新增文档')
    expect(charts.setOption).not.toHaveBeenCalled()
  })
})

describe('Administration pages', () => {
  it('redirects ordinary users away from admin routes and hides the workspace link', async () => {
    const adapter = vi.fn<AxiosAdapter>()
    const { wrapper, router } = await open('/app/admin/users', 'user', adapter)
    expect(router.currentRoute.value.name).toBe('forbidden')
    expect(wrapper.get('h1').text()).toBe('无权访问管理后台')
    expect(wrapper.find('aside a[href="/app/admin"]').exists()).toBe(false)
    expect(adapter).not.toHaveBeenCalled()
  })

  it('paginates by cursor, resets pagination on email search, and confirms account status using CSRF', async () => {
    const adapter = vi.fn<AxiosAdapter>(async config => {
      if (config.method === 'patch') {
        expect(config.url).toBe('/admin/users/target')
        expect(config.headers.get('X-CSRF-Token')).toBe('fixture-csrf')
        const { status } = JSON.parse(config.data)
        return response(config, { user: { ...target, status }, result: 'success' })
      }
      expect(config.url).toBe('/admin/users')
      return response(config, config.params.search || config.params.cursor
        ? { items: [target], nextCursor: null } : { items: [recent], nextCursor: 'second-page' })
    })
    const { wrapper } = await open('/app/admin/users', 'admin', adapter)
    expect(wrapper.get('aside a[href="/app/admin"]').text()).toBe('管理后台')
    await button(wrapper, '加载更多').trigger('click')
    await flushPromises()
    expect(adapter.mock.lastCall?.[0].params.cursor).toBe('second-page')
    expect(wrapper.findAll('tbody tr')).toHaveLength(2)
    await wrapper.get('input[type="search"]').setValue(' target ')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(adapter.mock.lastCall?.[0].params).toEqual({ search: 'target', cursor: undefined })
    expect(wrapper.findAll('tbody tr')).toHaveLength(1)
    await button(wrapper, '停用').trigger('click')
    expect(wrapper.get('[role="dialog"]').text()).toContain(target.email)
    await button(wrapper, '确认停用账号').trigger('click')
    await flushPromises()
    expect(wrapper.get('tbody').text()).toContain('已停用')
    expect(wrapper.get('tbody').text()).toContain('启用')
    await button(wrapper, '启用').trigger('click')
    await button(wrapper, '确认启用账号').trigger('click')
    await flushPromises()
    expect(wrapper.get('tbody').text()).toContain('正常')
    expect(wrapper.text()).toContain('账号已启用')
  })

  it('shows a read-only failed-task page and loads an audit page with actor and action filters', async () => {
    const actorId = 'ae99643d-b3a4-4ea7-9487-f2f03ef6a80c'
    const adapter = vi.fn<AxiosAdapter>(async config => config.url === '/admin/tasks'
      ? response(config, {
        items: [{ id: 'task', type: 'reindex_document', resourceId: 'doc', resourceVersion: 2, status: 'failed',
          errorCode: 'DOCUMENT_TASK_FAILED', createdAt: user.createdAt, updatedAt: user.createdAt }],
        nextCursor: null,
      }) : response(config, { items: config.params.actorId ? [{
        id: 'audit', actorId, targetId: 'target', action: 'disable_user', result: 'success', createdAt: user.createdAt,
      }] : [], nextCursor: null }))
    const { wrapper, router } = await open('/app/admin/tasks', 'admin', adapter)
    expect(wrapper.get('tbody').text()).toContain('DOCUMENT_TASK_FAILED')
    expect(wrapper.get('tbody').text()).toContain('重建索引')
    expect(wrapper.find('tbody button').exists()).toBe(false)
    await router.push('/app/admin/audit-logs')
    await flushPromises()
    expect(wrapper.text()).toContain('暂无符合条件的审计记录')
    await wrapper.get('form input').setValue(actorId)
    await wrapper.get('select').setValue('disable_user')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(adapter.mock.lastCall?.[0].params).toEqual({ actorId, action: 'disable_user', cursor: undefined })
    expect(wrapper.get('tbody').text()).toContain(actorId)
  })
})
