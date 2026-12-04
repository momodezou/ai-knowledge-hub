import { AxiosError, type AxiosAdapter } from 'axios'
import ElementPlus from 'element-plus'
import { createPinia } from 'pinia'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryHistory } from 'vue-router'
import { connectHttpAuth, http } from '@/api/http'
import { createAppRouter } from '@/router'
import { useAuthStore } from '@/stores/auth'
import App from './App.vue'

const user = { id: 'fixture', email: 'reader@example.invalid', role: 'user', status: 'active', createdAt: '2026-01-01' }
const session = { data: { user, csrfToken: 'fixture-csrf' }, requestId: 'fixture' }
const originalAdapter = http.defaults.adapter
let dispose: (() => void) | undefined

function reply(config: Parameters<AxiosAdapter>[0], status: number, data?: unknown, headers: Record<string, string> = {}) {
  const response = { config, status, data, statusText: String(status), headers }
  if (status >= 400) throw new AxiosError('fixture failure', undefined, config, undefined, response)
  return response
}

function problem(config: Parameters<AxiosAdapter>[0], status: number, code: string, headers?: Record<string, string>) {
  return reply(config, status, { error: { code, message: 'fixture message' }, requestId: 'fixture' }, headers)
}

async function open(path: string, adapter: AxiosAdapter) {
  http.defaults.adapter = adapter
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  const router = createAppRouter(pinia, createMemoryHistory())
  const disconnect = connectHttpAuth({ snapshot: auth.snapshot, expire: auth.expire })
  dispose = disconnect
  await router.push(path)
  const wrapper = mount(App, { global: { plugins: [pinia, router, ElementPlus] } })
  dispose = () => {
    wrapper.unmount()
    disconnect()
  }
  await flushPromises()
  return { router, wrapper, auth }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  http.defaults.adapter = originalAdapter
})

