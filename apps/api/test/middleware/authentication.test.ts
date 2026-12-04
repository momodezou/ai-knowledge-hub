import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import type { Context } from '@midwayjs/koa';
import { describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { AuthenticationMiddleware } from '../../src/middleware/authentication.middleware.js';
import { SessionService } from '../../src/service/session.service.js';
import { checkCsrfToken, createCsrfToken } from '../../src/utils/session-token.js';

const session = { id: 'current-session', user: { id: 'user-id', email: 'fixture@sample.invalid', role: 'user' as const, status: 'active' as const, createdAt: new Date() } };

function request(method: string, headers: Record<string, string> = {}) {
  return { method, get: (name: string) => headers[name] ?? '', cookies: { get: () => 'fixture' }, state: {} } as unknown as Context;
}

describe('Reusable authentication middleware', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    it(`requires same Origin and session CSRF for ${method}`, async () => {
      const middleware = new AuthenticationMiddleware();
      middleware.sessionService = new SessionService();
      middleware.sessionService.authenticate = async () => session;
      const handler = middleware.resolve();
      const token = createCsrfToken(session.id);
      const next = async () => 'called';
      const allowed = request(method, { Origin: appEnv.appOrigin, 'X-CSRF-Token': token });
      assert.equal(await handler(allowed, next), 'called');
      assert.deepEqual(allowed.state.authSession, session);
      await assert.rejects(handler(request(method, { Origin: appEnv.appOrigin }), next), { code: 'INVALID_CSRF_TOKEN' });
      await assert.rejects(handler(request(method, { Origin: appEnv.appOrigin, 'X-CSRF-Token': createCsrfToken('other') }), next), { code: 'INVALID_CSRF_TOKEN' });
      await assert.rejects(handler(request(method, { Origin: 'https://wrong.invalid', 'X-CSRF-Token': token }), next), { code: 'INVALID_ORIGIN' });
      await assert.rejects(handler(request(method, { 'X-CSRF-Token': token }), next), { code: 'INVALID_ORIGIN' });
    });
  }

  it('makes safe reads available without CSRF and rejects anonymous reads', async () => {
    const middleware = new AuthenticationMiddleware();
    middleware.sessionService = new SessionService();
    middleware.sessionService.authenticate = async () => undefined;
    const handler = middleware.resolve();
    await assert.rejects(handler(request('GET'), async () => assert.fail('anonymous request reached handler')), { code: 'UNAUTHENTICATED' });
    middleware.sessionService.authenticate = async () => session;
    assert.equal(await handler(request('GET'), async () => 'allowed'), 'allowed');
  });

  it('compares fixed-length CSRF digests with timingSafeEqual', () => {
    const original = crypto.timingSafeEqual;
    const sizes: number[][] = [];
    crypto.timingSafeEqual = (left, right) => {
      sizes.push([left.byteLength, right.byteLength]);
      return original(left, right);
    };
    syncBuiltinESMExports();
    try {
      checkCsrfToken(session.id, createCsrfToken(session.id));
      assert.throws(() => checkCsrfToken(session.id, createCsrfToken('other')), { code: 'INVALID_CSRF_TOKEN' });
      assert.throws(() => checkCsrfToken(session.id, 'malformed'), { code: 'INVALID_CSRF_TOKEN' });
      assert.deepEqual(sizes, [[32, 32], [32, 32]]);
    } finally {
      crypto.timingSafeEqual = original;
      syncBuiltinESMExports();
    }
  });
});
