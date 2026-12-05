import { defineStore } from 'pinia'
import { computed, onScopeDispose, ref, shallowRef } from 'vue'
import { HttpError } from '@/api/http'
import * as authApi from '@/api/modules/auth'
import type { PublicUser, SessionData } from '@/api/modules/auth'

type AuthStatus = 'unknown' | 'checking' | 'authenticated' | 'anonymous' | 'unavailable'
const SESSION_CHANGED = 'SESSION_CHANGED'
const SESSION_ENDED = 'SESSION_ENDED'

function openSessionChannel(): BroadcastChannel | undefined {
  if (typeof window === 'undefined' || typeof window.BroadcastChannel !== 'function') return

  try {
    return new window.BroadcastChannel('ai-knowledge-hub:auth')
  } catch {
    // Authentication remains available when the browser denies channel creation.
    return undefined
  }
}

export const useAuthStore = defineStore('auth', () => {
  const status = ref<AuthStatus>('unknown')
  const user = shallowRef<PublicUser | null>(null)
  const csrfToken = ref<string | null>(null)
  let channel = openSessionChannel()
  let revision = 0
  let sessionCheck: Promise<void> | undefined
  // A read can refresh the session without reordering local writes and remote notifications.
  let changeSequence = 0
  let latestChange = 0
  let registeredEmail: string | undefined

  function setSession(session: SessionData) {
    revision += 1
    registeredEmail = undefined
    user.value = session.user
    csrfToken.value = session.csrfToken
    status.value = 'authenticated'
  }

  function clearAuth() {
    revision += 1
    user.value = null
    csrfToken.value = null
    status.value = 'anonymous'
  }

  function snapshot() {
    return { csrfToken: csrfToken.value, revision }
  }

  function expire(sentRevision: number) {
    // A session check owns the authentication decision while it is pending.
    if (sentRevision === revision && status.value !== 'checking') clearAuth()
  }

  function checkSession(): Promise<void> {
    const sentRevision = ++revision
    user.value = null
    csrfToken.value = null
    status.value = 'checking'
    const pending = authApi.getCurrentUser().then(({ data }) => {
      if (revision === sentRevision) setSession(data)
    }).catch((error: unknown) => {
      if (revision !== sentRevision) return
      if (error instanceof HttpError && error.status === 401 && error.code === 'UNAUTHENTICATED') {
        clearAuth()
      } else {
        status.value = 'unavailable'
      }
    }).finally(() => {
      if (sessionCheck === pending) sessionCheck = undefined
    })
    sessionCheck = pending
    return pending
  }

  function initialize(): Promise<void> {
    if (status.value === 'checking' && sessionCheck) return sessionCheck
    return status.value === 'unknown' ? checkSession() : Promise.resolve()
  }

  function retrySession(): Promise<void> {
    return status.value === 'unavailable' ? checkSession() : initialize()
  }

  function acceptChange(change: number): boolean {
    if (change <= latestChange) return false
    latestChange = change
    return true
  }

  async function login(email: string, password: string): Promise<void> {
    const change = ++changeSequence
    const { data } = await authApi.login(email, password)
    if (acceptChange(change)) setSession(data)
    else void checkSession()
    channel?.postMessage(SESSION_CHANGED)
  }

  async function register(email: string, password: string): Promise<PublicUser> {
    const { data } = await authApi.register(email, password)
    registeredEmail = data.email
    return data
  }

  function takeRegisteredEmail(): string | undefined {
    const email = registeredEmail
    registeredEmail = undefined
    return email
  }

  async function logout(): Promise<void> {
    const change = ++changeSequence
    await authApi.logout()
    if (acceptChange(change)) clearAuth()
    else void checkSession()
    channel?.postMessage(SESSION_ENDED)
  }

  if (channel) {
    channel.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (data === SESSION_CHANGED) {
        latestChange = ++changeSequence
        // Each notification may represent a rotation after the previous GET started.
        void checkSession()
      } else if (data === SESSION_ENDED) {
        latestChange = ++changeSequence
        clearAuth()
      }
    }
  }
  onScopeDispose(() => {
    channel?.close()
    channel = undefined
    revision += 1
  })

  // Expose the same pending promise to callers without Pinia wrapping each invocation.
  return {
    status, user, csrfToken, initialize: computed(() => initialize),
    retrySession, login, register, takeRegisteredEmail, logout, clearAuth, snapshot, expire,
  }
})
