# 本地开发与运行

## 1. 环境要求

| 环境 | 版本或要求 |
|---|---|
| 操作系统 | Windows 11 |
| Node.js | 24.23.0 |
| pnpm | 12.17.0 |
| 数据库 | PostgreSQL 17 + pgvector |
| Redis | Redis，远程连接使用 TCP TLS |

本地开发不需要 Docker、Docker Compose 或 WSL。

## 2. 项目初始化

克隆项目后，在根目录执行：

```bash
pnpm install --frozen-lockfile
```

复制 `.env.example` 为根目录 `.env`，配置数据库、Redis、认证密钥及 AI 服务。

主要配置：

- `DATABASE_URL`：PostgreSQL pooled 连接。
- `DIRECT_URL`：PostgreSQL direct 连接，用于 Prisma 迁移。
- `SHADOW_DATABASE_URL`：独立影子数据库，用于开发迁移。
- `REDIS_URL`：Redis 连接地址。
- `APP_ORIGIN`：前端访问地址，默认 `http://localhost:5173`。
- `SESSION_CSRF_SECRET`：Session/CSRF 相关密钥。
- `LOGIN_RATE_LIMIT_SECRET`：登录限流密钥，需独立生成。
- `EMBEDDING_*`：文档向量化及语义检索配置。
- `LLM_*`：AI 智能问答配置。

API、Worker 和 Prisma 使用项目根目录的 `.env`。

## 3. 数据库初始化

首次初始化或修改数据库 Schema 时，使用开发数据库执行：

```bash
pnpm --filter @ai-knowledge-hub/api exec prisma migrate dev
```

检查迁移状态：

```bash
pnpm --filter @ai-knowledge-hub/api exec prisma migrate status
```

确保 `DATABASE_URL`、`DIRECT_URL` 和 `SHADOW_DATABASE_URL` 指向正确且相互隔离的数据库用途。

## 4. 启动项目

启动前端和后端：

```bash
pnpm dev
```

单独启动 Worker：

```bash
pnpm --filter @ai-knowledge-hub/api dev:worker
```

本地访问地址：

| 服务 | 地址 |
|---|---|
| Web 前端 | http://localhost:5173 |
| API 服务 | http://127.0.0.1:7001 |
| API Health | http://127.0.0.1:7001/api/v1/health |
| API Readiness | http://127.0.0.1:7001/api/v1/health/ready |

Vite 通过 `/api/` 代理访问后端 API。

## 5. AI 与 Worker 配置

- 文档索引和语义搜索依赖 Embedding 服务。
- AI 智能问答依赖 LLM 服务。
- 文档异步索引依赖 Redis 和 BullMQ。
- `DOCUMENT_QUEUE_ENABLED` 默认关闭，确认 Redis、Embedding 配置和 Worker 启动条件后再开启。

## 6. 测试与构建

执行全部测试：

```bash
pnpm test
```

执行生产构建检查：

```bash
pnpm build
```

## 7. 当前项目范围

当前版本已完成核心知识库、Markdown 文档管理、语义检索、RAG 智能问答、用户认证、管理后台和数据统计功能。

以下内容不属于当前版本：

- PDF / TXT 文件上传解析
- OSS 文件存储
- AI 自动摘要
- 生产环境部署

生产部署暂时暂停，当前以本地开发、功能演示和项目维护为主。