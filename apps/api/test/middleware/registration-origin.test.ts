import assert from 'node:assert/strict';
import { mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, beforeEach, describe, it } from 'mocha';
import { appEnv } from '../../src/config/env.js';
import { ApiError } from '../../src/errors/api-error.js';
import { validateRegistrationOrigin } from '../../src/middleware/registration-origin.js';

describe('validateRegistrationOrigin', () => {
  const appOrigin = 'https://hub.example:8443';

  beforeEach(() => {
    mockProperty(appEnv, 'appOrigin', appOrigin);
  });
  afterEach(() => restoreMocks());

  it('accepts the exact configured origin', () => {
    assert.doesNotThrow(() => validateRegistrationOrigin(appOrigin));
  });

  const invalidOrigins: [string, string | undefined][] = [
    ['a different protocol', 'http://hub.example:8443'],
    ['a different domain', 'https://hub.example.invalid:8443'],
    ['a different port', 'https://hub.example'],
    ['a missing Origin header', undefined],
    ['an empty Origin header', ''],
    ['an invalid URL', 'not an origin'],
    ['an opaque origin', 'null'],
    ['a URL with a path', `${appOrigin}/register`],
    ['a URL with credentials', 'https://reader@hub.example:8443'],
    ['a URL with a query or fragment', `${appOrigin}?#`],
    ['a combined Origin header', `${appOrigin}, ${appOrigin}`],
  ];
  for (const [label, origin] of invalidOrigins) {
    it(`rejects ${label}`, () => {
      assert.throws(() => validateRegistrationOrigin(origin), (error: unknown) => {
        assert.ok(error instanceof ApiError);
        assert.equal(error.status, 403);
        assert.equal(error.code, 'INVALID_ORIGIN');
        return true;
      });
    });
  }
});
