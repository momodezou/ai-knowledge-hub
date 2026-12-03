# Day 1 工作区、设计与 API 基线

按开发记录回填。具体日期未确认，使用 Day 编号。代码与文档基线见 Git `5d75f9b`。

| 任务 | 状态 | 产出与验证依据 |
| --- | --- | --- |
| Task 1 — Monorepo 初始化及项目文档 | 已完成 | 建立 pnpm workspace、根脚本、Web 和 API 目录、`packages/shared` 预留目录及产品、技术、数据库、API、计划、测试和部署文档。见 [工作区配置](../../pnpm-workspace.yaml)、[项目文档](../../README.md#项目文档)。 |
| Task 1.1 — SSE、Session、环境变量 | 设计已完成，部分配置已实现 | 定义 Fetch POST 与 SSE 断连规则、Cookie Session 和 CSRF，约定根 `.env` 与 Vite 的公开配置边界。API 环境加载和 Vite 同源代理已接入，认证和 SSE 业务接口仍在计划中。见 [技术设计](../../docs/TDD.md)、[API 契约](../../docs/API.md)。 |
| Task 1.2 — Outbox、Prisma 7、BullMQ | 设计已完成 | 定义事务内写入文档版本、任务和 Outbox，事务后投递，确定 Prisma Driver Adapter、独立影子库及 BullMQ 连接与关停策略。Dispatcher、消费者和 Upstash 接入未在本阶段实现。见 [技术设计](../../docs/TDD.md)、[数据库设计](../../docs/DATABASE.md)。 |
| Task 3.1 — MidwayJS 4 API 初始化 | 已实现 | 建立 Koa API、`/api/v1` 前缀、环境配置和开发、测试及构建入口。配置用例覆盖本地和生产配置加载行为。见 [API 配置](../../apps/api/src/config/config.default.ts)、[配置测试](../../apps/api/test/config/env.test.ts)。 |
| Task 3.2 — Health API 和异常过滤器 | 已实现 | `GET /api/v1/health` 返回进程存活信息和请求 ID。异常过滤器统一 JSON 响应并避免暴露异常详情。用例覆盖成功响应、404 和未处理异常。见 [健康接口](../../apps/api/src/controller/health.controller.ts)、[异常过滤器](../../apps/api/src/filter/api-error.filter.ts)、[接口测试](../../apps/api/test/controller/health.test.ts)。 |
| Task 3.3 — 独立 Worker 入口和生命周期 | 已实现生命周期 | Worker 有独立的启动入口和信号处理，清理按资源注册的逆序执行，支持重复关闭和启动中断。用例覆盖启动、关停和清理失败。见 [Worker 入口](../../apps/api/src/worker/main.ts)、[生命周期测试](../../apps/api/test/worker/runtime.test.ts)。 |
| Task 3.4 — Prisma 7 数据访问层及 User、Session Schema | 已实现 | PrismaPg 工厂为 API 和 Worker 各自提供可复用客户端，关停时释放。Schema 定义 UUID、用户与会话外键、邮箱和令牌摘要唯一性以及会话索引。用例覆盖客户端复用与释放。见 [Prisma 工厂](../../apps/api/src/infrastructure/database/prisma.factory.ts)、[Schema](../../apps/api/prisma/schema.prisma)、[Prisma 测试](../../apps/api/test/infrastructure/prisma.test.ts)。 |

以上用例为当前仓库可核对的测试覆盖。已有回归执行结果见 [Day 2](day-02.md)。
