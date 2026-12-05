import { AxiosError } from 'axios'
import { describe, expect, it, vi } from 'vitest'
import { http, HttpError, type ApiResponse } from './index'
import { connectHttpAuth } from './http'

describe('http', () => {
  it('uses the same-origin API and preserves its success envelope', async () => {
    const envelope = { data: { status: 'queued' }, requestId: 'test-request' }

    const response = await http.get<ApiResponse<{ status: string }>>('/test', {
      adapter: async (config) => {
        expect(config.baseURL).toBe('/api/v1')
        expect(config.withCredentials).toBe(true)
        expect(config.timeout).toBe(10_000)
        return { config, data: envelope, status: 200, statusText: 'OK', headers: {} }
      },
    })

    expect(response.data).toEqual(envelope)
  })

  it('preserves documented server error fields', async () => {
    const details = [{ field: 'name', reason: 'required' }]

    const result = http.post('/test', {}, {
      adapter: async (config) => {
        const data = {
          error: { code: 'VALIDATION_ERROR', message: '请检查请求参数', details },
          requestId: 'test-validation',
        }
        throw new AxiosError('Request failed', AxiosError.ERR_BAD_REQUEST, config, undefined, {
          config, data, status: 422, statusText: 'Unprocessable Content', headers: {},
        })
      },
    })

    await expect(result).rejects.toBeInstanceOf(HttpError)
    await expect(result).rejects.toMatchObject({
      message: '请检查请求参数',
      code: 'VALIDATION_ERROR',
      status: 422,
      requestId: 'test-validation',
      details,
    })
  })

  it.each([
    [AxiosError.ERR_NETWORK, 'NETWORK_ERROR'],
    [AxiosError.ECONNABORTED, 'TIMEOUT'],
    [AxiosError.ERR_CANCELED, 'REQUEST_CANCELLED'],
  ])('normalizes transport error %s as %s', async (errorCode, expectedCode) => {
    const result = http.get('/test', {
      adapter: async (config) => {
        throw new AxiosError('Transport error', errorCode, config)
      },
    })

    await expect(result).rejects.toMatchObject({ code: expectedCode })
  })

  it('adds the in-memory token to all protected writes and excludes public and read requests', async () => {
    const disconnect = connectHttpAuth({
      snapshot: () => ({ csrfToken: 'fixture-csrf', revision: 1 }),
      expire: vi.fn(),
    })
    try {
      for (const [method, url, token] of [
        ['POST', '/auth/logout', 'fixture-csrf'],
        ['PUT', '/protected', 'fixture-csrf'],
        ['PATCH', '/protected', 'fixture-csrf'],
        ['DELETE', '/protected', 'fixture-csrf'],
        ['GET', '/auth/me', undefined],
        ['POST', '/auth/login?source=test', undefined],
        ['POST', '/auth/register/', undefined],
      ] as const) {
        await http.request({
          method, url,
          adapter: async (config) => {
            expect(config.headers.get('X-CSRF-Token')).toBe(token)
            expect(config.headers.has('Origin')).toBe(false)
            return { config, data: {}, status: 200, statusText: 'OK', headers: {} }
          },
        })
      }
    } finally {
      disconnect()
    }
  })

  it('invalidates only on the documented session error and reports Retry-After', async () => {
    const expire = vi.fn()
    const disconnect = connectHttpAuth({ snapshot: () => ({ csrfToken: 'fixture-csrf', revision: 3 }), expire })
    try {
      for (const [url, status, code] of [
        ['/protected', 401, 'INVALID_CREDENTIALS'],
        ['/protected', 503, 'RATE_LIMITER_UNAVAILABLE'],
        ['/protected', 429, 'RATE_LIMITED'],
        ['/auth/me', 401, 'UNAUTHENTICATED'],
        ['/protected', 401, 'UNAUTHENTICATED'],
      ] as const) {
        const request = http.get(url, {
          adapter: async config => {
            throw new AxiosError('fixture failure', undefined, config, undefined, {
              config, data: { error: { code, message: 'fixture' }, requestId: 'fixture' }, status,
              statusText: '', headers: { 'Retry-After': '12' },
            })
          },
        })
        await expect(request).rejects.toMatchObject({ status, code, retryAfterSeconds: status === 429 ? 12 : undefined })
      }
      expect(expire).toHaveBeenCalledExactlyOnceWith(3)
    } finally {
      disconnect()
    }
  })
})
