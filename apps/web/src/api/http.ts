import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios'
import type { ApiErrorResponse } from '@/types/http'

interface HttpErrorOptions {
  code: string
  status?: number
  requestId?: string
  details?: unknown
  retryAfterSeconds?: number
}

export class HttpError extends Error {
  readonly code: string
  readonly status: number | undefined
  readonly requestId: string | undefined
  readonly details: unknown
  readonly retryAfterSeconds: number | undefined

  constructor(message: string, options: HttpErrorOptions) {
    super(message)
    this.name = 'HttpError'
    this.code = options.code
    this.status = options.status
    this.requestId = options.requestId
    this.details = options.details
    this.retryAfterSeconds = options.retryAfterSeconds
  }
}

function retryAfterSeconds(header: unknown): number | undefined {
  if (typeof header !== 'string' && typeof header !== 'number') return undefined

  const value = String(header).trim()
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : Math.ceil((Date.parse(value) - Date.now()) / 1000)
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined
}

function responseError(data: ApiErrorResponse | undefined, status: number, retryAfter: unknown): HttpError {
  const problem = data?.error
  return new HttpError(typeof problem?.message === 'string' ? problem.message : '请求失败，请稍后重试', {
    code: typeof problem?.code === 'string' ? problem.code : 'HTTP_ERROR',
    status,
    requestId: typeof data?.requestId === 'string' ? data.requestId : undefined,
    details: problem?.details,
    retryAfterSeconds: status === 429 ? retryAfterSeconds(retryAfter) : undefined,
  })
}

function normalizeError(error: unknown): HttpError {
  if (!axios.isAxiosError<ApiErrorResponse>(error)) {
    return new HttpError('请求无法完成', { code: 'UNEXPECTED_ERROR' })
  }

  if (error.response) {
    const { data, status } = error.response
    const retryAfter = status === 429
      ? Object.entries(error.response.headers).find(([name]) => name.toLowerCase() === 'retry-after')?.[1]
      : undefined
    return responseError(data, status, retryAfter)
  }

  switch (error.code) {
    case AxiosError.ERR_CANCELED:
      return new HttpError('请求已取消', { code: 'REQUEST_CANCELLED' })
    case AxiosError.ECONNABORTED:
    case AxiosError.ETIMEDOUT:
      return new HttpError('请求超时，请稍后重试', { code: 'TIMEOUT' })
    default:
      return new HttpError('无法连接到服务器', { code: 'NETWORK_ERROR' })
  }
}

const apiBase = '/api/v1'
export const http = axios.create({
  baseURL: apiBase,
  allowAbsoluteUrls: false,
  withCredentials: true,
  withXSRFToken: false,
  timeout: 10_000,
  headers: { Accept: 'application/json' },
})

interface AuthSnapshot {
  csrfToken: string | null
  revision: number
}

interface HttpAuth {
  snapshot: () => AuthSnapshot
  expire: (revision: number) => void
}

let auth: HttpAuth | undefined
const requestAuth = new WeakMap<InternalAxiosRequestConfig, { owner: HttpAuth; revision: number }>()
const writeMethods = new Set(['post', 'put', 'patch', 'delete'])
const publicWrites = new Set(['/api/v1/auth/login', '/api/v1/auth/register'])

export function connectHttpAuth(next: HttpAuth): () => void {
  auth = next
  return () => {
    if (auth === next) auth = undefined
  }
}

export async function postEventStream(path: string, input: unknown, signal: AbortSignal): Promise<Response> {
  const owner = auth
  const session = owner?.snapshot()
  const headers = new Headers({ Accept: 'text/event-stream', 'Content-Type': 'application/json' })
  if (session?.csrfToken) headers.set('X-CSRF-Token', session.csrfToken)
  const response = await fetch(`${apiBase}${path}`, {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error',
    headers, body: JSON.stringify(input), signal,
  })
  if (response.ok) return response

  const data = await response.json().catch(() => undefined) as ApiErrorResponse | undefined
  signal.throwIfAborted()
  const problem = responseError(data, response.status, response.headers.get('Retry-After'))
  if (problem.status === 401 && problem.code === 'UNAUTHENTICATED' && owner && owner === auth && session) {
    owner.expire(session.revision)
  }
  throw problem
}

http.interceptors.request.use((config) => {
  const path = config.url
  if (!auth || config.baseURL !== apiBase || !path || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(path)) {
    return config
  }

  const pathname = new URL(`${apiBase}/${path.replace(/^\//, '')}`, 'http://localhost')
    .pathname.replace(/\/$/, '')
  if (!pathname.startsWith(`${apiBase}/`)) return config

  const { csrfToken, revision } = auth.snapshot()
  // The store associates /auth/me responses with the revision that started the check.
  if (pathname !== `${apiBase}/auth/me`) requestAuth.set(config, { owner: auth, revision })
  if (publicWrites.has(pathname)) {
    config.headers.delete('X-CSRF-Token')
  } else if (csrfToken && writeMethods.has(config.method ?? '')) {
    config.headers.set('X-CSRF-Token', csrfToken)
  }
  return config
})

http.interceptors.response.use(
  (response) => response,
  (error: unknown) => {
    const problem = normalizeError(error)
    if (problem.status === 401 && problem.code === 'UNAUTHENTICATED' && axios.isAxiosError(error) && error.config) {
      const sent = requestAuth.get(error.config)
      if (sent && sent.owner === auth) sent.owner.expire(sent.revision)
    }
    return Promise.reject(problem)
  },
)
