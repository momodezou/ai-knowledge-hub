# Day 2 Neon 连接与 readiness

按开发记录回填，具体日期未确认。Task 4.1 的代码变更见 Git `5533873`。

- **已实现。** 添加独立 Neon 连通性检查。Pooled 使用 Prisma 工厂，direct 使用 `pg`。检查读取元数据并在结束后释放资源。普通单元测试无需云数据库。见 [检查脚本](../../apps/api/scripts/check-neon.ts)、[部署说明](../../docs/DEPLOYMENT.md#windows-本地开发)。
- **已验证。** Pooled 和 direct 均成功执行 `SELECT 1`，指向同一 Neon 计算端点与数据库。PostgreSQL 为 `17.12`，pgvector 为 `0.8.7`，两条连接均释放。Task 4.1 当时未配置影子库，分支用途后来通过 Neon Console 核验。见 [Task 4.2A 记录](2026-12-03.md)。
- **已实现并验证。** `GET /api/v1/health/ready` 复用进程的 Prisma 客户端。真实 Neon 返回 `200 ready`，不可达地址返回 `503 not ready`，原 `GET /api/v1/health` 在两种情况下均返回 `200`。回归用例覆盖数据库恢复后的 readiness。见 [接口测试](../../apps/api/test/controller/health.test.ts)。
- **历史执行结果。** API 21 项、Web 6 项测试通过，TypeScript 检查和 API、Worker、Web 生产构建通过。NVM 拦截 pnpm 后，使用项目已安装的工具完成验证。见 [NVM 问题](../issues/0001-nvm-pnpm-trust.md)。
