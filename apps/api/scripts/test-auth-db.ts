import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { Application, Framework } from '@midwayjs/koa';
import { close, createApp, createHttpRequest } from '@midwayjs/mock';
import type { PrismaProvider } from '../src/infrastructure/database/prisma.provider.js';
import { CheckError, check, readDevelopmentUrl, validateDevelopmentUrl, verifyDevelopmentTarget } from './development-db.js';
import { RegistrationFixtures } from './registration-fixtures.js';

const base = '/api/v1/auth';

function reportFailure(stage: string, error: unknown): void {
  console.error(`${stage}: ${error instanceof CheckError ? error.message : 'failed (details withheld)'}`);
  process.exitCode = 1;
}

async function verifyAuth(app: Application, provider: PrismaProvider, origin: string, openRedisFixture: () => Promise<void>) {
  const client = provider.client;
  const runId = randomUUID();
  const email = `auth-${runId}@example.invalid`;
  const password = ` Synthetic authentication fixture ${randomUUID()} `;
  const fixtures = new RegistrationFixtures([email]);
  check(await client.user.count({ where: fixtures.emailFilter }) === 0, 'Authentication fixture email already exists');

  const observingClient = client.$extends({ query: { user: { create({ args, query }) {
    return fixtures.recordCreate(args.data.email, () => query(args));
  } } } });
  Object.defineProperty(provider, 'client', { value: observingClient, configurable: true });
  app.middleware.unshift((_ctx, next) => fixtures.runRequest(next));
  console.log(`PostgreSQL + HTTP authentication fixture (Redis double): ${runId}`);

  try {
    await openRedisFixture();
    const credentials = { email: email.toUpperCase(), password };
    const send = (route: string) => createHttpRequest(app).post(`${base}/${route}`).set('Origin', origin);
    const registered = await send('register').send(credentials);
    const userId = registered.body.data?.id;
    check(registered.status === 201 && fixtures.owns(userId) && registered.headers['set-cookie'] === undefined,
      'Registration did not return an owned account without a session cookie');
    check(await client.session.count({ where: { userId } }) === 0, 'Registration created a session');

    const signIn = async () => {
      const result = await send('login').send(credentials);
      check(result.status === 200 && result.body.data?.user?.id === userId && result.body.data.user.email === email &&
        typeof result.body.data.csrfToken === 'string', 'Login did not return the owned user and CSRF token');
      const cookies = result.headers['set-cookie'];
      check(Array.isArray(cookies) && cookies.length === 1, 'Login did not return exactly one session cookie');
      const cookie = cookies[0].split(';')[0];
      const token = /^ak_hub_session=([A-Za-z0-9_-]{43})$/.exec(cookie)?.[1];
      check(token && /; httponly/i.test(cookies[0]) && !result.text.includes(token), 'Login exposed the token or missed HttpOnly');
      const { sessionTokenHash } = await import('../src/utils/session-token.js');
      const tokenHash = sessionTokenHash(token);
      check(tokenHash, 'Login returned an invalid session token');
      const session = await client.session.findUnique({ where: { tokenHash } });
      check(session && session.userId === userId && session.revokedAt === null && session.expiresAt > new Date() &&
        session.tokenHash !== token && !result.text.includes(session.tokenHash) &&
        await client.session.count({ where: { userId, tokenHash: token } }) === 0,
      'Session persistence did not match the hashed-token contract');
      return { cookie, csrf: result.body.data.csrfToken as string, session };
    };

    const active = await signIn();
    const current = () => createHttpRequest(app).get(`${base}/me`).set('Cookie', active.cookie);
    const profile = await current();
    check(profile.status === 200 && profile.body.data?.user?.id === userId && profile.body.data.csrfToken === active.csrf,
      'Current user lookup failed');
    check((await send('logout').set('Cookie', active.cookie)).status === 403, 'Logout accepted a missing CSRF token');
    const loggedOut = await send('logout').set('Cookie', active.cookie).set('X-CSRF-Token', active.csrf);
    check(loggedOut.status === 204 && /max-age=0/i.test(loggedOut.headers['set-cookie']?.[0] ?? '') &&
      Boolean((await client.session.findUnique({ where: { id: active.session.id } }))?.revokedAt) &&
      (await current()).status === 401, 'Logout did not revoke the session and clear the cookie');

    const expiring = await signIn();
    const expired = await client.session.updateMany({
      where: { id: expiring.session.id, userId }, data: { expiresAt: new Date(Date.now() - 1_000) },
    });
    check(expired.count === 1 &&
      (await createHttpRequest(app).get(`${base}/me`).set('Cookie', expiring.cookie)).status === 401,
    'An expired test-owned session authenticated');
    console.log('PostgreSQL + HTTP integration passed with a Redis double: login, session hash, current user, CSRF, logout and expiry');
  } catch (error) {
    reportFailure('Authentication assertions', error);
  } finally {
    try {
      const result = await fixtures.clean(client, () => reportFailure('Fixture deletion', undefined));
      console.log(`Authentication residuals: ${result.remainingUsers} users, ${result.remainingSessions} sessions, ${result.suspectedUsers} unconfirmed users for fixture run ${runId}`);
      check(result.remainingUsers + result.remainingSessions + result.suspectedUsers === 0,
        'Test data remains; unconfirmed rows require manual review');
    } catch (error) {
      reportFailure('Fixture verification', error);
    } finally {
      Reflect.deleteProperty(provider, 'client');
    }
  }
}

async function main(): Promise<void> {
  check(process.argv.length === 3 && process.argv[2] === '--development', 'Pass --development to select the development target');
  check(process.env.NODE_ENV === 'unittest', 'Run the authentication integration in unittest mode');
  delete process.env.DEBUG;
  delete process.env.NODE_DEBUG;
  const target = await readDevelopmentUrl({ verifyDirect: true });
  const { appEnv } = await import('../src/config/env.js');
  check(appEnv.nodeEnv === 'test' && appEnv.databaseUrl && validateDevelopmentUrl(appEnv.databaseUrl) === target,
    'API runtime target does not match verified development');
  const { PrismaProvider: Provider } = await import('../src/infrastructure/database/prisma.provider.js');
  const { LoginRedisProvider } = await import('../src/infrastructure/redis/login-redis.provider.js');
  const { reserveLoginAttempt, releaseLoginAttempt } = await import('../src/service/login-rate-limiter.js');
  const app = await createApp<Framework>({ appDir: fileURLToPath(new URL('../', import.meta.url)) });
  let provider: PrismaProvider | undefined;
  try {
    const container = app.getApplicationContext();
    provider = await container.getAsync(Provider);
    await verifyDevelopmentTarget(provider.client);
    await verifyAuth(app, provider, appEnv.appOrigin, async () => {
      const limiter = await container.getAsync(LoginRedisProvider);
      // This integration exercises real PostgreSQL and the real HTTP chain without contacting Redis.
      limiter.eval = async (script, _keys, args) => {
        if (script === reserveLoginAttempt) return [0, args[3]];
        if (script === releaseLoginAttempt) return 0;
        throw new CheckError('Unexpected login rate limit command');
      };
    });
  } finally {
    try {
      if (provider) {
        await provider.close();
        console.log('Prisma connections released');
      }
    } catch (error) {
      reportFailure('Prisma connection release', error);
    } finally {
      await close(app);
    }
  }
}

try {
  await main();
} catch (error) {
  reportFailure('Authentication development integration', error);
}
