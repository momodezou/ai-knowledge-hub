import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { HttpError } from '@/api/http'
import * as api from '@/api/modules/auth'
import type { PublicUser } from '@/api/modules/auth'
import { useAuthStore } from './auth'

vi.mock('@/api/modules/auth', () => ({
  getCurrentUser: vi.fn(),
  login: vi.fn(),
  register: vi.fn(),
  logout: vi.fn(),
}))

const user: PublicUser = {
  id: 'fixture', email: 'reader@example.invalid', role: 'user', status: 'active', createdAt: '2026-01-01T00:00:00Z',
}
const session = { data: { user, csrfToken: 'fixture-csrf' }, requestId: 'fixture-request' }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

describe('Auth Store', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    setActivePinia(createPinia())
  })

  it('initializes once and stores the public user and in-memory token', async () => {
    vi.mocked(api.getCurrentUser).mockResolvedValue(session)
    const auth = useAuthStore()
    await auth.initialize()
    await auth.initialize()
    expect(api.getCurrentUser).toHaveBeenCalledTimes(1)
    expect(auth).toMatchObject({ status: 'authenticated', user, csrfToken: 'fixture-csrf' })
  })

  it('shares the same initialization promise across concurrent callers', async () => {
    const pending = deferred<typeof session>()
    vi.mocked(api.getCurrentUser).mockReturnValue(pending.promise)
    const auth = useAuthStore()
    const first = auth.initialize()
    expect(auth.status).toBe('checking')
    expect(auth.initialize()).toBe(first)
    pending.resolve(session)
    await first
    expect(api.getCurrentUser).toHaveBeenCalledTimes(1)
  })

  it.each([
    [new HttpError('signed out', { code: 'UNAUTHENTICATED', status: 401 }), 'anonymous'],
    [new HttpError('unreachable', { code: 'NETWORK_ERROR' }), 'unavailable'],
    [new HttpError('temporarily down', { code: 'RATE_LIMITER_UNAVAILABLE', status: 503 }), 'unavailable'],
  ])('distinguishes a confirmed anonymous user from an unavailable authentication service', async (error, status) => {
    vi.mocked(api.getCurrentUser).mockRejectedValue(error)
    const auth = useAuthStore()
    await auth.initialize()
    expect(auth).toMatchObject({ status, user: null, csrfToken: null })
    await auth.initialize()
    expect(api.getCurrentUser).toHaveBeenCalledTimes(1)
  })

  it('checks the session again only after an explicit retry of unavailable initialization', async () => {
    vi.mocked(api.getCurrentUser).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(session)
    const auth = useAuthStore()
    await auth.initialize()
    expect(auth.status).toBe('unavailable')
    await auth.retrySession()
    expect(api.getCurrentUser).toHaveBeenCalledTimes(2)
    expect(auth.status).toBe('authenticated')
  })

  it('stores the session on login and clears it after logout', async () => {
    vi.mocked(api.login).mockResolvedValue(session)
    const auth = useAuthStore()
    await auth.login(user.email, 'fixture-password')
    expect(auth).toMatchObject({ status: 'authenticated', user, csrfToken: 'fixture-csrf' })
    await auth.logout()
    expect(api.logout).toHaveBeenCalledOnce()
    expect(auth).toMatchObject({ status: 'anonymous', user: null, csrfToken: null })
  })

  it('preserves the current session after a failed logout', async () => {
    vi.mocked(api.login).mockResolvedValue(session)
    vi.mocked(api.logout).mockRejectedValue(new Error('offline'))
    const auth = useAuthStore()
    await auth.login(user.email, 'fixture-password')
    await expect(auth.logout()).rejects.toThrow('offline')
    expect(auth).toMatchObject({ status: 'authenticated', user, csrfToken: 'fixture-csrf' })
  })

  it('leaves the visitor signed out when login fails or a registration succeeds', async () => {
    vi.mocked(api.getCurrentUser).mockRejectedValue(new HttpError('signed out', { code: 'UNAUTHENTICATED', status: 401 }))
    vi.mocked(api.register).mockResolvedValue({ data: user, requestId: 'registered' })
    vi.mocked(api.login).mockRejectedValue(new HttpError('bad credentials', { code: 'INVALID_CREDENTIALS', status: 401 }))
    const auth = useAuthStore()
    await auth.initialize()
    await expect(auth.register(user.email, 'fixture-password')).resolves.toEqual(user)
    expect(api.login).not.toHaveBeenCalled()
    await expect(auth.login(user.email, 'fixture-password')).rejects.toMatchObject({ code: 'INVALID_CREDENTIALS' })
    expect(auth).toMatchObject({ status: 'anonymous', user: null, csrfToken: null })
  })

  it('ignores an older initialization or expiry response after a newer successful login', async () => {
    const pending = deferred<typeof session>()
    vi.mocked(api.getCurrentUser).mockReturnValue(pending.promise)
    vi.mocked(api.login).mockResolvedValue(session)
    const auth = useAuthStore()
    const previous = auth.snapshot().revision
    const check = auth.initialize()
    await auth.login(user.email, 'fixture-password')
    pending.reject(new HttpError('obsolete', { code: 'UNAUTHENTICATED', status: 401 }))
    await check
    auth.expire(previous)
    expect(auth.status).toBe('authenticated')
    auth.expire(auth.snapshot().revision)
    expect(auth.status).toBe('anonymous')
  })
})
