import type { MidwayConfig } from '@midwayjs/core';
import { ApiError } from '../errors/api-error.js';
import LocalConfig from './config.local.js';
import ProductionConfig from './config.prod.js';
import { appEnv } from './env.js';

const profile = appEnv.nodeEnv === 'production' ? ProductionConfig : LocalConfig;

export default {
  ...profile,
  keys: appEnv.appKeys,
  appOrigin: appEnv.appOrigin,
  cookies: { secure: appEnv.appOrigin.startsWith('https:') },
  bodyParser: {
    onerror(error: Error & { status?: number }) {
      if (error.status === 400) throw new ApiError('VALIDATION_ERROR', [{ field: 'body', reason: 'invalid_format' }]);
      if (error.status === 413) throw new ApiError('PAYLOAD_TOO_LARGE');
      throw error;
    },
  },
  koa: {
    ...profile.koa,
    port: appEnv.port,
    globalPrefix: '/api/v1',
  },
} satisfies MidwayConfig;