describe('Authentication routes and forms', () => {
  it('returns to the protected destination after login and sends an empty logout with CSRF', async () => {
    const calls: string[] = []
    const target = '/app?view=library#saved'
    const { wrapper, router, auth } = await open(target, async (config) => {
      calls.push(config.url ?? '')
      if (config.url === '/auth/me') return problem(config, 401, 'UNAUTHENTICATED')
      if (config.url === '/auth/login') {
        expect(config.headers.has('X-CSRF-Token')).toBe(false)
        return reply(config, 200, session)
      }
      expect(config.url).toBe('/auth/logout')
      expect(config.headers.get('X-CSRF-Token')).toBe('fixture-csrf')
      expect(config.data).toBeUndefined()
      return reply(config, 204)
    })

    expect(router.currentRoute.value.query.redirect).toBe(target)
    expect(wrapper.get('main h1').text()).toBe('登录知识库')
    await wrapper.get('#auth-email').setValue(user.email)
    await wrapper.get('#auth-password').setValue('fixture-password')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(router.currentRoute.value.fullPath).toBe(target)
    expect(wrapper.get('main h1').text()).toBe('欢迎使用 AI Knowledge Hub')
    expect(wrapper.get('header').text()).toContain(user.email)
    await wrapper.get('header button').trigger('click')
    await flushPromises()
    expect(router.currentRoute.value.name).toBe('login')
    expect(auth).toMatchObject({ status: 'anonymous', csrfToken: null })
    expect(calls).toEqual(['/auth/me', '/auth/login', '/auth/logout'])
  })

  it.each(['/login', '/register'])('redirects an authenticated visit to %s into the app', async (path) => {
    const { router } = await open(`${path}?redirect=//untrusted.example.invalid`, async config => reply(config, 200, session))
    expect(router.currentRoute.value.path).toBe('/app')
  })

  it('keeps an unavailable protected route and recovers after an explicit check', async () => {
    const adapter = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => problem(config, 503, 'INTERNAL_SERVER_ERROR'))
      .mockImplementationOnce(async config => reply(config, 200, session))
    const { wrapper, router } = await open('/app', adapter)
    expect(router.currentRoute.value.path).toBe('/app')
    expect(wrapper.get('h1').text()).toBe('认证服务暂不可用')
    await wrapper.get('button').trigger('click')
    await flushPromises()
    expect(wrapper.get('main h1').text()).toBe('欢迎使用 AI Knowledge Hub')
    expect(adapter).toHaveBeenCalledTimes(2)
  })

  it('normalizes registration passwords to NFC, keeps whitespace and leaves the visitor signed out', async () => {
    const sent = vi.fn()
    const { auth, router, wrapper } = await open('/register', async (config) => {
      if (config.url === '/auth/me') return problem(config, 401, 'UNAUTHENTICATED')
      sent(config.url, JSON.parse(config.data))
      return reply(config, 201, { data: user, requestId: 'registered' })
    })
    const password = ' ' + 'e\u0301'.repeat(13) + ' '
    await wrapper.get('#auth-email').setValue('  reader@example.invalid  ')
    await wrapper.get('#auth-password').setValue(password)
    await wrapper.get('#auth-confirmation').setValue('mismatch')
    await wrapper.get('form').trigger('submit')
    await vi.waitFor(() => expect(wrapper.text()).toContain('两次输入的密码不一致'))
    expect(sent).not.toHaveBeenCalled()

    await wrapper.get('#auth-confirmation').setValue(password.normalize('NFC'))
    await wrapper.get('button[aria-label="显示或隐藏密码"]').trigger('click')
    expect(wrapper.get('#auth-password').attributes('type')).toBe('text')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(sent).toHaveBeenCalledExactlyOnceWith('/auth/register', { email: user.email, password: password.normalize('NFC') })
    expect(router.currentRoute.value.name).toBe('login')
    expect(wrapper.get('[role="status"]').text()).toContain('注册成功')
    expect((wrapper.get('#auth-email').element as HTMLInputElement).value).toBe(user.email)
    expect(auth).toMatchObject({ status: 'anonymous', user: null, csrfToken: null })
  })

  it.each([
    [401, 'INVALID_CREDENTIALS', '邮箱或密码不正确。'],
    [429, 'RATE_LIMITED', '尝试次数过多，请稍后重试。'],
    [503, 'RATE_LIMITER_UNAVAILABLE', '登录服务暂不可用，请稍后重试。'],
  ])('shows the login error for HTTP %s', async (status, code, message) => {
    const login = vi.fn()
    const { wrapper, router, auth } = await open('/login', async (config) => {
      if (config.url === '/auth/me') return problem(config, 401, 'UNAUTHENTICATED')
      login()
      return problem(config, status, code, status === 429 ? { 'Retry-After': '10' } : undefined)
    })
    await wrapper.get('#auth-email').setValue(user.email)
    await wrapper.get('#auth-password').setValue('wrong-fixture-password')
    await wrapper.get('form').trigger('submit')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe(message)
    expect(router.currentRoute.value.path).toBe('/login')
    expect(auth.status).toBe('anonymous')
    if (status === 429) {
      expect(wrapper.get('button[type="submit"]').attributes()).toHaveProperty('disabled')
      await wrapper.get('form').trigger('submit')
      expect(login).toHaveBeenCalledOnce()
    }
  })

  it('returns to login when a protected request reports a confirmed expired session', async () => {
    const { router, auth, wrapper } = await open('/app', async (config) => config.url === '/auth/me'
      ? reply(config, 200, session)
      : problem(config, 401, 'UNAUTHENTICATED'))
    await expect(http.get('/protected')).rejects.toMatchObject({ code: 'UNAUTHENTICATED' })
    await flushPromises()
    expect(auth.csrfToken).toBeNull()
    expect(router.currentRoute.value.query.redirect).toBe('/app')
    expect(wrapper.get('h1').text()).toBe('登录知识库')
  })
})
