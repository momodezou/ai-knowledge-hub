import { App, Configuration, ESModuleFileDetector, Inject } from '@midwayjs/core';
import * as koa from '@midwayjs/koa';
import DefaultConfig from './config/config.default.js';
import UnittestConfig from './config/config.unittest.js';
import { appEnv } from './config/env.js';
import { ApiErrorFilter } from './filter/api-error.filter.js';
import { PrismaProvider } from './infrastructure/database/prisma.provider.js';
import { RegistrationBodyMiddleware } from './middleware/registration-body.middleware.js';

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
  koaFramework!: koa.Framework;

  async onReady(): Promise<void> {
    this.prismaProvider.initialize(appEnv.databaseUrl);
    this.app.useFilter([ApiErrorFilter]);
    const middleware = this.koaFramework.getMiddleware();
    const bodyParserIndex = middleware.findItemIndex('bodyParser');
    if (bodyParserIndex < 0) {
      throw new Error('Koa bodyParser is required to order the registration middleware.');
    }
    middleware.insertBefore(RegistrationBodyMiddleware, bodyParserIndex);
  }

  async onServerReady(): Promise<void> {
    this.app.getLogger().info('API started (%s). Liveness: GET /api/v1/health. Readiness: GET /api/v1/health/ready.', this.app.getEnv());
  }

  async onStop(): Promise<void> {
    try {
      await this.prismaProvider.close();
    } catch {
      this.app.getLogger().error('Prisma resource cleanup failed.');
    }
  }
}
