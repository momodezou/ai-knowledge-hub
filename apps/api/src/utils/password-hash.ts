import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';

const memory = 19_456;
const passes = 2;
const parallelism = 1;
const saltLength = 16;
const tagLength = 32;
const phcPrefix = `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$`;
const phcPayload = /^([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/;

function derive(password: string, nonce: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    argon2('argon2id', {
      message: password.normalize('NFC'), nonce, parallelism, tagLength, memory, passes,
    }, (error, tag) => {
      if (error) {
        reject(error);
      } else {
        resolve(tag);
      }
    });
  }).catch((cause: unknown) => {
    throw new Error('Password derivation failed', { cause });
  });
}

function encodeBase64(bytes: Buffer): string {
  return bytes.toString('base64').replace(/=+$/, '');
}

export async function hashPassword(password: string): Promise<string> {
  if (!password.isWellFormed()) {
    throw new TypeError('Password must be valid Unicode');
  }
  const salt = randomBytes(saltLength);
  const tag = await derive(password, salt);
  return `${phcPrefix}${encodeBase64(salt)}$${encodeBase64(tag)}`;
}

export async function verifyPassword(password: string, passwordHash: string): Promise<boolean> {
  if (passwordHash.length !== phcPrefix.length + 22 + 1 + 43 || !passwordHash.startsWith(phcPrefix)) {
    return false;
  }
  const parts = phcPayload.exec(passwordHash.slice(phcPrefix.length));
  if (!parts || !password.isWellFormed()) {
    return false;
  }

  const [, encodedSalt, encodedTag] = parts;
  const salt = Buffer.from(encodedSalt, 'base64');
  const expectedTag = Buffer.from(encodedTag, 'base64');
  if (encodeBase64(salt) !== encodedSalt || encodeBase64(expectedTag) !== encodedTag) {
    return false;
  }
  const tag = await derive(password, salt);
  return timingSafeEqual(tag, expectedTag);
}
