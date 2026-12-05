import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'mocha';

const apiDir = fileURLToPath(new URL('../../', import.meta.url));
const startupProbe = String.raw`
import assert from 'node:assert/strict';
import { createRequire, registerHooks } from 'node:module';
import { Duplex } from 'node:stream';

const apiRequire = createRequire(import.meta.url);
const redisRequire = createRequire(apiRequire.resolve('ioredis'));
const debug = redisRequire('debug');
const redisLog = debug('ioredis:redis');
const appLog = debug('app:startup');
const inheritedDebug = process.env.DEBUG;
assert.ok(redisLog.enabled && appLog.enabled);

globalThis.verifyStartup = async () => {
  assert.equal(redisLog.enabled, false, 'API bootstrap must disable Redis command tracing');
  assert.ok(appLog.enabled, 'API bootstrap must preserve application tracing');
  if (inheritedDebug.includes('-app:quiet')) assert.equal(debug('app:quiet').enabled, false);

  const { createLoginRedisClient } = await import('./src/infrastructure/redis/login-redis.provider.ts');
  debug.enable(inheritedDebug);
  assert.ok(redisLog.enabled, 'exercise a debug module initialized before client creation');
  const client = createLoginRedisClient('rediss://synthetic-review-user:synthetic-review-password@redis.example.invalid:6379');
  assert.equal(redisLog.enabled, false);

  const requests = [];
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      const parts = chunk.toString().split('\r\n');
      requests.push(parts);
      const reply = parts[2] === 'eval' ? ':1\r\n' : '+OK\r\n';
      queueMicrotask(() => this.push(reply));
      callback();
    },
  });
  stream.setKeepAlive = () => {};
  stream.setNoDelay = () => {};
  client.connector.connect = async () => stream;
  try {
    await client.connect();
    await client.eval('return 1', 1, 'synthetic-private-key', 'synthetic-private-argument');
    assert.ok(requests.some(parts => parts[2] === 'auth' && parts.includes('synthetic-review-password')));
    assert.ok(requests.some(parts => parts[2] === 'eval' && parts.includes('synthetic-private-argument')));
    appLog('application debug is preserved');
  } finally {
    client.disconnect();
    stream.destroy();
  }
};

const entry = new URL('./bootstrap.js', import.meta.url).href;
// Run the production entry against source and a stopped-at-start framework, keeping tests independent of dist.
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === entry && specifier === './dist/infrastructure/redis/redis-debug.js') {
      return { url: new URL('./src/infrastructure/redis/redis-debug.ts', import.meta.url).href, shortCircuit: true };
    }
    if (context.parentURL === entry && specifier === '@midwayjs/bootstrap') {
      return { url: 'data:text/javascript,export const Bootstrap = { run: globalThis.verifyStartup }', shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
try {
  await import(entry);
} finally {
  hooks.deregister();
}
`;

describe('API Redis debug suppression (offline startup)', () => {
  for (const namespaces of ['ioredis:redis,app:startup', '*,-app:quiet']) {
    it(`suppresses command arguments under DEBUG=${namespaces} and preserves app debugging`, function () {
      this.timeout(15_000);
      const result = spawnSync(process.execPath, [
        '--no-warnings', '--loader', 'ts-node/esm', '--input-type=module', '--eval', startupProbe,
      ], {
        cwd: apiDir,
        env: { ...process.env, NODE_ENV: 'unittest', DEBUG: namespaces, DEBUG_COLORS: '0' },
        encoding: 'utf8',
        timeout: 12_000,
      });
      const output = result.stdout + result.stderr;
      for (const sensitive of ['synthetic-review-user', 'synthetic-review-password', 'synthetic-private-key', 'synthetic-private-argument']) {
        assert.ok(!output.includes(sensitive), 'Startup output exposed a synthetic credential or command argument');
      }
      assert.ifError(result.error);
      assert.equal(result.status, 0, output);
      assert.match(output, /app:startup application debug is preserved/);
    });
  }
});
