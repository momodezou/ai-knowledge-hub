import { AxiosError, type AxiosAdapter } from 'axios'
import ElementPlus from 'element-plus'
import { createPinia, disposePinia } from 'pinia'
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

function deferResponse() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function open(path: string, adapter: AxiosAdapter, library?: AxiosAdapter) {
  http.defaults.adapter = async config =>
    config.url === '/knowledge-bases' && config.method === 'get'
      ? library ? library(config) : reply(config, 200, { data: { items: [], nextCursor: null }, requestId: 'fixture' })
      : adapter(config)
  const pinia = createPinia()
  const auth = useAuthStore(pinia)
  const router = createAppRouter(pinia, createMemoryHistory())
  const disconnect = connectHttpAuth({ snapshot: auth.snapshot, expire: auth.expire })
  dispose = () => {
    disconnect()
    disposePinia(pinia)
  }
  await router.push(path)
  const wrapper = mount(App, { attachTo: document.body, global: { plugins: [pinia, router, ElementPlus] } })
  const disposeApp = dispose
  dispose = () => {
    wrapper.unmount()
    disposeApp()
  }
  await flushPromises()
  return { router, wrapper, auth }
}

afterEach(() => {
  dispose?.()
  dispose = undefined
  vi.useRealTimers()
  vi.unstubAllGlobals()
  http.defaults.adapter = originalAdapter
})

