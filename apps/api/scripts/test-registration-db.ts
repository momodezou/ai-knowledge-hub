import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Application, Framework } from '@midwayjs/koa';
import { close, createApp, createHttpRequest } from '@midwayjs/mock';
import type { PrismaProvider } from '../src/infrastructure/database/prisma.provider.js';
import type { RegistrationPasswordHasher } from '../src/service/registration-password-hasher.js';
import { CheckError, check, readDevelopmentUrl, validateDevelopmentUrl, verifyDevelopmentTarget } from './development-db.js';
import { RegistrationFixtures } from './registration-fixtures.js';

function reportFailure(stage: string, error: unknown): void {
  const knownError = error as {
    code?: string;
    meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } };
  } | undefined;
  const code = [knownError?.meta?.driverAdapterError?.cause?.originalCode, knownError?.meta?.code, knownError?.code]
    .find(value => value && /^(P\d{4}|[0-9A-Z]{5}|EACCES|ECONNREFUSED|ECONNRESET|ENETUNREACH|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)$/.test(value));
  const detail = error instanceof CheckError ? error.message : `failed (details withheld${code ? `, code ${code}` : ''})`;
  console.error(`${stage}: ${detail}`);
  process.exitCode = 1;
}

function register(app: Application, origin: string, email: string, password: string) {
  return createHttpRequest(app).post('/api/v1/auth/register').set('Origin', origin).send({ email, password });
}

async function raceRegistration(app: Application, origin: string, email: string, password: string, hasher: RegistrationPasswordHasher) {
  const hash = hasher.hash;
  const bothLookupsFinished = Promise.withResolvers<boolean>();
  const deadline = setTimeout(() => bothLookupsFinished.resolve(false), 15_000);
  let arrived = 0;
  hasher.hash = async candidate => {
    // Both requests must complete their real lookup before either hashes or creates a user.
    if (++arrived === 2) {
      bothLookupsFinished.resolve(true);
    }
    check(await bothLookupsFinished.promise, 'Both requests did not reach the concurrent create test');
    return hash.call(hasher, candidate);
  };
  try {
    const responses = await Promise.allSettled([
      register(app, origin, email, password),
      register(app, origin, email.toUpperCase(), password),
    ]);
    const [first, second] = responses;
    check(first.status === 'fulfilled' && second.status === 'fulfilled' && arrived === 2,
      'Could not complete both concurrent HTTP requests');
    const success = first.value.status === 201 ? first.value : second.value;
    const conflict = first.value.status === 201 ? second.value : first.value;
    check(success.status === 201 && success.body.data?.email === email &&
      conflict.status === 409 && conflict.body.error?.code === 'EMAIL_ALREADY_REGISTERED',
      'Concurrent registration did not return one 201 and one email conflict');
    console.log('Concurrent HTTP registration: 201 and 409');
    return success.body.data.id as unknown;
  } finally {
    clearTimeout(deadline);
    hasher.hash = hash;
  }
}

