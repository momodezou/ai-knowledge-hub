import assert from 'node:assert/strict';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, describe, it } from 'mocha';
import { HealthService } from '../../src/service/health.service.js';
import { getApp } from '../setup.js';

const uuidPattern = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

describe('HealthController', () => {
  afterEach(() => restoreMocks());

  it('serves the health check under the API prefix', async () => {
    const before = Date.now();
    const result = await createHttpRequest(getApp()).get('/api/v1/health');

    assert.equal(result.status, 200);
    assert.match(result.headers['content-type'], /^application\/json/);
    const { timestamp } = result.body.data;
    assert.deepEqual(result.body, {
      data: { name: 'AI Knowledge Hub', status: 'ok', timestamp },
      requestId: result.body.requestId,
    });
    assert.match(result.body.requestId, uuidPattern);
    const reportedTime = Date.parse(timestamp);
    assert.ok(reportedTime >= before && reportedTime <= Date.now());
    assert.equal(new Date(reportedTime).toISOString(), timestamp);
  });

  it('uses the injected service to produce its data', async () => {
    const data = { name: 'test-app', status: 'ok', timestamp: '2026-01-01T00:00:00.000Z' };
    let calls = 0;
    mockClassProperty(HealthService, 'getHealth', () => {
      calls += 1;
      return data;
    });

    const result = await createHttpRequest(getApp()).get('/api/v1/health');

    assert.equal(result.status, 200);
    assert.equal(calls, 1);
    assert.deepEqual(result.body.data, data);
  });

  it('logs an uncaught service exception without exposing its details in the response', async () => {
    const marker = 'private-test-error';
    const logs: unknown[][] = [];
    mockClassProperty(HealthService, 'getHealth', () => {
      throw new Error(marker);
    });
    mockProperty(getApp().getLogger(), 'error', (...args: unknown[]) => {
      logs.push(args);
    });

    const result = await createHttpRequest(getApp()).get('/api/v1/health').set('Accept', 'text/html');

    assert.equal(result.status, 500);
    assert.match(result.headers['content-type'], /^application\/json/);
    assert.deepEqual(result.body, {
      error: { code: 'INTERNAL_SERVER_ERROR', message: 'Internal Server Error' },
      requestId: result.body.requestId,
    });
    assert.match(result.body.requestId, uuidPattern);
    assert.ok(!result.text.includes(marker));
    assert.deepEqual(logs, [[
      'API request failed %j',
      { requestId: result.body.requestId, method: 'GET', status: 500 },
    ]]);
  });

  it('preserves the HTTP status of a Midway not-found error', async () => {
    const result = await createHttpRequest(getApp()).get('/api/v1/missing');

    assert.equal(result.status, 404);
    assert.deepEqual(result.body, {
      error: { code: 'NOT_FOUND', message: 'Not Found' },
      requestId: result.body.requestId,
    });
    assert.match(result.body.requestId, uuidPattern);
  });
});
