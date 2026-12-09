# AI Knowledge Hub

AI Knowledge Hub 是一个基于 RAG 技术的 AI 智能知识库与学习助手，支持知识资料管理、语义检索和 AI 智能问答，帮助用户高效整理和利用个人知识。

![项目登录页](docs/assets/image.png)

## 核心功能

- **知识库管理**：支持多知识库管理、Markdown 文档创建、编辑、版本管理和发布。
- **智能检索**：通过 Embedding 向量化和 pgvector 实现知识文档的语义检索。
- **AI 智能问答**：基于 RAG 检索增强生成，支持流式回答、多轮对话和答案来源引用。
- **任务管理**：异步文档索引、任务状态跟踪、失败重试和任务处理。
- **用户与权限管理**：用户注册登录、Session 会话管理、数据隔离及管理员用户管理。
- **数据统计与审计**：个人使用统计、管理端数据概览和操作审计。

实时接收 AI 生成内容，无需等待完整回答。

![SSE 流式问答演示](docs/assets/sse-demo.gif)

## 技术栈

| 分类 | 技术 |
|---|---|
| 前端 | Vue 3、TypeScript、Vite、Element Plus、Pinia、Vue Router、Axios、ECharts |
| 后端 | Node.js、MidwayJS 4、Koa |
| 数据库 | PostgreSQL、Prisma 7、pgvector |
| 缓存与任务队列 | Redis、BullMQ |
| AI | Embedding、LLM、RAG、SSE |
| 工程化 | pnpm Workspace、Monorepo、Vitest、Playwright |

## 技术亮点

- **RAG 知识问答**：结合向量检索与大语言模型，实现基于个人知识库的上下文问答和来源追溯。
- **SSE 流式响应**：支持 AI 回答实时输出、主动停止及对话历史恢复。
- **异步任务架构**：通过 BullMQ、Transactional Outbox 实现文档索引任务的可靠投递、重试和幂等处理。
- **数据安全**：基于 Session 的身份认证、资源归属校验和跨用户数据隔离。
- **前后端分离**：API 与 Worker 独立运行，支持独立构建和启动。

## 项目结构

```text
ai-knowledge-hub/
├── apps/
│   ├── web/          # Vue3 前端应用
│   └── api/          # MidwayJS API 与 Worker
├── packages/
│   └── shared/       # 公共类型与常量
├── docs/             # 项目设计与技术文档
├── logs/             # 开发日志与问题记录
├── package.json
└── pnpm-workspace.yaml
```

## 本地运行

环境要求：Node.js 24.23.0、pnpm 12.17.0。

```bash
pnpm install
pnpm dev
```

单独启动 Worker：

```bash
pnpm --filter @ai-knowledge-hub/api dev:worker
```

执行测试和生产构建：

```bash
pnpm test
pnpm build
```

启动前请参考 `.env.example` 配置数据库、Redis 及所需 AI 服务。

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
