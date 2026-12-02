import { AxiosError } from 'axios'
import { describe, expect, it } from 'vitest'
import { http, HttpError, type ApiResponse } from './index'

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
})
