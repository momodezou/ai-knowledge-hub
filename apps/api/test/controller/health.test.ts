import assert from 'node:assert/strict';
import { createHttpRequest, mockClassProperty, mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, describe, it } from 'mocha';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { LoginRedisProvider } from '../../src/infrastructure/redis/login-redis.provider.js';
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

  it('returns ready after probing PostgreSQL and Redis through their shared providers', async () => {
    let postgresPings = 0;
    let pings = 0;
    mockClassProperty(LoginRedisProvider, 'ping', async () => { pings += 1; });
    mockClassProperty(PrismaProvider, 'ping', async () => { postgresPings += 1; });

    const result = await createHttpRequest(getApp()).get('/api/v1/health/ready');

    assert.equal(result.status, 200);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(result.body.data, { status: 'ready' });
    assert.match(result.body.requestId, uuidPattern);
    assert.equal(postgresPings, 1);
    assert.equal(pings, 1);
  });

  it('reports database failures privately, keeps liveness available and probes again after recovery', async () => {
    let available = false;
    let queries = 0;
    const marker = 'private-database-driver-error';
    mockClassProperty(LoginRedisProvider, 'ping', async () => {});
    mockClassProperty(PrismaProvider, 'ping', async () => {
      queries += 1;
      if (!available) {
        throw new Error(marker);
      }
    });

    const http = createHttpRequest(getApp());
    const failed = await http.get('/api/v1/health/ready');
    assert.equal(failed.status, 503);
    assert.equal(failed.headers['cache-control'], 'no-store');
    assert.deepEqual(failed.body, { data: { status: 'not ready' }, requestId: failed.body.requestId });
    assert.match(failed.body.requestId, uuidPattern);
    assert.ok(!failed.text.includes(marker));

    const live = await http.get('/api/v1/health');
    assert.equal(live.status, 200);
    assert.equal(live.body.data.status, 'ok');
    assert.equal(queries, 1);

    available = true;
    const recovered = await http.get('/api/v1/health/ready');
    assert.equal(recovered.status, 200);
    assert.deepEqual(recovered.body.data, { status: 'ready' });
    assert.equal(queries, 2);
  });

  for (const postgresAvailable of [true, false]) {
    it(`returns 503 for Redis failure with PostgreSQL ${postgresAvailable ? 'ready' : 'unavailable'}`, async () => {
      const privateRedisDetails = 'private-redis-driver-error';
      mockClassProperty(PrismaProvider, 'ping', async () => {
        if (!postgresAvailable) throw new Error('private-postgres-driver-error');
      });
      mockClassProperty(LoginRedisProvider, 'ping', async () => { throw new Error(privateRedisDetails); });
      const http = createHttpRequest(getApp());
      const result = await http.get('/api/v1/health/ready');
      assert.equal(result.status, 503);
      assert.deepEqual(result.body.data, { status: 'not ready' });
      assert.equal(result.headers['cache-control'], 'no-store');
      assert.ok(!result.text.includes(privateRedisDetails) && !result.text.includes('private-postgres-driver-error'));
      assert.equal((await http.get('/api/v1/health')).status, 200);
    });
  }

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
