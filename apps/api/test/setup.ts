import { fileURLToPath } from 'node:url';
import type { Application, Framework } from '@midwayjs/koa';
import { close, createApp } from '@midwayjs/mock';

let app: Application | undefined;

export async function mochaGlobalSetup() {
  app = await createApp<Framework>({
    appDir: fileURLToPath(new URL('../', import.meta.url)),
  });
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
