import { App, Configuration, ESModuleFileDetector, Inject } from '@midwayjs/core';
import * as koa from '@midwayjs/koa';
import DefaultConfig from './config/config.default.js';
import UnittestConfig from './config/config.unittest.js';
import { appEnv } from './config/env.js';
import { ApiErrorFilter } from './filter/api-error.filter.js';
import { PrismaProvider } from './infrastructure/database/prisma.provider.js';
import { LoginRedisProvider } from './infrastructure/redis/login-redis.provider.js';
import { AuthRequestMiddleware } from './middleware/auth-request.middleware.js';
import { MarkdownRequestMiddleware } from './middleware/markdown-request.middleware.js';
import { AiLogService } from './service/ai-log.service.js';

@Configuration({
  imports: [koa],
  importConfigs: [{ default: DefaultConfig, unittest: UnittestConfig }],
  detector: new ESModuleFileDetector({ ignore: ['**/worker/**', '**/generated/prisma/**'] }),
})
export class MainConfiguration {
  @App('koa')
  app!: koa.Application;

  @Inject()
  prismaProvider!: PrismaProvider;

  @Inject()
  loginRedis!: LoginRedisProvider;

  @Inject()
  aiLogs!: AiLogService;

  @Inject()
  koaFramework!: koa.Framework;

  async onReady(): Promise<void> {
    if (appEnv.nodeEnv === 'production') {
      if (!appEnv.sessionCsrfKey) {
        throw new Error('SESSION_CSRF_SECRET must be generated from 32 random bytes and encoded as hex or unpadded base64url.');
      }
      if (!appEnv.redisUrl) {
        throw new Error('REDIS_URL is required for the production API. Use a rediss:// TLS connection.');
      }
      if (!appEnv.loginRateLimitKey) {
        throw new Error('LOGIN_RATE_LIMIT_SECRET must be generated from 32 random bytes and encoded as hex or unpadded base64url.');
      }
    }
    this.prismaProvider.initialize(appEnv.databaseUrl);
    this.app.useFilter([ApiErrorFilter]);
    const middleware = this.koaFramework.getMiddleware();
    const bodyParserIndex = middleware.findItemIndex('bodyParser');
    if (bodyParserIndex < 0) {
      throw new Error('Koa bodyParser is required to order the authentication request middleware.');
    }
    middleware.insertBefore(AuthRequestMiddleware, bodyParserIndex);
    middleware.insertBefore(MarkdownRequestMiddleware, bodyParserIndex);
  }

  async onServerReady(): Promise<void> {
    this.app.getLogger().info('API started (%s). Liveness: GET /api/v1/health. PostgreSQL and Redis readiness: GET /api/v1/health/ready.', this.app.getEnv());
  }

  async onStop(): Promise<void> {
    try {
      this.loginRedis?.close();
    } catch {
      this.app.getLogger().error('Login Redis resource cleanup failed.');
    }
    try {
      await this.aiLogs.close();
    } catch {
      this.app.getLogger().error('AI usage log cleanup failed.');
    }
    try {
      await this.prismaProvider.close();
    } catch {
      this.app.getLogger().error('Prisma resource cleanup failed.');
    }
  }
}