describe('Authentication routes and forms', () => {
  it('blocks duplicate login submissions, releases the form on success and returns to the protected destination', async () => {
    const calls: string[] = []
    const login = deferResponse()
    const target = '/app?view=library#saved'
    const { wrapper, router, auth } = await open(target, async (config) => {
      calls.push(config.url ?? '')
      if (config.url === '/auth/me') return problem(config, 401, 'UNAUTHENTICATED')
      if (config.url === '/auth/login') {
        expect(config.headers.has('X-CSRF-Token')).toBe(false)
        await login.promise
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
    const form = wrapper.get('form')
    const submit = wrapper.get<HTMLButtonElement>('button[type="submit"]')
    submit.element.click()
    submit.element.click()
    await flushPromises()
    expect(calls).toEqual(['/auth/me', '/auth/login'])
    expect(submit.element.disabled).toBe(true)
    expect(form.attributes('aria-busy')).toBe('true')
    expect(router.currentRoute.value.name).toBe('login')

    submit.element.click()
    await form.trigger('submit')
    await flushPromises()
    expect(calls).toEqual(['/auth/me', '/auth/login'])

    login.resolve()
    await flushPromises()
    expect(form.attributes('aria-busy')).toBe('false')
    expect(submit.element.disabled).toBe(false)
    expect(router.currentRoute.value.fullPath).toBe(target)
    expect(wrapper.get('main h1').text()).toBe('知识库')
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
    expect(wrapper.get('main h1').text()).toBe('知识库')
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
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await wrapper.get('form').trigger('submit')
    await vi.runOnlyPendingTimersAsync()
    expect(wrapper.text()).toContain('两次输入的密码不一致')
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
    [503, 'RATE_LIMITER_UNAVAILABLE', '登录服务暂不可用，请稍后重试。'],
  ])('releases the login form after HTTP %s and allows another submission', async (status, code, message) => {
    const first = deferResponse()
    const login = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => {
        await first.promise
        return problem(config, status, code)
      })
      .mockImplementationOnce(async config => reply(config, 200, session))
    const { wrapper, router, auth } = await open('/login', async (config) => {
      if (config.url === '/auth/me') return problem(config, 401, 'UNAUTHENTICATED')
      expect(config.url).toBe('/auth/login')
      return login(config)
    })
    await wrapper.get('#auth-email').setValue(user.email)
    await wrapper.get('#auth-password').setValue('wrong-fixture-password')
    const form = wrapper.get('form')
    const submit = wrapper.get<HTMLButtonElement>('button[type="submit"]')
    await form.trigger('submit')
    await flushPromises()
    expect(login).toHaveBeenCalledOnce()
    expect(submit.element.disabled).toBe(true)
    expect(form.attributes('aria-busy')).toBe('true')

    first.resolve()
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe(message)
    expect(router.currentRoute.value.path).toBe('/login')
    expect(auth.status).toBe('anonymous')
    expect(form.attributes('aria-busy')).toBe('false')
    expect(submit.element.disabled).toBe(false)
    expect(login).toHaveBeenCalledOnce()

    await wrapper.get('#auth-password').setValue('fixture-password')
    submit.element.click()
    await flushPromises()
    expect(login).toHaveBeenCalledTimes(2)
    expect(router.currentRoute.value.path).toBe('/app')
  })

  it('blocks clicks and form submissions during Retry-After and allows login when it expires', async () => {
    const login = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => problem(config, 429, 'RATE_LIMITED', { 'Retry-After': '2' }))
      .mockImplementationOnce(async config => reply(config, 200, session))
    const { wrapper, router } = await open('/login', async (config) => {
      if (config.url === '/auth/me') return problem(config, 401, 'UNAUTHENTICATED')
      expect(config.url).toBe('/auth/login')
      return login(config)
    })
    await wrapper.get('#auth-email').setValue(user.email)
    await wrapper.get('#auth-password').setValue('fixture-password')
    const form = wrapper.get('form')
    const submit = wrapper.get<HTMLButtonElement>('button[type="submit"]')
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    submit.element.click()
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('尝试次数过多，请稍后重试。')
    expect(submit.text()).toBe('2 秒后可重试')
    expect(submit.element.disabled).toBe(true)
    expect(form.attributes('aria-busy')).toBe('false')

    submit.element.click()
    submit.element.click()
    await form.trigger('submit')
    await form.trigger('submit')
    await vi.advanceTimersByTimeAsync(1_999)
    expect(submit.text()).toBe('1 秒后可重试')
    expect(submit.element.disabled).toBe(true)
    await form.trigger('submit')
    await flushPromises()
    expect(login).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1)
    expect(submit.text()).toBe('登录')
    expect(submit.element.disabled).toBe(false)
    expect(login).toHaveBeenCalledOnce()
    submit.element.click()
    await flushPromises()
    expect(login).toHaveBeenCalledTimes(2)
    expect(router.currentRoute.value.path).toBe('/app')
  })

  it('blocks duplicate registrations, shows an error on failure and goes to login after a successful retry', async () => {
    const first = deferResponse()
    const register = vi.fn<AxiosAdapter>()
      .mockImplementationOnce(async config => {
        await first.promise
        return problem(config, 409, 'EMAIL_ALREADY_REGISTERED')
      })
      .mockImplementationOnce(async config => reply(config, 201, { data: user, requestId: 'registered' }))
    const { wrapper, router, auth } = await open('/register', async (config) => {
      if (config.url === '/auth/me') return problem(config, 401, 'UNAUTHENTICATED')
      expect(config.url).toBe('/auth/register')
      return register(config)
    })
    const password = 'fixture-registration-password'
    await wrapper.get('#auth-email').setValue('registered@example.invalid')
    await wrapper.get('#auth-password').setValue(password)
    await wrapper.get('#auth-confirmation').setValue(password)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const form = wrapper.get('form')
    const submit = wrapper.get<HTMLButtonElement>('button[type="submit"]')
    submit.element.click()
    await form.trigger('submit')
    await flushPromises()
    expect(register).toHaveBeenCalledOnce()
    expect(submit.element.disabled).toBe(true)
    expect(form.attributes('aria-busy')).toBe('true')
    expect(router.currentRoute.value.name).toBe('register')

    submit.element.click()
    await form.trigger('submit')
    await flushPromises()
    expect(register).toHaveBeenCalledOnce()

    first.resolve()
    await flushPromises()
    await vi.runOnlyPendingTimersAsync()
    expect(wrapper.get('#email-error').text()).toBe('此邮箱已注册，可以直接登录')
    expect(router.currentRoute.value.name).toBe('register')
    expect(form.attributes('aria-busy')).toBe('false')
    expect(submit.element.disabled).toBe(false)
    expect(register).toHaveBeenCalledOnce()

    await wrapper.get('#auth-email').setValue(user.email)
    submit.element.click()
    await flushPromises()
    expect(register).toHaveBeenCalledTimes(2)
    expect(router.currentRoute.value.name).toBe('login')
    expect(auth.status).toBe('anonymous')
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

  it('navigates on another tab’s session changes and sends the refreshed CSRF token', async () => {
    const NativeBroadcastChannel = globalThis.BroadcastChannel
    vi.stubGlobal('BroadcastChannel', NativeBroadcastChannel)
    const peer = new NativeBroadcastChannel('ai-knowledge-hub:auth')
    const destination = '/app?view=library#saved'
    let currentSession: typeof session | undefined
    const check = vi.fn()
    try {
      const { router, wrapper, auth } = await open(destination, async config => {
        if (config.url === '/auth/me') {
          check(config.baseURL)
          return currentSession ? reply(config, 200, currentSession) : problem(config, 401, 'UNAUTHENTICATED')
        }
        expect(config.headers.get('X-CSRF-Token')).toBe('rotated-fixture-csrf')
        return reply(config, 204)
      })
      expect(router.currentRoute.value.name).toBe('login')

      currentSession = session
      peer.postMessage('SESSION_CHANGED')
      await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe(destination))
      expect(wrapper.get('header').text()).toContain(user.email)

      const rotatedUser = { ...user, id: 'rotated-fixture', email: 'next-reader@example.invalid' }
      currentSession = { ...session, data: { user: rotatedUser, csrfToken: 'rotated-fixture-csrf' } }
      peer.postMessage('SESSION_CHANGED')
      await vi.waitFor(() => expect(wrapper.get('header').text()).toContain(rotatedUser.email))
      await http.post('/protected')

      peer.postMessage('SESSION_ENDED')
      await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('login'))
      expect(router.currentRoute.value.query.redirect).toBe(destination)
      expect(auth).toMatchObject({ status: 'anonymous', user: null, csrfToken: null })
      expect(check.mock.calls).toEqual([['/api/v1'], ['/api/v1'], ['/api/v1']])
    } finally {
      peer.close()
    }
  })

  it('resets workspace data when the authenticated user changes and discards a late list response', async () => {
    const delayed = deferResponse()
    const otherUser = { ...user, id: 'other-user', email: 'other@example.invalid' }
    const date = '2026-12-05T08:00:00.000Z'
    const library = (name: string) => ({
      data: { items: [{ id: name, name, description: null, archivedAt: null, documentCount: 0, createdAt: date, updatedAt: date }], nextCursor: null },
      requestId: 'fixture',
    })
    let reads = 0
    const { auth, wrapper } = await open('/app', async config => {
      if (config.url === '/auth/login') return reply(config, 200, { ...session, data: { ...session.data, user: otherUser } })
      if (config.url === '/auth/logout') return reply(config, 204)
      expect(config.url).toBe('/auth/me')
      return reply(config, 200, session)
    }, async config => {
      reads += 1
      if (reads === 1) return reply(config, 200, library('Alice private'))
      if (reads === 2) {
        await delayed.promise
        return reply(config, 200, library('Alice late response'))
      }
      return reply(config, 200, library('Bob private'))
    })
    expect(wrapper.text()).toContain('Alice private')
    await wrapper.get('input[type="search"]').setValue('迟到查询')
    await wrapper.get('form[role="search"]').trigger('submit')
    await flushPromises()
    expect(reads).toBe(2)

    await auth.login(otherUser.email, 'fixture-password')
    await flushPromises()
    delayed.resolve()
    await flushPromises()
    expect(wrapper.text()).toContain('Bob private')
    expect(wrapper.text()).not.toContain('Alice')
    expect((wrapper.get('input[type="search"]').element as HTMLInputElement).value).toBe('')

    await wrapper.get('header button').trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('Bob private')
  })
})
