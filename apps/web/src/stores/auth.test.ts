import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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
const rotatedSession = { ...session, data: { user, csrfToken: 'rotated-fixture-csrf' } }
const unauthenticated = new HttpError('signed out', { code: 'UNAUTHENTICATED', status: 401 })

class ChannelFixture {
  static channels = new Set<ChannelFixture>()
  onmessage: ((event: MessageEvent<unknown>) => void) | null = null

  constructor(readonly name: string) {
    ChannelFixture.channels.add(this)
  }

  postMessage = vi.fn((data: unknown) => {
    for (const channel of ChannelFixture.channels) {
      if (channel !== this && channel.name === this.name) {
        channel.onmessage?.(new MessageEvent('message', { data }))
      }
    }
  })

  close() {
    ChannelFixture.channels.delete(this)
  }
}

const pinias = new Set<ReturnType<typeof createPinia>>()

function newPinia() {
  const pinia = createPinia()
  pinias.add(pinia)
  return pinia
}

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
    vi.stubGlobal('BroadcastChannel', undefined)
    setActivePinia(newPinia())
  })

  afterEach(() => {
    for (const pinia of pinias) disposePinia(pinia)
    pinias.clear()
    ChannelFixture.channels.clear()
    vi.unstubAllGlobals()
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

  it.each([undefined, class {
    constructor() { throw new Error('BroadcastChannel unavailable') }
  }])('stores and clears the session when the channel is unavailable (%j)', async (Channel) => {
    vi.stubGlobal('BroadcastChannel', Channel)
    vi.mocked(api.getCurrentUser).mockRejectedValue(unauthenticated)
    vi.mocked(api.login).mockResolvedValue(session)
    const auth = useAuthStore()
    await auth.initialize()
    expect(auth.status).toBe('anonymous')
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

  it('synchronizes login, rotation and logout across stores using only event names', async () => {
    vi.stubGlobal('BroadcastChannel', ChannelFixture)
    vi.mocked(api.getCurrentUser).mockRejectedValueOnce(unauthenticated)
    const sender = useAuthStore()
    const receiverPinia = newPinia()
    const receiver = useAuthStore(receiverPinia)
    const [senderChannel] = ChannelFixture.channels
    await receiver.initialize()
    expect(receiver.status).toBe('anonymous')
    expect(useAuthStore(receiverPinia)).toBe(receiver)
    expect(ChannelFixture.channels.size).toBe(2)

    vi.mocked(api.login).mockResolvedValue(session)
    vi.mocked(api.getCurrentUser).mockResolvedValue(session)
    await sender.login(user.email, 'fixture-password')
    await receiver.initialize()
    expect(receiver).toMatchObject({ status: 'authenticated', user, csrfToken: 'fixture-csrf' })

    vi.mocked(api.getCurrentUser).mockResolvedValue(rotatedSession)
    await sender.login(user.email, 'fixture-password')
    await receiver.initialize()
    expect(receiver.csrfToken).toBe(rotatedSession.data.csrfToken)
    expect(api.getCurrentUser).toHaveBeenCalledTimes(3)

    await sender.logout()
    expect(receiver).toMatchObject({ status: 'anonymous', user: null, csrfToken: null })
    expect(api.getCurrentUser).toHaveBeenCalledTimes(3)
    expect(senderChannel?.postMessage.mock.calls).toEqual([['SESSION_CHANGED'], ['SESSION_CHANGED'], ['SESSION_ENDED']])
    disposePinia(receiverPinia)
    pinias.delete(receiverPinia)
    expect(ChannelFixture.channels.size).toBe(1)
  })

  it('ignores unexpected messages and broadcasts only successful session mutations', async () => {
    vi.stubGlobal('BroadcastChannel', ChannelFixture)
    vi.mocked(api.login).mockRejectedValue(new Error('login failed'))
    vi.mocked(api.logout).mockRejectedValue(new Error('logout failed'))
    vi.mocked(api.register).mockResolvedValue({ data: user, requestId: 'registered' })
    const auth = useAuthStore()
    const [appChannel] = ChannelFixture.channels
    const peer = new ChannelFixture('ai-knowledge-hub:auth')
    peer.postMessage({ type: 'SESSION_CHANGED', csrfToken: 'untrusted-fixture' })
    await expect(auth.login(user.email, 'fixture-password')).rejects.toThrow('login failed')
    await expect(auth.logout()).rejects.toThrow('logout failed')
    await auth.register(user.email, 'fixture-password')
    expect(appChannel?.postMessage).not.toHaveBeenCalled()
    expect(api.getCurrentUser).not.toHaveBeenCalled()
    expect(auth.status).toBe('unknown')
  })

  it('allows a retry when the session refresh fails after a change notification', async () => {
    vi.stubGlobal('BroadcastChannel', ChannelFixture)
    vi.mocked(api.getCurrentUser).mockResolvedValueOnce(session)
      .mockRejectedValueOnce(new HttpError('offline', { code: 'NETWORK_ERROR' }))
      .mockResolvedValueOnce(rotatedSession)
    const auth = useAuthStore()
    const peer = new ChannelFixture('ai-knowledge-hub:auth')
    await auth.initialize()

    peer.postMessage('SESSION_CHANGED')
    await auth.initialize()
    expect(auth).toMatchObject({ status: 'unavailable', user: null, csrfToken: null })
    await auth.retrySession()
    expect(auth).toMatchObject({ status: 'authenticated', user, csrfToken: rotatedSession.data.csrfToken })
  })

  it('uses the latest check when change notifications and the startup request overlap', async () => {
    vi.stubGlobal('BroadcastChannel', ChannelFixture)
    const startup = deferred<typeof session>()
    const firstRefresh = deferred<typeof session>()
    const latestRefresh = deferred<typeof session>()
    vi.mocked(api.getCurrentUser).mockReturnValueOnce(startup.promise)
      .mockReturnValueOnce(firstRefresh.promise).mockReturnValueOnce(latestRefresh.promise)
    const auth = useAuthStore()
    const peer = new ChannelFixture('ai-knowledge-hub:auth')
    const initialCheck = auth.initialize()
    const initialRevision = auth.snapshot().revision
    peer.postMessage('SESSION_CHANGED')
    const previousCheck = auth.initialize()
    peer.postMessage('SESSION_CHANGED')
    const currentCheck = auth.initialize()

    startup.reject(unauthenticated)
    await initialCheck
    auth.expire(initialRevision)
    expect(auth.initialize()).toBe(currentCheck)
    expect(auth.status).toBe('checking')

    latestRefresh.resolve(rotatedSession)
    await currentCheck
    firstRefresh.resolve(session)
    await previousCheck
    expect(api.getCurrentUser).toHaveBeenCalledTimes(3)
    expect(auth).toMatchObject({ status: 'authenticated', user, csrfToken: rotatedSession.data.csrfToken })
  })

  it('ignores a pending refresh after repeated end notifications and allows a later login', async () => {
    vi.stubGlobal('BroadcastChannel', ChannelFixture)
    const refresh = deferred<typeof session>()
    vi.mocked(api.getCurrentUser).mockReturnValueOnce(refresh.promise).mockResolvedValueOnce(rotatedSession)
    const auth = useAuthStore()
    const peer = new ChannelFixture('ai-knowledge-hub:auth')
    peer.postMessage('SESSION_CHANGED')
    const staleCheck = auth.initialize()
    peer.postMessage('SESSION_ENDED')
    peer.postMessage('SESSION_ENDED')
    await auth.initialize()
    expect(auth).toMatchObject({ status: 'anonymous', user: null, csrfToken: null })

    peer.postMessage('SESSION_CHANGED')
    await auth.initialize()
    refresh.resolve(session)
    await staleCheck
    expect(api.getCurrentUser).toHaveBeenCalledTimes(2)
    expect(auth).toMatchObject({ status: 'authenticated', user, csrfToken: rotatedSession.data.csrfToken })
  })

  it('revalidates a late local login response after a newer session change', async () => {
    vi.stubGlobal('BroadcastChannel', ChannelFixture)
    const login = deferred<typeof session>()
    vi.mocked(api.login).mockReturnValueOnce(login.promise)
    vi.mocked(api.getCurrentUser).mockResolvedValue(rotatedSession)
    const auth = useAuthStore()
    const peer = new ChannelFixture('ai-knowledge-hub:auth')
    const pending = auth.login(user.email, 'fixture-password')
    peer.postMessage('SESSION_CHANGED')
    await auth.initialize()
    login.resolve(session)
    await pending
    await auth.initialize()
    expect(api.getCurrentUser).toHaveBeenCalledTimes(2)
    expect(auth.csrfToken).toBe(rotatedSession.data.csrfToken)
  })
})
