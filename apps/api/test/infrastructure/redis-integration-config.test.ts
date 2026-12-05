import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import { describe, it } from 'mocha';
import { validateRedisTestTarget } from '../../scripts/redis-integration-config.js';
import { closeRedisConnection } from '../../scripts/redis-integration-runner.js';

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

  it('uses the reviewed development target from the repository and still rejects production mode', () => {
    const dev = {
      NODE_ENV: 'local',
      REDIS_URL: 'rediss://synthetic-user:synthetic-password@splendid-parrot-150699.upstash.io:6379',
    };
    assert.equal(validateRedisTestTarget(['--development'], dev), dev.REDIS_URL);
    for (const NODE_ENV of ['production', ' Prod ']) {
      assert.throws(() => validateRedisTestTarget(['--development'], { ...dev, NODE_ENV }), /production mode/);
    }
    assert.throws(() => validateRedisTestTarget(['--development'], {
      REDIS_URL: environment.REDIS_URL, REDIS_TEST_ALLOWED_HOST: targets[0].hostname, REDIS_TEST_URL: environment.REDIS_URL,
    }), /REDIS_URL/);
  });

  for (const [label, url] of [
    ['production host', environment.REDIS_URL.replace('dev-redis', 'production')],
    ['wrong port', environment.REDIS_URL.replace('6379', '16379')],
    ['different host on the same port', environment.REDIS_URL.replace('dev-redis', 'other')],
    ['plaintext', environment.REDIS_URL.replace('rediss:', 'redis:')],
    ['missing explicit port', environment.REDIS_URL.replace(':6379', '')],
    ['alternate database', environment.REDIS_URL + '/1'],
    ['URL option', environment.REDIS_URL + '?tls=false'],
    ['missing password', environment.REDIS_URL.replace(':synthetic-password', '')],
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

describe('Development Redis connection release (offline)', () => {
  for (const withStream of [true, false]) {
    it(`confirms the driver ended ${withStream ? 'and the socket closed' : 'before opening a socket'}`, async () => {
      const stream = withStream ? new Socket() : undefined;
      const events = new EventEmitter();
      const client = Object.assign(events, {
        status: 'connecting' as 'connecting' | 'end',
        stream,
        disconnect() {
          this.status = 'end';
          events.emit('end');
        },
      });
      assert.equal(await closeRedisConnection(client), true);
      assert.equal(client.listenerCount('end'), 0);
      if (stream) assert.equal(stream.closed, true);
    });
  }
});
