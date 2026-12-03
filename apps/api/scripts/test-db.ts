import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import type { Prisma } from '../src/generated/prisma/client.js';
import type { DatabaseClient } from '../src/infrastructure/database/prisma.types.js';

// Driver debug output can contain connection details.
delete process.env.DEBUG;
const { Prisma: prismaRuntime } = await import('../src/generated/prisma/client.js');
const { createPrismaClient } = await import('../src/infrastructure/database/prisma.factory.js');

const developmentEndpoint = 'ep-noisy-dream-bi6irmmq';
const developmentHost = `${developmentEndpoint}-pooler.c-5.ap-southeast-1.aws.neon.tech`;
const developmentDatabase = 'neondb';

class CheckError extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new CheckError(message);
  }
}

async function readDevelopmentUrl(): Promise<string> {
  const env = parseEnv(await readFile(new URL('../../../.env', import.meta.url), 'utf8'));
  const databaseUrl = env.DATABASE_URL?.trim();
  check(databaseUrl, 'DATABASE_URL is required in the root .env');
  check((process.env.DATABASE_URL?.trim() ?? databaseUrl) === databaseUrl,
    'Inherited DATABASE_URL differs from the root .env');

  const url = URL.parse(databaseUrl);
  const sslModes = url?.searchParams.getAll('sslmode') ?? [];
  check(
    url && ['postgresql:', 'postgres:'].includes(url.protocol) && url.hostname === developmentHost &&
    url.pathname === `/${developmentDatabase}` && (!url.port || url.port === '5432') &&
    url.username && url.password && !url.hash &&
    sslModes.length === 1 && ['require', 'verify-ca', 'verify-full'].includes(sslModes[0]) &&
    url.searchParams.getAll('schema').every(schema => schema === 'public') &&
    !['host', 'hostaddr', 'port', 'database', 'dbname', 'options', 'service'].some(key => url.searchParams.has(key)),
    `DATABASE_URL must use the verified Neon development pooled endpoint ${developmentEndpoint} and database ${developmentDatabase}`,
  );
  url.port = '5432';
  return url.href;
}

function reportFailure(check: string, error: unknown): void {
  if (error instanceof CheckError) {
    console.error(`${check}: ${error.message}`);
  } else if (error instanceof prismaRuntime.PrismaClientKnownRequestError && /^P\d{4}$/.test(error.code)) {
    console.error(`${check}: Prisma ${error.code}`);
  } else {
    console.error(`${check}: failed (error details withheld)`);
  }
  process.exitCode = 1;
}

