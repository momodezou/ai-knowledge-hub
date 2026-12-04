import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { before, describe, it } from 'mocha';
import { isCommonPassword } from '../../src/utils/common-passwords.js';
import { hashPassword, verifyPassword } from '../../src/utils/password-hash.js';

const password = ' 力😀É a long phrase ';
const prefix = '$argon2id$v=19$m=19456,t=2,p=1$';

describe('Argon2id password hash', () => {
  let phc: string;
  before(async () => { phc = await hashPassword(password); });

  it('uses random salts, standard unpadded Base64, and fixed PHC parameters', async () => {
    const second = await hashPassword(password);
    assert.match(phc, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    const [salt, tag] = phc.slice(prefix.length).split('$');
    const [secondSalt, secondTag] = second.slice(prefix.length).split('$');
    assert.equal(Buffer.from(salt, 'base64').length, 16);
    assert.equal(Buffer.from(tag, 'base64').length, 32);
    assert.notEqual(salt, secondSalt);
    assert.notEqual(tag, secondTag);
  });

  it('verifies a password with emoji and rejects a different password', async () => {
    assert.equal(await verifyPassword(password, phc), true);
    assert.equal(await verifyPassword(password.replace('😀', '🚀'), phc), false);
  });

  it('verifies NFC-equivalent passwords and preserves spaces', async () => {
    assert.equal(await verifyPassword(password.normalize('NFD'), phc), true);
    assert.equal(await verifyPassword(password.trim(), phc), false);
  });

  it('verifies canonical Base64 salts and tags that use + and /', async () => {
    const fixedSalt = Buffer.from('fbffff0123456789abcdef0123456789', 'hex');
    const tag = await new Promise<Buffer>((resolve, reject) => {
      crypto.argon2('argon2id', {
        message: password, nonce: fixedSalt, memory: 19_456, passes: 2, parallelism: 1, tagLength: 32,
      }, (error, result) => error ? reject(error) : resolve(result));
    });
    const salt = fixedSalt.toString('base64').split('=')[0];
    assert.match(salt, /^\+\/\//);
    assert.equal(await verifyPassword(password, `${prefix}${salt}$${tag.toString('base64').split('=')[0]}`), true);
  });

  it('rejects malformed and noncanonical PHC strings', async () => {
    const [salt, tag] = phc.slice(prefix.length).split('$');
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const noncanonical = (base64: string) => `${base64.slice(0, -1)}${alphabet[alphabet.indexOf(base64.at(-1)!) + 1]}`;
    const invalidHashes = [
      '', phc.replace('argon2id', 'argon2i'), phc.replace('v=19', 'v=16'),
      phc.replace('m=19456', 'm=999999999'), phc.replace('t=2', 't=02'), phc.replace('p=1', 'p=2'),
      phc.replace('m=19456,t=2,p=1', 't=2,m=19456,p=1'), `${phc}\n`, `${phc}$trailing`,
      `${prefix}${salt}=$${tag}`, `${prefix}_${salt.slice(1)}$${tag}`, `${prefix}${salt.slice(1)}$${tag}`,
      `${prefix}${noncanonical(salt)}$${tag}`, `${prefix}${salt}$${tag.slice(1)}`, `${prefix}${salt}$${noncanonical(tag)}`,
    ];
    for (const invalidHash of invalidHashes) {
      assert.equal(await verifyPassword(password, invalidHash), false);
    }
  });

  it('compares 32-byte tags with timingSafeEqual', async () => {
    const compare = crypto.timingSafeEqual;
    const lengths: number[][] = [];
    crypto.timingSafeEqual = (expected, actual) => {
      lengths.push([expected.byteLength, actual.byteLength]);
      return compare(expected, actual);
    };
    syncBuiltinESMExports();
    try {
      assert.equal(await verifyPassword(password, phc), true);
      assert.equal(await verifyPassword('a different phrase', phc), false);
      assert.equal(await verifyPassword(password, 'invalid'), false);
      assert.deepEqual(lengths, [[32, 32], [32, 32]]);
    } finally {
      crypto.timingSafeEqual = compare;
      syncBuiltinESMExports();
    }
  });

  it('propagates a runtime failure for a valid PHC through a generic error', async () => {
    const original = crypto.argon2;
    const failure = new Error('private OpenSSL fixture');
    crypto.argon2 = (_algorithm, _parameters, callback) => { queueMicrotask(() => callback(failure, Buffer.alloc(0))); };
    syncBuiltinESMExports();
    try {
      assert.equal(await verifyPassword(password, 'invalid'), false);
      await assert.rejects(() => verifyPassword(password, phc), { message: 'Password derivation failed', cause: failure });
      await assert.rejects(() => hashPassword(password), { message: 'Password derivation failed', cause: failure });
    } finally {
      crypto.argon2 = original;
      syncBuiltinESMExports();
    }
  });
});

describe('local common password checks', () => {
  it('rejects listed complete values, ASCII case variants, and repeated Unicode characters', () => {
    assert.equal(isCommonPassword('123456789012345'), true);
    assert.equal(isCommonPassword('PASSWORDpassword'), true);
    assert.equal(isCommonPassword('😀'.repeat(15)), true);
    assert.equal(isCommonPassword(`é${'e\u0301'.repeat(14)}`), true);
  });

  it('preserves spaces and does not match password substrings', () => {
    assert.equal(isCommonPassword(' PASSWORDpassword'), false);
    assert.equal(isCommonPassword('fresh phrase passwordpassword'), false);
  });
});