async function main(): Promise<void> {
  check(process.argv.length === 3 && process.argv[2] === '--development',
    'Pass --development to explicitly select the Neon development test target');
  check(process.env.NODE_ENV === 'unittest', 'Run the registration integration with NODE_ENV=unittest');
  delete process.env.DEBUG;
  delete process.env.NODE_DEBUG;
  const expectedUrl = await readDevelopmentUrl({ verifyDirect: true });
  const { appEnv } = await import('../src/config/env.js');
  check(appEnv.nodeEnv === 'test' && appEnv.databaseUrl && validateDevelopmentUrl(appEnv.databaseUrl) === expectedUrl,
    'The API runtime URL does not match the verified Neon development target');

  const [{ PrismaProvider: Provider }, { RegistrationPasswordHasher }, { verifyPassword }] = await Promise.all([
    import('../src/infrastructure/database/prisma.provider.js'), import('../src/service/registration-password-hasher.js'),
    import('../src/utils/password-hash.js'),
  ]);
  const app = await createApp<Framework>({ appDir: fileURLToPath(new URL('../', import.meta.url)) });
  let provider: PrismaProvider | undefined;
  try {
    const container = app.getApplicationContext();
    provider = await container.getAsync(Provider);
    const client = provider.client;
    await verifyDevelopmentTarget(client);
    const fixtureId = randomUUID();
    const email = `reg-${fixtureId}@example.invalid`;
    const raceEmail = `race-${fixtureId}@example.invalid`;
    const password = ` Synthetic registration check ${randomUUID()} 🙂 `;
    const fixtures = new RegistrationFixtures([email, raceEmail]);
    check(await client.user.count({ where: fixtures.emailFilter }) === 0, 'Registration fixture email already exists');
    const observingClient = client.$extends({ query: { user: { create({ args, query }) {
      return fixtures.recordCreate(args.data.email, () => query(args));
    } } } });
    // Instrument only this test application's Provider. The HTTP handler and create query stay unchanged.
    Object.defineProperty(provider, 'client', { value: observingClient, configurable: true });
    app.middleware.unshift((_ctx, next) => fixtures.runRequest(next));
    console.log(`Registration fixture run: ${fixtureId}`);

    try {
      const response = await register(app, appEnv.appOrigin, email.toUpperCase(), password);
      check(response.status === 201, `Normal registration returned HTTP ${response.status} instead of 201`);
      const account = response.body.data;
      check(account && Object.keys(account).sort().join(',') === 'createdAt,email,id,role,status' &&
        account.email === email && account.role === 'user' && account.status === 'active' &&
        typeof response.body.requestId === 'string' && fixtures.owns(account.id) &&
        response.headers['set-cookie'] === undefined && response.headers['cache-control'] === 'no-store',
        'Registration response failed the public field, no-cookie, or no-store checks');
      console.log('Normal HTTP registration: 201, public fields only, no Set-Cookie, Cache-Control no-store');
      const user = await client.user.findUnique({ where: { email } });
      check(user && user.id === account.id && user.email === email && user.role === 'user' && user.status === 'active' &&
        user.createdAt.getTime() === user.updatedAt.getTime() && user.createdAt.toISOString() === account.createdAt,
        'The stored user did not match the registration');
      check(await verifyPassword(password, user.passwordHash), 'The stored PHC hash did not verify the original password');
      check(!(await verifyPassword(`${password}incorrect`, user.passwordHash)), 'The stored PHC hash accepted an incorrect password');
      console.log('Persisted account verified: normalized email, user/active, valid PHC, original password accepted, incorrect password rejected');
      const hasher = await container.getAsync(RegistrationPasswordHasher);
      const winnerId = await raceRegistration(app, appEnv.appOrigin, raceEmail, password, hasher);
      const raceUsers = await client.user.findMany({
        where: { email: { equals: raceEmail, mode: 'insensitive' } }, select: { id: true, email: true },
      });
      check(fixtures.owns(winnerId) && raceUsers.length === 1 && raceUsers[0].email === raceEmail && raceUsers[0].id === winnerId,
        'Concurrent registration did not persist exactly one normalized user');
      const sessionCount = await client.session.count({ where: { userId: { in: [user.id, raceUsers[0].id] } } });
      check(sessionCount === 0,
        'Registration created a session');
      console.log('Concurrent registration persisted exactly one normalized user; sessions for both test users: 0');
    } catch (error) {
      reportFailure('Registration assertions', error);
    } finally {
      try {
        const result = await fixtures.clean(client, () => reportFailure('Fixture deletion', undefined));
        const { trackedUsers, deletedUsers, deletedSessions, remainingUsers, remainingSessions, suspectedUsers } = result;
        console.log(`Fixture cleanup: ${trackedUsers} tracked IDs, ${deletedUsers} users and ${deletedSessions} sessions deleted; ${remainingUsers} users and ${remainingSessions} sessions remain by tracked ID`);
        if (suspectedUsers > 0) {
          reportFailure('Unverified fixture rows', new CheckError(`${suspectedUsers} possible users for fixture run ${fixtureId}; manual review required, no deletion attempted for them`));
        } else {
          console.log('Read-only check for unverified fixture emails: 0 suspected users');
        }
        check(remainingUsers === 0 && remainingSessions === 0, 'Rows remain for tracked fixture IDs');
      } catch (error) {
        reportFailure('Fixture residual verification', error);
      } finally {
        Reflect.deleteProperty(provider, 'client');
      }
    }
  } finally {
    try {
      if (provider) {
        await provider.close();
        console.log('Prisma connections released');
      }
    } catch (error) {
      reportFailure('Prisma connection release', error);
    } finally {
      try {
        await close(app);
      } catch (error) {
        reportFailure('Test application shutdown', error);
      }
    }
  }
}

try {
  await main();
} catch (error) {
  reportFailure('Registration integration', error);
}
