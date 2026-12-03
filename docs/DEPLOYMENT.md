# 开发与部署

## Windows 本地开发

1. 在 VS Code 的 PowerShell 终端使用 Node.js `24.23.0` 和 pnpm `12.17.0`，执行 `node --version` 和 `pnpm --version` 核验。Day 1 的目录与文档初始化不需要 Docker Compose、Docker Desktop 或 WSL。
2. 应用接入阶段再执行 `pnpm install`。将 `.env.example` 复制为根目录 `.env`，填入 Neon pooled `DATABASE_URL`、同环境 direct `DIRECT_URL`、Upstash TCP TLS `REDIS_URL`、浏览器来源 `APP_ORIGIN` 和服务端 `SESSION_CSRF_SECRET`。OSS 和 AI 凭据在相应模块接入时补充。
3. 开发迁移前，在 Neon 开发分支创建独立空影子数据库，或在专用影子分支上创建空数据库。为并行开发和 CI 迁移隔离影子库，分别配置具有迁移和重置所需权限的开发凭据。核对 `SHADOW_DATABASE_URL` 的 direct 连接目标与运行库和迁移目标隔离，再在 API 子包执行 `pnpm exec prisma migrate dev`。Prisma 7 在 `prisma.config.ts` 中使用 `datasource.url` 映射 `DIRECT_URL`、`datasource.shadowDatabaseUrl` 映射 `SHADOW_DATABASE_URL`，首个迁移启用 `vector` 扩展。影子库供 `migrate dev` 重放，生产 `migrate deploy` 只用 `DIRECT_URL`。 [Prisma 影子库说明](https://www.prisma.io/docs/orm/v7/prisma-migrate/understanding-prisma-migrate/shadow-database)
4. 用 `pnpm --filter @ai-knowledge-hub/api check:neon` 单独验证 Neon。检查从根 `.env` 读取 pooled、direct 和可选的 shadow URL，执行只读查询并报告 PostgreSQL 版本、数据库名称和 `vector` 扩展状态。用 Neon 控制台中预期开发分支的 endpoint 和数据库名称核对目标。规划中的 `pnpm check:infra` 还将验证 Redis `PING`。运行 `pnpm dev` 后，使用 `/api/v1/health` 检查进程存活，使用 `/api/v1/health/ready` 检查 PostgreSQL 可用性。

云服务按开发、测试与生产环境隔离。Neon URL 保留控制台提供的 TLS 参数。Upstash 连接要求 `rediss://` 和 TCP TLS，关闭队列用实例的键淘汰。凭据只保存在本地忽略文件或部署平台的密钥管理中。

MidwayJS API、Worker 与 Prisma 7 的 `prisma.config.ts` 按显式绝对路径读取根 `.env`，从子包启动也使用同一个文件。Vite 仅获取允许公开的 `VITE_*` 键，通过本地 `/api/` 代理转发请求并保留浏览器 `Origin`。本地 `APP_ORIGIN` 应与实际 Vite 地址的协议、主机、端口完全一致。

## 生产构建与 Docker

- 应用注册后在 CI 使用锁文件安装依赖，通过 `pnpm build` 构建各子包。Web 静态产物发布到静态托管，API 与 Worker 使用各自的生产启动入口。
- 后续为 API 和 Worker 编写 Dockerfile 或用同一多阶段镜像提供不同入口。构建阶段使用 Node.js 24.23.0、pnpm 锁文件并生成 Prisma Client，运行阶段复制必要产物并以非 root 用户启动。
- 后续为 Docker 构建上下文设置 `.dockerignore`，排除实际 `.env` 文件、本地依赖、缓存与日志。云凭据在运行时注入。API 对外提供 HTTPS 与健康检查，Worker 作为常驻进程监控任务消费和排空。
- 生产通过同一个 HTTPS 源提供 Web 和 `/api/`，由反向代理转发 API。设置 `APP_ORIGIN` 为浏览器访问的源，Cookie 使用 `Secure`、`HttpOnly`、`SameSite=Lax`、`Path=/` 和主机限定。登录限流只采信配置的代理链传来的客户端 IP，多个 API 副本共享限流状态与当前 CSRF 密钥。
- 问答 SSE 路由禁止响应缓冲和压缩，并传递下游断开。代理空闲超时必须大于 15 秒心跳间隔，若代理还有固定请求时限，应覆盖 API 配置的生成时限。发布前通过生产反代链路验证首段响应、心跳和取消。

## Worker 排空与队列运维

- Dispatcher 生产者和 Worker 消费者分别建立 Upstash `rediss://` TCP TLS 连接。Queue 使用有限重试和超时，Worker 使用 `maxRetriesPerRequest: null`。监控命令量、连接数、内存、账单、任务积压和 Outbox 最老待投递事件年龄及死信。
- 发布或关闭 Worker 时停止 Dispatcher 领取，等待正在进行的投递及状态写入，同时调用 `worker.close()` 停止消费新作业并等待正在执行的任务。随后关闭 Queue、释放自有 Redis 客户端和 Prisma 连接。部署平台的关停宽限覆盖约定的排空时限。超时退出后由 BullMQ stalled 恢复和 PostgreSQL 租约继续处理，停机期间的新事件由数据库保留。
- 成功与失败的 Redis 任务使用 [技术设计](TDD.md) 中的年龄与数量上限分批清理，只清理终态任务。PostgreSQL 的业务任务和 Outbox 状态用于对账。死信处理时根据事件 ID 查询 BullMQ 并核对文档版本与任务状态，确认仍适用后再重放并留审计记录。

## GitHub Actions

- PR 工作流检出代码、固定 Node.js 与 pnpm、`pnpm install --frozen-lockfile`，并在对应脚本接入后运行 `pnpm typecheck`、`pnpm lint`、`pnpm build` 和 `pnpm test`。云集成任务通过独立受控环境使用测试凭据。
- 发布工作流以提交标识生成不可变产物。通过生产环境审批后，运行单独的 Prisma 迁移步骤，再发布 API、Worker 和 Web，完成就绪和端到端烟雾检查。
- Web 构建只使用公开配置。API 和 Worker 注入 pooled `DATABASE_URL`、`REDIS_URL` 与各自需要的服务凭据。API 注入 `APP_ORIGIN` 和 `SESSION_CSRF_SECRET`，迁移任务注入生产 `DIRECT_URL`。

## 生产发布与恢复

1. 准备生产 Neon PostgreSQL 17、Upstash Redis、OSS 和 AI 服务配置，核验部署环境能访问各云端服务。
2. 确认备份和迁移兼容性。独立发布任务使用 `DIRECT_URL` 执行 `prisma migrate deploy`，成功后发布应用。
3. 验证 API 存活和就绪、Cookie Session、Worker 测试任务、向量扩展和文件流程。通过生产代理验证问答增量、停止与断连，并确认 Outbox 持续投递、Worker 可排空、Redis 用量受控。
4. 应用异常时按兼容性回退至上一已验证的应用产物。数据库迁移失败时停止发布，检查迁移状态，并按变更性质修复或恢复备份。
