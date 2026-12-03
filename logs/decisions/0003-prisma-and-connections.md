# ADR 0003 Prisma 7 与数据库连接策略

状态 `Accepted`

## 背景

API 和 Worker 需要复用稳定的连接池。Prisma CLI 的迁移、运行和影子库重放使用不同的连接配置。

## 决策

运行时通过 Prisma 7 `@prisma/adapter-pg` 使用 `DATABASE_URL` 的 pooled 地址。API 与 Worker 每个进程各复用一个 Prisma Client，默认池上限为 5，连接超时 5 秒，空闲超时 10 秒。Prisma CLI 的 `datasource.url` 使用 `DIRECT_URL`，`datasource.shadowDatabaseUrl` 使用 `SHADOW_DATABASE_URL`。开发配置统一从根 `.env` 加载。

## 影响

运行时连接和迁移连接分别配置，服务关停时释放进程持有的连接。Pooled 和 direct 已通过独立只读检查。迁移应用由授权的独立步骤执行，参见 [初始迁移预览记录](../issues/0005-prisma-migration-preview.md)。

[Prisma 配置](../../apps/api/prisma.config.ts) · [Prisma 工厂](../../apps/api/src/infrastructure/database/prisma.factory.ts) · [部署说明](../../docs/DEPLOYMENT.md)
