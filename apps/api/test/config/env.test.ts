import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, describe, it } from 'mocha';
import { appEnv, resolveAppEnv } from '../../src/config/env.js';
import { MainConfiguration } from '../../src/configuration.js';

const production = { NODE_ENV: 'production', APP_ORIGIN: 'https://example.invalid' };

describe('Koa signing key configuration', () => {
  it('rejects missing or blank APP_KEYS in production', () => {
    assert.throws(() => resolveAppEnv({}, production), /APP_KEYS is required in production/);
    assert.throws(() => resolveAppEnv({ APP_KEYS: '  ' }, production), /APP_KEYS is required in production/);
  });

  it('loads stable production keys from the workspace configuration in order', () => {
    const workspace = { APP_KEYS: 'current-fixture-key, previous-fixture-key' };
    const first = resolveAppEnv(workspace, production);
    const second = resolveAppEnv(workspace, production);

    assert.deepEqual(first.appKeys, ['current-fixture-key', 'previous-fixture-key']);
    assert.deepEqual(second.appKeys, first.appKeys);
  });

  it('honors production injection and redacts the keys during serialization', () => {
    const result = resolveAppEnv({ APP_KEYS: 'root-fixture-key' }, { ...production, APP_KEYS: 'injected-fixture-key' });

    assert.deepEqual(result.appKeys, ['injected-fixture-key']);
    assert.equal(JSON.stringify({ keys: result.appKeys }), '{"keys":"[redacted]"}');
    assert.equal(inspect(result.appKeys), '[redacted]');
  });

  it('rejects empty entries in a configured key list', () => {
    assert.throws(
      () => resolveAppEnv({ APP_KEYS: 'current-fixture-key, , previous-fixture-key' }, production),
      /APP_KEYS must be a comma-separated list of non-empty signing keys/,
    );
  });

  it('supplies a development key when unset and accepts a dedicated key in the workspace', () => {
    const local = { NODE_ENV: 'local' };
    assert.match(resolveAppEnv({}, local).appKeys[0] ?? '', /^[a-f\d]{64}$/);
    assert.deepEqual(resolveAppEnv({ APP_KEYS: 'local-fixture-key' }, local).appKeys, ['local-fixture-key']);
  });
});

describe('Session environment policy', () => {
  it('accepts a 32-byte production key and rejects obvious weak or missing keys', () => {
    const secrets = randomBytes(32);
    const config = (secret?: string) => resolveAppEnv({}, {
      ...production, APP_KEYS: 'fixture', SESSION_CSRF_SECRET: secret,
    });
    assert.deepEqual(config(secrets.toString('hex')).sessionCsrfKey?.export(), secrets);
    assert.deepEqual(config(secrets.toString('base64url')).sessionCsrfKey?.export(), secrets);
    assert.equal(config('0123456789abcdef'.repeat(4)).sessionCsrfKey, undefined);
    assert.equal(config().sessionCsrfKey, undefined);
  });

  it('validates session and rate settings and disallows plaintext Redis in production', () => {
    const make = (configuration: Record<string, string>) => resolveAppEnv({}, { ...production, APP_KEYS: 'fixture', ...configuration });
    assert.equal(make({}).sessionTtlSeconds, 604800);
    assert.equal(make({ SESSION_TTL_SECONDS: '60', LOGIN_ACCOUNT_MAX_FAILURES: '3' }).loginAccountLimit, 3);
    assert.throws(() => make({ SESSION_TTL_SECONDS: '0' }), /SESSION_TTL_SECONDS/);
    assert.throws(() => make({ LOGIN_IP_MAX_ATTEMPTS: 'invalid' }), /LOGIN_IP_MAX_ATTEMPTS/);
    assert.throws(() => make({ REDIS_URL: 'redis://localhost:6379' }), /REDIS_URL/);
  });
});

describe('Production Redis and login key configuration', () => {
  afterEach(() => restoreMocks());

  it('rejects API startup without production Redis configuration', async () => {
    mockProperty(appEnv, 'nodeEnv', 'production');
    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
    mockProperty(appEnv, 'loginRateLimitKey', createSecretKey(randomBytes(32)));
    mockProperty(appEnv, 'redisUrl', undefined);
    await assert.rejects(new MainConfiguration().onReady(), /REDIS_URL is required.*rediss/);
  });

  it('rejects API startup without an independent rate limit key', async () => {
    mockProperty(appEnv, 'nodeEnv', 'production');
    mockProperty(appEnv, 'sessionCsrfKey', createSecretKey(randomBytes(32)));
    mockProperty(appEnv, 'loginRateLimitKey', undefined);
    mockProperty(appEnv, 'redisUrl', 'rediss://redis.example.invalid');
    await assert.rejects(new MainConfiguration().onReady(), /LOGIN_RATE_LIMIT_SECRET/);
  });

  it('accepts a separate login key in both encodings and rejects weak, noncanonical and reused keys', () => {
    const csrf = randomBytes(32);
    const login = randomBytes(32);
    const make = (key: string) => resolveAppEnv({}, {
      ...production, APP_KEYS: 'fixture', SESSION_CSRF_SECRET: csrf.toString('hex'), LOGIN_RATE_LIMIT_SECRET: key,
    });
    assert.deepEqual(make(login.toString('hex')).loginRateLimitKey?.export(), login);
    assert.deepEqual(make(login.toString('base64url')).loginRateLimitKey?.export(), login);
    assert.equal(make(login.toString('base64')).loginRateLimitKey, undefined);
    assert.equal(make('A'.repeat(64)).loginRateLimitKey, undefined);
    assert.throws(() => make(csrf.toString('base64url')), /must be independent/);
    const fixture = resolveAppEnv({}, { NODE_ENV: 'unittest' });
    assert.ok(fixture.loginRateLimitKey && fixture.sessionCsrfKey);
    assert.equal(fixture.loginRateLimitKey.equals(fixture.sessionCsrfKey), false);
  });
});
