import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { describe, it } from 'mocha';
import { resolveAppEnv } from '../../src/config/env.js';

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
