import { defineStore } from 'pinia'
import { computed, ref, shallowRef } from 'vue'
import { HttpError } from '@/api/http'
import * as authApi from '@/api/modules/auth'
import type { PublicUser, SessionData } from '@/api/modules/auth'

type AuthStatus = 'unknown' | 'checking' | 'authenticated' | 'anonymous' | 'unavailable'

export const useAuthStore = defineStore('auth', () => {
  const status = ref<AuthStatus>('unknown')
  const user = shallowRef<PublicUser | null>(null)
  const csrfToken = ref<string | null>(null)
  let revision = 0
  let initializing: Promise<void> | undefined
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
    // A stale 401 from an earlier request must not clear a newer login.
    if (sentRevision === revision) clearAuth()
  }

  function initialize(): Promise<void> {
    if (initializing) return initializing
    if (status.value !== 'unknown') return Promise.resolve()

    const sentRevision = revision
    status.value = 'checking'
    initializing = authApi.getCurrentUser().then(({ data }) => {
      if (revision === sentRevision) setSession(data)
    }).catch((error: unknown) => {
      if (revision !== sentRevision) return
      if (error instanceof HttpError && error.status === 401 && error.code === 'UNAUTHENTICATED') {
        clearAuth()
      } else {
        status.value = 'unavailable'
      }
    }).finally(() => {
      initializing = undefined
    })
    return initializing
  }

  function retrySession(): Promise<void> {
    if (status.value === 'unavailable') status.value = 'unknown'
    return initialize()
  }

  async function login(email: string, password: string): Promise<void> {
    const { data } = await authApi.login(email, password)
    setSession(data)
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
    const sentRevision = revision
    await authApi.logout()
    if (revision === sentRevision) clearAuth()
  }

  // Expose the same pending promise to callers without Pinia wrapping each invocation.
  return {
    status, user, csrfToken, initialize: computed(() => initialize),
    retrySession, login, register, takeRegisteredEmail, logout, clearAuth, snapshot, expire,
  }
})
