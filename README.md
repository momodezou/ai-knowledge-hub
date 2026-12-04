# AI Knowledge Hub

AI 智能知识库与学习助手。用户可以把学习资料整理到知识库，生成摘要，并针对文档提问和查看答案引用。

`apps/web` 运行 Vue 前端，`apps/api` 使用 MidwayJS 单体结构并提供独立的 API 与 Worker 入口，`packages/shared` 为跨应用类型和常量预留。最新开发状态见 [Daily Logs](logs/README.md#daily-logs)。

## Windows 开发环境

- 使用 Windows PowerShell、VS Code 和 Codex 扩展。工作区固定 Node.js `24.23.0` 与 pnpm `12.17.0`，通过 `node --version` 和 `pnpm --version` 核验。
- 根据根目录 `.env.example` 配置本地 `.env`，开发项目配置统一从该文件读取。MidwayJS 和 Prisma 显式读取根 `.env`，Vite 仅使用允许公开的配置。Neon 配置和独立影子库的要求见 [部署文档](docs/DEPLOYMENT.md)。
- 根目录的 `pnpm dev`、`pnpm build` 和 `pnpm test` 调用已接入的子包脚本。独立 Worker 可用 `pnpm --filter @ai-knowledge-hub/api dev:worker` 启动。其余根目录脚本的接入阶段见 [开发计划](docs/DEVELOPMENT_PLAN.md#根目录脚本规划)。

## 前端认证

- 本地通过 `http://localhost:5173` 访问前端。`/login` 登录，`/register` 创建账号，`/app` 打开工作区。Vite 将 `/api/` 转发到 `http://127.0.0.1:7001` 并保留浏览器来源。API 的 `APP_ORIGIN` 需匹配浏览器实际访问的来源。
- 浏览器通过同源 `/api/v1` 使用服务端 Cookie 会话。生产部署将 `/api/` 交给 API，并为 Web 路由刷新提供 SPA 入口回退。 [部署文档](docs/DEPLOYMENT.md)
- `pnpm --filter @ai-knowledge-hub/web typecheck`、`pnpm --filter @ai-knowledge-hub/web test` 和 `pnpm --filter @ai-knowledge-hub/web build` 分别验证类型、离线测试与生产构建。前端认证测试注入 HTTP 替身。 [测试计划](docs/TEST_PLAN.md#task-53-前端认证)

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

## 开发日志

- [Daily Logs](logs/README.md#daily-logs) 记录任务进展、验证结果和待审核事项。
- [Architecture Decisions](logs/README.md#architecture-decisions) 记录架构决策及影响。
- [Issues](logs/README.md#issues) 记录问题状态、处理过程和后续事项。
