import assert from 'node:assert/strict';
import { describe, it } from 'mocha';
import { validateRedisTestTarget } from '../../scripts/redis-integration-config.js';

const targets = [{ hostname: 'dev-redis.example.invalid', port: 6379, tls: true }] as const;
const environment = { REDIS_URL: 'rediss://synthetic-user:synthetic-password@dev-redis.example.invalid:6379' };

describe('Redis integration safety guards (offline)', () => {
  it('accepts only the reviewed TLS hostname and explicit port with --development', () => {
    assert.equal(validateRedisTestTarget(['--development'], environment, targets), environment.REDIS_URL);
    assert.throws(() => validateRedisTestTarget([], environment, targets), /--development/);
    assert.throws(() => validateRedisTestTarget(['--development'], { ...environment, NODE_ENV: 'production' }, targets),
      /production mode/);
    assert.throws(() => validateRedisTestTarget(['--development'], {}, targets), /REDIS_URL/);
  });

  it('fails closed when no target is approved and ignores environment-supplied approval', () => {
    assert.throws(() => validateRedisTestTarget(['--development'], {
      ...environment, REDIS_TEST_ALLOWED_HOST: targets[0].hostname, REDIS_TEST_URL: environment.REDIS_URL,
    }, []), /No reviewed development Redis endpoint/);
  });

  for (const [label, url] of [
    ['production host', 'rediss://production.example.invalid:6379'],
    ['wrong port', 'rediss://dev-redis.example.invalid:16379'],
    ['different host on the same port', 'rediss://other.example.invalid:6379'],
    ['plaintext', 'redis://dev-redis.example.invalid:6379'],
    ['missing explicit port', 'rediss://dev-redis.example.invalid'],
    ['alternate database', 'rediss://dev-redis.example.invalid:6379/1'],
    ['URL option', 'rediss://dev-redis.example.invalid:6379?tls=false'],
  ]) {
    it(`rejects the ${label}`, () => {
      assert.throws(() => validateRedisTestTarget(['--development'], { REDIS_URL: url }, targets), /REDIS_URL/);
    });
  }

  it('rejects command-line endpoint overrides', () => {
    assert.throws(() => validateRedisTestTarget(['--development', '--host', targets[0].hostname], environment, targets),
      /--development/);
  });

  it('keeps supplied Redis credentials out of validation errors', () => {
    assert.throws(() => validateRedisTestTarget(['--development'], {
      REDIS_URL: environment.REDIS_URL.replace('dev-redis', 'another-redis'),
    }, targets), (error: Error) => {
      assert.match(error.message, /REDIS_URL/);
      assert.doesNotMatch(error.stack ?? '', /synthetic-user|synthetic-password/);
      return true;
    });
  });
});
