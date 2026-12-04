import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import type { DatabaseClient } from '../src/infrastructure/database/prisma.types.js';

const developmentEndpoint = 'ep-noisy-dream-bi6irmmq';
const developmentRegion = 'c-5.ap-southeast-1.aws.neon.tech';
const developmentDatabase = 'neondb';

export class CheckError extends Error {}

export function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new CheckError(message);
  }
}

export function validateDevelopmentUrl(databaseUrl: string): string {
  return validateTargetUrl(databaseUrl, `${developmentEndpoint}-pooler.${developmentRegion}`, 'DATABASE_URL');
}

export function validateDevelopmentDirectUrl(databaseUrl: string): string {
  return validateTargetUrl(databaseUrl, `${developmentEndpoint}.${developmentRegion}`, 'DIRECT_URL');
}

function validateTargetUrl(databaseUrl: string, host: string, variable: string): string {
  const url = URL.parse(databaseUrl);
  const sslModes = url?.searchParams.getAll('sslmode') ?? [];
  check(
    url && ['postgresql:', 'postgres:'].includes(url.protocol) && url.hostname === host &&
    url.pathname === `/${developmentDatabase}` && (!url.port || url.port === '5432') &&
    url.username && url.password && !url.hash &&
    sslModes.length === 1 && ['require', 'verify-ca', 'verify-full'].includes(sslModes[0]) &&
    url.searchParams.getAll('schema').every(schema => schema === 'public') &&
    [...url.searchParams.keys()].every(key => ['sslmode', 'schema', 'channel_binding'].includes(key)),
    `${variable} must use the verified Neon development endpoint ${developmentEndpoint} and database ${developmentDatabase}`,
  );
  url.port = '5432';
  return url.href;
}

export async function readDevelopmentUrl({ verifyDirect = false } = {}): Promise<string> {
  const env = parseEnv(await readFile(new URL('../../../.env', import.meta.url), 'utf8'));
  const databaseUrl = env.DATABASE_URL?.trim();
  check(databaseUrl, 'DATABASE_URL is required in the root .env');
  check((process.env.DATABASE_URL?.trim() ?? databaseUrl) === databaseUrl,
    'Inherited DATABASE_URL differs from the root .env');
  const directUrl = (process.env.DIRECT_URL ?? env.DIRECT_URL)?.trim();
  if (verifyDirect && directUrl) {
    validateDevelopmentDirectUrl(directUrl);
  }
  return validateDevelopmentUrl(databaseUrl);
}

export async function verifyDevelopmentTarget(client: DatabaseClient): Promise<void> {
  const [target] = await client.$queryRaw<Array<{ database: string; schema: string; primary: boolean; writable: boolean }>>`
    SELECT current_database() AS database, current_schema() AS schema,
           NOT pg_is_in_recovery() AS primary, current_setting('transaction_read_only') = 'off' AS writable
  `;
  check(target?.database === developmentDatabase && target.schema === 'public' && target.primary && target.writable,
    'The connected target is not the expected writable development database and schema');
  console.log(`Neon development pooled target verified: ${developmentEndpoint}, ${developmentDatabase}`);
}