async function verifyConstraint(
  tx: Prisma.TransactionClient,
  label: string,
  code: 'P2002' | 'P2003',
  write: () => Promise<unknown>,
): Promise<void> {
  // PostgreSQL aborts the current transaction on a constraint error.
  await tx.$executeRaw`SAVEPOINT fixture_constraint`;
  try {
    await write();
    throw new CheckError(`${label}: expected ${code}, but the write succeeded`);
  } catch (error) {
    if (!(error instanceof prismaRuntime.PrismaClientKnownRequestError)) {
      throw error;
    }
    check(error.code === code, `${label}: expected Prisma ${code}, received a different code`);
    console.log(`${label}: ${error.code} (OK)`);
  } finally {
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT fixture_constraint`;
    await tx.$executeRaw`RELEASE SAVEPOINT fixture_constraint`;
  }
}

async function verifyCrud(client: DatabaseClient): Promise<void> {
  const fixtureId = randomUUID();
  const digest = (label: string) => createHash('sha256').update(`db-integration:${label}:${fixtureId}`).digest('hex');
  const createdAt = new Date();
  const user = {
    id: fixtureId,
    email: `db-integration-${fixtureId}@example.invalid`,
    passwordHash: digest('password'),
    role: 'user',
    status: 'active',
    createdAt,
    updatedAt: createdAt,
  } as const;
  const session = {
    id: randomUUID(),
    userId: user.id,
    tokenHash: digest('session'),
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 60 * 60 * 1000),
  };
  const duplicateUserId = randomUUID();
  const duplicateSessionId = randomUUID();
  const orphanSessionId = randomUUID();
  const missingUserId = randomUUID();
  const userMatch = { id: user.id, email: user.email, passwordHash: user.passwordHash };
  const sessionMatch = { id: session.id, userId: user.id, tokenHash: session.tokenHash };
  console.log(`CRUD fixture run: ${fixtureId}`);

  try {
    await client.$transaction(async tx => {
      let checksPassed = false;
      try {
        await tx.user.create({ data: user });
        const byId = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
        const byEmail = await tx.user.findUniqueOrThrow({ where: { email: user.email } });
        check(byId.email === user.email, 'User lookup by ID returned the wrong email');
        check(byEmail.id === user.id, 'User lookup by email returned the wrong ID');
        check(byId.status === 'active', 'New user status must be active');
        await tx.user.update({ where: userMatch, data: { status: 'disabled', updatedAt: new Date() } });
        const updated = await tx.user.findUniqueOrThrow({ where: userMatch });
        check(updated.status === 'disabled', 'User status update did not persist');
        console.log('User: create, find by ID and email, update and read back status (OK)');

        await tx.session.create({ data: session });
        const bySessionId = await tx.session.findUniqueOrThrow({ where: { id: session.id }, include: { user: true } });
        const byTokenHash = await tx.session.findUniqueOrThrow({ where: { tokenHash: session.tokenHash } });
        check(bySessionId.tokenHash === session.tokenHash, 'Session lookup by ID returned the wrong token hash');
        check(byTokenHash.id === session.id, 'Session lookup by token hash returned the wrong ID');
        check(bySessionId.user.id === user.id, 'Session relation returned the wrong user');
        check(bySessionId.revokedAt === null, 'New session must have no revocation timestamp');
        const revokedAt = new Date();
        await tx.session.update({ where: sessionMatch, data: { revokedAt } });
        const revoked = await tx.session.findUniqueOrThrow({ where: sessionMatch });
        check(revoked.revokedAt?.getTime() === revokedAt.getTime(), 'Session revocation timestamp did not persist');
        console.log('Session: create, find by ID and token hash, load user, revoke and read back (OK)');

        await verifyConstraint(tx, 'Duplicate email', 'P2002', () =>
          tx.user.create({ data: { ...user, id: duplicateUserId } }),
        );
        await verifyConstraint(tx, 'Duplicate token hash', 'P2002', () =>
          tx.session.create({ data: { ...session, id: duplicateSessionId } }),
        );
        check(await tx.user.findUnique({ where: { id: missingUserId } }) === null, 'Foreign-key fixture user exists');
        await verifyConstraint(tx, 'Missing session user', 'P2003', () =>
          tx.session.create({ data: { ...session, id: orphanSessionId, userId: missingUserId, tokenHash: digest('orphan') } }),
        );
        checksPassed = true;
      } finally {
        try {
          const sessions = await tx.session.deleteMany({ where: sessionMatch });
          const users = await tx.user.deleteMany({ where: userMatch });
          if (checksPassed) {
            check(sessions.count === 1, 'Fixture session deletion did not affect exactly one row');
            check(users.count === 1, 'Fixture user deletion did not affect exactly one row');
            console.log('Fixture deletion: one session, then its user (OK)');
          }
        } catch (error) {
          if (checksPassed) {
            throw error;
          }
          reportFailure('Fixture deletion before transaction rollback', error);
        }
      }
    }, { timeout: 30_000 });
  } finally {
    try {
      const [users, sessions] = await client.$transaction([
        client.user.count({ where: { id: { in: [user.id, duplicateUserId] } } }),
        client.session.count({ where: { id: { in: [session.id, duplicateSessionId, orphanSessionId] } } }),
      ]);
      console.log(`Remaining fixtures for ${fixtureId}: ${users} user(s), ${sessions} session(s)`);
      if (users + sessions > 0) {
        process.exitCode = 1;
      }
    } catch (error) {
      reportFailure(`Could not verify remaining fixtures for ${fixtureId}`, error);
    }
  }
}

async function main(): Promise<void> {
  const databaseUrl = await readDevelopmentUrl();
  const client = createPrismaClient({ databaseUrl, pool: { max: 1, connectionTimeoutMillis: 15_000, query_timeout: 10_000 } });
  try {
    const [target] = await client.$queryRaw<Array<{ database: string; schema: string; primary: boolean; writable: boolean }>>`
      SELECT current_database() AS database, current_schema() AS schema,
             NOT pg_is_in_recovery() AS primary, current_setting('transaction_read_only') = 'off' AS writable
    `;
    check(target?.database === developmentDatabase && target.schema === 'public' && target.primary && target.writable,
      'The connected target is not the expected writable development database and schema');
    console.log(`Neon development pooled target verified: ${developmentEndpoint}, ${developmentDatabase}`);
    await verifyCrud(client);
  } finally {
    try {
      await client.$disconnect();
      console.log('Prisma connection released');
    } catch (error) {
      reportFailure('Prisma connection release', error);
    }
  }
}

try {
  await main();
} catch (error) {
  reportFailure('Neon CRUD integration', error);
}
