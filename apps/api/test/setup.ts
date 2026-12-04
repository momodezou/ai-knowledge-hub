import { fileURLToPath } from 'node:url';
import type { Application, Framework } from '@midwayjs/koa';
import { close, createApp, mockProperty, restoreMocks } from '@midwayjs/mock';
import { appEnv } from '../src/config/env.js';

let app: Application | undefined;

export async function mochaGlobalSetup() {
  mockProperty(appEnv, 'databaseUrl', undefined);
  try {
    app = await createApp<Framework>({ appDir: fileURLToPath(new URL('../', import.meta.url)) });
  } finally {
    restoreMocks();
  }
}

export async function mochaGlobalTeardown() {
  if (app) {
    await close(app);
  }
}

export function getApp(): Application {
  if (!app) {
    throw new Error('Midway test application has not started.');
  }
  return app;
}
