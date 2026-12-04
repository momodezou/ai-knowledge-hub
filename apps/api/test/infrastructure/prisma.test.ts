import assert from 'node:assert/strict';
import { Framework } from '@midwayjs/koa';
import { mockProperty, restoreMocks } from '@midwayjs/mock';
import { afterEach, describe, it } from 'mocha';
import pg from 'pg';
import { appEnv } from '../../src/config/env.js';
import { MainConfiguration } from '../../src/configuration.js';
import { ProcessPrismaClient } from '../../src/infrastructure/database/prisma-client.js';
import { createPrismaClient } from '../../src/infrastructure/database/prisma.factory.js';
import { PrismaProvider } from '../../src/infrastructure/database/prisma.provider.js';
import { initializeWorkerPrisma, WorkerRuntime } from '../../src/worker/runtime.js';
import { getApp } from '../setup.js';

const databaseUrl = 'postgresql://fixture:fixture@127.0.0.1:1/fixture';

describe('Prisma data access', () => {
  afterEach(() => restoreMocks());

  it('reports a missing runtime URL without attempting a connection', () => {
    assert.throws(() => createPrismaClient({ databaseUrl: '  ' }), /DATABASE_URL is required/);

    const prisma = new ProcessPrismaClient();
    prisma.initialize(undefined);
    assert.throws(() => prisma.client, /DATABASE_URL is required/);
  });

  it('constructs the generated client with model delegates without connecting', async () => {
    let attempts = 0;
    mockProperty(pg.Pool.prototype, 'connect', () => {
      attempts += 1;
      throw new Error('The factory attempted to connect');
    });

    const client = createPrismaClient({ databaseUrl, pool: { max: 2 } });

    assert.equal(typeof client.user.findUnique, 'function');
    assert.equal(typeof client.session.findUnique, 'function');
    await client.$disconnect();
    assert.equal(attempts, 0);
  });

  it('resolves a single PrismaProvider through the API container', async () => {
    const container = getApp().getApplicationContext();
    const first = await container.getAsync(PrismaProvider);
    assert.equal(await container.getAsync(PrismaProvider), first);
  });

  it('initializes and releases one client through the API lifecycle', async () => {
    const configuration = new MainConfiguration();
    configuration.app = getApp();
    configuration.prismaProvider = new PrismaProvider();
    configuration.koaFramework = await getApp().getApplicationContext().getAsync(Framework);
    mockProperty(configuration.app, 'useFilter', () => undefined);
    mockProperty(configuration.koaFramework.getMiddleware(), 'insertBefore', () => undefined);
    mockProperty(appEnv, 'databaseUrl', databaseUrl);

    await configuration.onReady();

    const client = configuration.prismaProvider.client;
    configuration.prismaProvider.initialize(databaseUrl);
    assert.equal(configuration.prismaProvider.client, client);
    let disconnects = 0;
    mockProperty(client, '$disconnect', async () => { disconnects += 1; });

    await Promise.all([configuration.onStop(), configuration.onStop()]);
    assert.equal(disconnects, 1);
    assert.throws(() => configuration.prismaProvider.client, /shutting down/);
  });

  it('registers Worker cleanup once and keeps releasing resources if Prisma fails', async () => {
    const client = createPrismaClient({ databaseUrl });
    const calls: string[] = [];
    mockProperty(client, '$disconnect', async () => {
      calls.push('prisma');
      throw new Error('disconnect fixture failed');
    });
    const prisma = new ProcessPrismaClient(() => client);
    const runtime = new WorkerRuntime(register => {
      register('other resource', () => { calls.push('other'); });
      initializeWorkerPrisma(register, databaseUrl, prisma);
      register('consumer', () => { calls.push('consumer'); });
    });

    await runtime.start();
    assert.equal(prisma.client, client);

    const stopped = runtime.stop();
    assert.equal(runtime.stop(), stopped);
    assert.deepEqual(await stopped, ['Prisma']);
    assert.deepEqual(calls, ['consumer', 'prisma', 'other']);
  });
});
