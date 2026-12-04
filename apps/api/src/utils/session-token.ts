import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appEnv } from '../config/env.js';
import { ApiError } from '../errors/api-error.js';

export function requireSessionCsrfKey() {
  if (!appEnv.sessionCsrfKey) {
    throw new ApiError('INTERNAL_SERVER_ERROR');
  }
  return appEnv.sessionCsrfKey;
}

export function createSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

function isCanonicalToken(token: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(token) && Buffer.from(token, 'base64url').toString('base64url') === token;
}

export function sessionTokenHash(token: string | undefined): string | undefined {
  if (token && isCanonicalToken(token)) {
    return createHash('sha256').update(token).digest('hex');
  }
}

function csrfDigest(sessionId: string): Buffer {
  return createHmac('sha256', requireSessionCsrfKey()).update(`csrf:v1\0${sessionId}`).digest();
}

export function createCsrfToken(sessionId: string): string {
  return csrfDigest(sessionId).toString('base64url');
}

export function checkCsrfToken(sessionId: string, token: string): void {
  if (!isCanonicalToken(token) || !timingSafeEqual(Buffer.from(token, 'base64url'), csrfDigest(sessionId))) {
    throw new ApiError('INVALID_CSRF_TOKEN');
  }
}
