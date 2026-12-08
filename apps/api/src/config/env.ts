import { createSecretKey, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspect, parseEnv } from 'node:util';
import { readChatCompletionConfig } from '../infrastructure/chat-completion/config.js';
import { readEmbeddingConfig } from '../infrastructure/embedding/config.js';

type AppEnvironment = 'development' | 'test' | 'production';

// Both src/config and dist/config are the same distance from the workspace root.
const workspaceEnvPath = new URL('../../../../.env', import.meta.url);

function readWorkspaceEnv(): NodeJS.Dict<string> {
  try {
    return parseEnv(readFileSync(workspaceEnvPath, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw new Error('Unable to read the workspace .env file. Check its permissions and format.');
  }
}

function readMode(value: string | undefined): AppEnvironment {
  switch (value) {
    case undefined:
    case 'development':
    case 'local':
      return 'development';
    case 'test':
    case 'unittest':
      return 'test';
    case 'production':
    case 'prod':
      return 'production';
    default:
      throw new Error('NODE_ENV must be development, test, or production.');
  }
}

function readPort(value: string | undefined): number {
  if (value === undefined) {
    return 7001;
  }
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer between 1 and 65535.');
  }
  return port;
}

function readOrigin(value: string | undefined, mode: AppEnvironment): string {
  if (!value && mode === 'production') {
    throw new Error('APP_ORIGIN is required in production. Set it to the public HTTPS origin.');
  }

  const url = URL.parse(value ?? 'http://localhost:5173');
  if (
    !url ||
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('APP_ORIGIN must be an HTTP or HTTPS origin without credentials, a path, a query, or a fragment.');
  }
  if (mode === 'production' && url.protocol !== 'https:') {
    throw new Error('APP_ORIGIN must use HTTPS in production.');
  }
  return url.origin;
}

function readAppKeys(value: string | undefined, mode: AppEnvironment): string[] {
  if (!value?.trim() && mode === 'production') {
    throw new Error('APP_KEYS is required in production. Configure the same stable signing keys on every instance.');
  }

  const keys = value?.trim() ? value.split(',').map(key => key.trim()) : [randomBytes(32).toString('hex')];
  if (keys.some(key => key.length === 0)) {
    throw new Error('APP_KEYS must be a comma-separated list of non-empty signing keys.');
  }

  // Midway serializes config for debug logs. Keep the array usable by Koa while redacting log output.
  return Object.defineProperties(keys, {
    toJSON: { value: () => '[redacted]' },
    [inspect.custom]: { value: () => '[redacted]' },
  });
}

function readAuthKey(value: string | undefined, mode: AppEnvironment) {
  if (mode === 'test') {
    return createSecretKey(randomBytes(32));
  }
  if (value) {
    const bytes = /^[\da-fA-F]{64}$/.test(value) ? Buffer.from(value, 'hex') : Buffer.from(value, 'base64url');
    if (bytes.length === 32 && (/^[\da-fA-F]{64}$/.test(value) || bytes.toString('base64url') === value) &&
      new Set(bytes).size >= 16 && !bytes.subarray(0, 16).equals(bytes.subarray(16))) {
      return createSecretKey(bytes);
    }
  }
  return undefined;
}

function readPositiveInteger(value: string | undefined, name: string, fallback: number, maximum: number): number {
  if (value === undefined) {
    return fallback;
  }
  const number = Number(value);
  if (!/^\d+$/.test(value) || number < 1 || number > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
  }
  return number;
}

function readRedisUrl(value: string | undefined, mode: AppEnvironment): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  const url = URL.parse(value.trim());
  const localRedis = mode !== 'production' && url?.protocol === 'redis:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!url?.hostname || (url.protocol !== 'rediss:' && !localRedis) || url.search || url.hash ||
    !['', '/', '/0'].includes(url.pathname)) {
    throw new Error('REDIS_URL must use rediss:// or a local development Redis connection, without URL options.');
  }
  return url.href;
}

export function resolveAppEnv(workspaceEnv: NodeJS.Dict<string>, processEnv: NodeJS.Dict<string>) {
  // Keep the official Midway CLI modes, which are selected via NODE_ENV in the scripts.
  const nodeEnv = readMode(processEnv.NODE_ENV ?? workspaceEnv.NODE_ENV);
  const values = nodeEnv === 'production' ? { ...workspaceEnv, ...processEnv } : workspaceEnv;
  const appKeys = readAppKeys(values.APP_KEYS, nodeEnv);
  const sessionCsrfKey = readAuthKey(values.SESSION_CSRF_SECRET, nodeEnv);
  const loginRateLimitKey = readAuthKey(values.LOGIN_RATE_LIMIT_SECRET, nodeEnv);
  const documentQueue = values.DOCUMENT_QUEUE_ENABLED?.trim();
  if (documentQueue && documentQueue !== 'true' && documentQueue !== 'false') {
    throw new Error('DOCUMENT_QUEUE_ENABLED must be true or false.');
  }
  if (sessionCsrfKey && loginRateLimitKey?.equals(sessionCsrfKey)) {
    throw new Error('LOGIN_RATE_LIMIT_SECRET must be independent of SESSION_CSRF_SECRET.');
  }

  return {
    nodeEnv,
    appKeys,
    port: readPort(values.PORT),
    appOrigin: readOrigin(values.APP_ORIGIN, nodeEnv),
    databaseUrl: values.DATABASE_URL?.trim() || undefined,
    redisUrl: readRedisUrl(values.REDIS_URL, nodeEnv),
    documentQueueEnabled: nodeEnv !== 'test' && documentQueue === 'true',
    embedding: nodeEnv === 'test' ? undefined : readEmbeddingConfig(values),
    chatCompletion: nodeEnv === 'test' ? undefined : readChatCompletionConfig(values),
    sessionCsrfKey,
    loginRateLimitKey,
    sessionTtlSeconds: readPositiveInteger(values.SESSION_TTL_SECONDS, 'SESSION_TTL_SECONDS', 604_800, 2_592_000),
    loginWindowSeconds: readPositiveInteger(values.LOGIN_RATE_WINDOW_SECONDS, 'LOGIN_RATE_WINDOW_SECONDS', 900, 86_400),
    loginAccountLimit: readPositiveInteger(values.LOGIN_ACCOUNT_MAX_FAILURES, 'LOGIN_ACCOUNT_MAX_FAILURES', 5, 1000),
    loginIpLimit: readPositiveInteger(values.LOGIN_IP_MAX_ATTEMPTS, 'LOGIN_IP_MAX_ATTEMPTS', 30, 10_000),
  } as const;
}

export const appEnv = resolveAppEnv(readWorkspaceEnv(), process.env);
