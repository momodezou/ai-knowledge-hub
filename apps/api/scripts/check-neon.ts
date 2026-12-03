import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import pg from 'pg';

// Prisma debug output can include driver errors. Keep this command's output limited to the checks below.
delete process.env.DEBUG;
const { createPrismaClient } = await import('../src/infrastructure/database/prisma.factory.js');

const probeTimeoutMillis = 5_000;
const safeErrorCodes = new Set([
  'EACCES', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT',
  '28P01', '3D000', 'P1000', 'P1001', 'P1002', 'P1003', 'P1011', 'P2010',
]);

interface Target {
  connectionString: string;
  endpoint: string;
  port: number;
  database: string;
}

interface DirectResult {
  ok: number;
  database: string;
  primary: boolean;
}

function fail(check: string): void {
  console.error(`${check}: FAILED`);
  process.exitCode = 1;
}

function reportError(check: string, error: unknown): void {
  const details = error as { code?: unknown; meta?: { code?: unknown } } | undefined;
  const code = [details?.meta?.code, details?.code].find(
    value => typeof value === 'string' && safeErrorCodes.has(value),
  );
  fail(code ? `${check} (${code})` : check);
}

function readTarget(
  name: 'DATABASE_URL' | 'DIRECT_URL' | 'SHADOW_DATABASE_URL',
  value: string | undefined,
): Target | undefined {
  const connectionString = value?.trim();
  if (!connectionString) {
    if (name === 'SHADOW_DATABASE_URL') {
      console.log(`${name}: not configured`);
    } else {
      fail(`${name} is not configured`);
    }
    return;
  }

  const url = URL.parse(connectionString);
  const host = url?.hostname.toLowerCase().replace(/\.$/, '') ?? '';
  const endpoint = host.split('.')[0];
  const pooled = endpoint.endsWith('-pooler');
  if (
    !url || !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !/^ep-[a-z0-9-]+\.[a-z0-9.-]+\.neon\.tech$/.test(host) ||
    url.searchParams.has('host') || url.searchParams.has('port') ||
    pooled !== (name === 'DATABASE_URL')
  ) {
    fail(`${name} must use a Neon ${name === 'DATABASE_URL' ? 'pooled' : 'direct'} PostgreSQL URL`);
    return;
  }

  try {
    const { database, port } = new pg.Client({ connectionString });
    if (database && url.pathname.length > 1) {
      console.log(`${name}: Neon ${pooled ? 'pooled' : 'direct'}`);
      return { connectionString, endpoint: endpoint.replace(/-pooler$/, ''), port, database };
    }
  } catch {
    fail(`${name} could not be parsed by pg`);
    return;
  }
  fail(`${name} must explicitly specify a database`);
}

async function checkPooled(target: Target): Promise<string | undefined> {
  let client: ReturnType<typeof createPrismaClient> | undefined;
  let check = 'Pooled Prisma Factory SELECT 1';
  try {
    client = createPrismaClient({ databaseUrl: target.connectionString, pool: { query_timeout: probeTimeoutMillis } });
    const [result] = await client.$queryRaw<Array<{ ok: number; database: string; version: string; role: string }>>`
      SELECT 1 AS ok, current_database() AS database, current_setting('server_version') AS version, current_user AS role
    `;
    if (result?.ok !== 1 || result.database !== target.database || !result.role || !result.version) {
      fail('Pooled SELECT 1 or connection metadata did not match the configured target');
      return;
    }

    console.log('Pooled Prisma Factory SELECT 1: OK');
    console.log(`PostgreSQL version: ${JSON.stringify(result.version)}`);
    console.log(`Pooled database: ${JSON.stringify(result.database)}`);
    console.log('Pooled current_user: queried successfully (redacted)');

    check = 'pgvector catalog query';
    const [vector] = await client.$queryRaw<Array<{ extname: string; extversion: string }>>`
      SELECT extname, extversion
      FROM pg_extension
      WHERE extname = 'vector'
    `;
    console.log(vector ? `pgvector: installed (${JSON.stringify(vector.extversion)})` : 'pgvector: not installed');
    return result.database;
  } catch (error) {
    reportError(check, error);
  } finally {
    if (client) {
      try {
        await client.$disconnect();
        console.log('Pooled Prisma connections: released');
      } catch {
        fail('Pooled Prisma connection cleanup');
      }
    }
  }
}

async function checkDirect(label: 'Direct' | 'Shadow', target: Target): Promise<DirectResult | undefined> {
  const pool = new pg.Pool({
    connectionString: target.connectionString,
    max: 1,
    connectionTimeoutMillis: probeTimeoutMillis,
    query_timeout: probeTimeoutMillis,
  });
  pool.on('error', error => reportError(`${label} idle connection`, error));
  try {
    const { rows: [result] } = await pool.query<DirectResult>(
      'SELECT 1 AS ok, current_database() AS database, NOT pg_is_in_recovery() AS primary',
    );
    if (result?.ok !== 1 || result.database !== target.database) {
      fail(`${label} SELECT 1 or database did not match the configured target`);
      return;
    }
    console.log(`${label} pg SELECT 1: OK`);
    console.log(`${label} database: ${JSON.stringify(result.database)}`);
    if (!result.primary) {
      fail(`${label} endpoint is a read replica`);
    }
    return result;
  } catch (error) {
    reportError(`${label} pg SELECT 1`, error);
  } finally {
    try {
      await pool.end();
      console.log(`${label} pg connections: released`);
    } catch {
      fail(`${label} pg connection cleanup`);
    }
  }
}

function sameEndpoint(first: Target, second: Target): boolean {
  return first.endpoint === second.endpoint && first.port === second.port;
}

async function main(): Promise<void> {
  const env = parseEnv(await readFile(new URL('../../../.env', import.meta.url), 'utf8'));
  const pooled = readTarget('DATABASE_URL', env.DATABASE_URL);
  const direct = readTarget('DIRECT_URL', env.DIRECT_URL);
  const shadow = readTarget('SHADOW_DATABASE_URL', env.SHADOW_DATABASE_URL);

  const pooledDatabase = pooled && await checkPooled(pooled);
  const directResult = direct && await checkDirect('Direct', direct);

  const sameDatabase = pooled && direct && directResult && sameEndpoint(pooled, direct) &&
    pooledDatabase === directResult.database;
  if (sameDatabase) {
    console.log('Pooled and direct targets: same Neon compute and database');
    console.log('Development branch designation: compare the endpoint and database with the Neon Console');
  } else if (pooledDatabase && directResult) {
    fail('Pooled and direct targets differ');
  }

  if (shadow) {
    if (!direct || !sameDatabase || !directResult?.primary) {
      fail('Shadow isolation could not be verified against the runtime and migration databases');
      return;
    }
    if (direct.endpoint === shadow.endpoint && direct.database === shadow.database) {
      fail('Shadow target overlaps a runtime or migration database');
      return;
    }
    if ((await checkDirect('Shadow', shadow))?.primary) {
      // A Neon branch has at most one read-write compute. Replicas cannot prove isolation.
      console.log('Shadow target: isolated database or separate Neon primary compute');
    }
  }
}

try {
  await main();
} catch (error) {
  reportError('Neon check could not read the workspace .env or initialize a probe', error);
}
