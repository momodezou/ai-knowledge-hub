# AI Knowledge Hub

AI 智能知识库与学习助手。用户可以把学习资料整理到知识库，生成摘要，并针对文档提问和查看答案引用。

当前为 Day 1 / Task 1.2。仓库包含工作区配置、项目文档和待初始化的应用目录。应用初始化后，`apps/web` 运行 Vue 前端，`apps/api` 使用 MidwayJS 单体结构并提供独立的 API 与 Worker 入口，`packages/shared` 提供可跨应用复用的类型和常量。

## Windows 开发环境

- 使用 Windows PowerShell、VS Code 和 Codex 扩展。工作区固定 Node.js `24.23.0` 与 pnpm `12.17.0`，通过 `node --version` 和 `pnpm --version` 核验。
- 应用接入后，从根目录 `.env.example` 复制出本地 `.env`。这是唯一的开发项目配置文件。MidwayJS 和 Prisma 显式读取根 `.env`，Vite 仅使用允许公开的键。运行时使用 Neon PostgreSQL 17、Upstash Redis 和阿里云 OSS。执行 `prisma migrate dev` 前需配置独立 Neon 影子库，步骤见 [部署文档](docs/DEPLOYMENT.md)。Day 1 不依赖 Docker Compose、Docker Desktop 或 WSL。
- 根目录已声明 `pnpm dev`、`pnpm build` 和 `pnpm test`，待应用接入后调用子包。`pnpm typecheck`、`pnpm lint` 与 `pnpm check:infra` 的接入阶段见 [开发计划](docs/DEVELOPMENT_PLAN.md#根目录脚本规划)。

## 项目文档

| 文档 | 内容 |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Codex 协作与工程规范 |
| [PRD.md](docs/PRD.md) | 产品范围、用户角色与验收条件 |
| [TDD.md](docs/TDD.md) | 前后端、AI、基础设施与队列设计 |
| [DATABASE.md](docs/DATABASE.md) | 数据实体、归属约束与索引策略 |
| [API.md](docs/API.md) | REST 契约、接口与错误格式 |
| [DEVELOPMENT_PLAN.md](docs/DEVELOPMENT_PLAN.md) | Day 1 至 Day 15 的开发安排 |
| [TEST_PLAN.md](docs/TEST_PLAN.md) | 测试分层、关键用例和上线验收 |
| [DEPLOYMENT.md](docs/DEPLOYMENT.md) | 本地启动、生产构建、容器与 CI/CD |

`logs/daily` 记录开发进度，`logs/decisions` 记录架构决策，`logs/issues` 记录问题和解决过程。运行时日志按部署环境管理，记录中不包含凭据或生产用户数据。
