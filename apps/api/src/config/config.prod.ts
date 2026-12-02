import type { MidwayConfig } from '@midwayjs/core';

export default {
  koa: { hostname: '0.0.0.0' },
  midwayLogger: {
    default: {
      transports: { console: {}, file: false, error: false },
    },
  },
} satisfies MidwayConfig;
