import axios, { AxiosError } from 'axios'
import type { ApiErrorResponse } from '@/types/http'

interface HttpErrorOptions {
  code: string
  status?: number
  requestId?: string
  details?: unknown
}

export class HttpError extends Error {
  readonly code: string
  readonly status: number | undefined
  readonly requestId: string | undefined
  readonly details: unknown

  constructor(message: string, options: HttpErrorOptions) {
    super(message)
    this.name = 'HttpError'
    this.code = options.code
    this.status = options.status
    this.requestId = options.requestId
    this.details = options.details
  }
}

function normalizeError(error: unknown): HttpError {
  if (!axios.isAxiosError<ApiErrorResponse>(error)) {
    return new HttpError('请求无法完成', { code: 'UNEXPECTED_ERROR' })
  }

  if (error.response) {
    const { data, status } = error.response
    const problem = data?.error
    const message = typeof problem?.message === 'string' ? problem.message : '请求失败，请稍后重试'

    return new HttpError(message, {
      code: typeof problem?.code === 'string' ? problem.code : 'HTTP_ERROR',
      status,
      requestId: typeof data?.requestId === 'string' ? data.requestId : undefined,
      details: problem?.details,
    })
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

export const http = axios.create({
  baseURL: '/api/v1',
  allowAbsoluteUrls: false,
  withCredentials: true,
  withXSRFToken: false,
  timeout: 10_000,
  headers: { Accept: 'application/json' },
})

http.interceptors.response.use(
  (response) => response,
  (error: unknown) => Promise.reject(normalizeError(error)),
)
