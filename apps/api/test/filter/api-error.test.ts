import assert from 'node:assert/strict';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, describe, it } from 'mocha';
import { ApiError, type ApiErrorDetail } from '../../src/errors/api-error.js';
import { HealthService } from '../../src/service/health.service.js';
import { getApp } from '../setup.js';

const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

describe('ApiErrorFilter business errors', () => {
  afterEach(() => restoreMocks());

  it('emits only approved field details and correlates a redacted log with the requestId', async () => {
    const marker = 'private-registration-fixture';
    const logs: unknown[][] = [];
    const detail = { field: 'password', reason: 'too_short', value: marker } as const;
    const untrustedReason = { field: 'email', reason: marker } as unknown as ApiErrorDetail;
    const untrustedField = { field: marker, reason: 'invalid_format' } as unknown as ApiErrorDetail;
    mockClassProperty(HealthService, 'getHealth', () => {
      const error = new ApiError('VALIDATION_ERROR', [detail, untrustedReason, untrustedField]);
      error.message = marker;
      error.stack = `stack ${marker}`;
      throw error;
    });
    mockProperty(getApp().getLogger(), 'warn', (...args: unknown[]) => logs.push(args));

    const result = await createHttpRequest(getApp()).get('/api/v1/health').set('Accept', 'text/html');
    assert.equal(result.status, 400);
    assert.match(result.headers['content-type'], /^application\/json/);
    assert.match(result.body.requestId, uuidPattern);
    assert.deepEqual(result.body, {
      error: {
        code: 'VALIDATION_ERROR',
        message: '请检查请求参数',
        details: [{ field: 'password', reason: 'too_short' }],
      },
      requestId: result.body.requestId,
    });
    assert.ok(!result.text.includes(marker));
    assert.deepEqual(logs, [['API request failed %j', { requestId: result.body.requestId, method: 'GET', status: 400 }]]);
  });

  const errors = [
    ['INVALID_ORIGIN', 403, '请求来源无效'],
    ['PAYLOAD_TOO_LARGE', 413, '请求体过大'],
    ['UNSUPPORTED_MEDIA_TYPE', 415, '不支持的请求媒体类型'],
    ['EMAIL_ALREADY_REGISTERED', 409, '邮箱已被注册'],
    ['RATE_LIMITED', 429, '请稍后重试'],
    ['INTERNAL_SERVER_ERROR', 500, 'Internal Server Error'],
  ] as const;

  for (const [code, status, message] of errors) {
    it(`responds with ${status} ${code}`, async () => {
      mockClassProperty(HealthService, 'getHealth', () => {
        throw new ApiError(code, [{ field: 'password', reason: 'required' }]);
      });

      const result = await createHttpRequest(getApp()).get('/api/v1/health');
      assert.equal(result.status, status);
      assert.deepEqual(result.body, { error: { code, message }, requestId: result.body.requestId });
      assert.match(result.body.requestId, uuidPattern);
      assert.equal(result.headers['retry-after'], code === 'RATE_LIMITED' ? '1' : undefined);
    });
  }

  it('keeps an unrelated POST route unregistered', async () => {
    const result = await createHttpRequest(getApp()).post('/api/v1/auth/missing').send({});
    assert.equal(result.status, 404);
    assert.deepEqual(result.body, {
      error: { code: 'NOT_FOUND', message: 'Not Found' },
      requestId: result.body.requestId,
    });
    assert.match(result.body.requestId, uuidPattern);
  });
});
