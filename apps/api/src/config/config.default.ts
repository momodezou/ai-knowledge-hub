import type { MidwayConfig } from '@midwayjs/core';
import LocalConfig from './config.local.js';
import ProductionConfig from './config.prod.js';
import { appEnv } from './env.js';

const profile = appEnv.nodeEnv === 'production' ? ProductionConfig : LocalConfig;

export default {
  ...profile,
  keys: appEnv.appKeys,
  appOrigin: appEnv.appOrigin,
  cookies: { secure: appEnv.appOrigin.startsWith('https:') },
  koa: {
    ...profile.koa,
    port: appEnv.port,
    globalPrefix: '/api/v1',
  },
} satisfies MidwayConfig;
