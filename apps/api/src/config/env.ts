import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { inspect, parseEnv } from 'node:util';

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

export function resolveAppEnv(workspaceEnv: NodeJS.Dict<string>, processEnv: NodeJS.Dict<string>) {
  // Keep the official Midway CLI modes, which are selected via NODE_ENV in the scripts.
  const nodeEnv = readMode(processEnv.NODE_ENV ?? workspaceEnv.NODE_ENV);
  const values = nodeEnv === 'production' ? { ...workspaceEnv, ...processEnv } : workspaceEnv;
  const appKeys = readAppKeys(values.APP_KEYS, nodeEnv);

  return {
    nodeEnv,
    appKeys,
    port: readPort(values.PORT),
    appOrigin: readOrigin(values.APP_ORIGIN, nodeEnv),
    databaseUrl: values.DATABASE_URL?.trim() || undefined,
  } as const;
}

export const appEnv = resolveAppEnv(readWorkspaceEnv(), process.env);
