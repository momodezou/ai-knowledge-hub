# 开发与部署

## Windows 本地开发

1. 在 VS Code 的 PowerShell 终端使用 Node.js `24.23.0` 和 pnpm `12.17.0`，执行 `node --version` 和 `pnpm --version` 核验。Day 1 的目录与文档初始化不需要 Docker Compose、Docker Desktop 或 WSL。
2. 应用接入阶段再执行 `pnpm install`。将 `.env.example` 复制为根目录 `.env`，填入 Neon pooled `DATABASE_URL`、同环境 direct `DIRECT_URL`、Upstash TCP TLS `REDIS_URL` 和浏览器来源 `APP_ORIGIN`。分别生成不同的 32 字节随机值配置 `SESSION_CSRF_SECRET` 与 `LOGIN_RATE_LIMIT_SECRET`。OSS 和 AI 凭据在相应模块接入时补充。
3. 开发迁移前，在 Neon 开发分支创建独立空影子数据库，或在专用影子分支上创建空数据库。为并行开发和 CI 迁移隔离影子库，分别配置具有迁移和重置所需权限的开发凭据。核对 `SHADOW_DATABASE_URL` 的 direct 连接目标与运行库和迁移目标隔离，再在 API 子包执行 `pnpm exec prisma migrate dev`。Prisma 7 在 `prisma.config.ts` 中使用 `datasource.url` 映射 `DIRECT_URL`、`datasource.shadowDatabaseUrl` 映射 `SHADOW_DATABASE_URL`，首个迁移启用 `vector` 扩展。影子库供 `migrate dev` 重放，生产 `migrate deploy` 只用 `DIRECT_URL`。 [Prisma 影子库说明](https://www.prisma.io/docs/orm/v7/prisma-migrate/understanding-prisma-migrate/shadow-database)
4. 用 `pnpm --filter @ai-knowledge-hub/api check:neon` 单独验证 Neon。检查从根 `.env` 读取 pooled、direct 和可选的 shadow URL，执行只读查询并报告 PostgreSQL 版本、数据库名称和 `vector` 扩展状态。用 Neon 控制台中预期开发分支的 endpoint 和数据库名称核对目标。运行 `pnpm dev` 后，使用 `/api/v1/health` 检查进程存活，使用 `/api/v1/health/ready` 检查 PostgreSQL 和登录 Redis 可用性。

云服务按开发、测试与生产环境隔离。Neon URL 保留控制台提供的 TLS 参数。Upstash 连接要求 `rediss://` 和 TCP TLS，关闭队列用实例的键淘汰。凭据只保存在本地忽略文件或部署平台的密钥管理中。

MidwayJS API、Worker 与 Prisma 7 的 `prisma.config.ts` 按显式绝对路径读取根 `.env`，从子包启动也使用同一个文件。Vite 仅获取允许公开的 `VITE_*` 键，通过本地 `/api/` 代理转发请求并保留浏览器 `Origin`。本地 `APP_ORIGIN` 应与实际 Vite 地址的协议、主机、端口完全一致。

## 生产构建与 Docker

- 应用注册后在 CI 使用锁文件安装依赖，通过 `pnpm build` 构建各子包。Web 静态产物发布到静态托管，API 与 Worker 使用各自的生产启动入口。
- 后续为 API 和 Worker 编写 Dockerfile 或用同一多阶段镜像提供不同入口。构建阶段使用 Node.js 24.23.0、pnpm 锁文件并生成 Prisma Client，运行阶段复制必要产物并以非 root 用户启动。
- 后续为 Docker 构建上下文设置 `.dockerignore`，排除实际 `.env` 文件、本地依赖、缓存与日志。云凭据在运行时注入。API 对外提供 HTTPS 与健康检查，Worker 作为常驻进程监控任务消费和排空。
- 生产通过同一个 HTTPS 源提供 Web 和 `/api/`，由反向代理转发 API。设置 `APP_ORIGIN` 为浏览器访问的源，Cookie 使用 `Secure`、`HttpOnly`、`SameSite=Lax`、`Path=/` 和主机限定。当前登录限流使用 TCP 对端，忽略任意 `X-Forwarded-For`。部署前必须核准可信代理白名单及来源地址方案，禁止开启无边界的 Koa `proxy` 信任。代理后的所有请求可能共享同一 IP 额度。 [代理验收待办](../logs/issues/0009-trusted-proxy-rollout.md)
- 问答 SSE 路由禁止响应缓冲和压缩，并传递下游断开。代理空闲超时必须大于 15 秒心跳间隔，若代理还有固定请求时限，应覆盖 API 配置的生成时限。发布前通过生产反代链路验证首段响应、心跳和取消。

## Worker 排空与队列运维

- Dispatcher 生产者和 Worker 消费者分别建立 Upstash `rediss://` TCP TLS 连接。Queue 使用有限重试和超时，Worker 使用 `maxRetriesPerRequest: null`。监控命令量、连接数、内存、账单、任务积压和 Outbox 最老待投递事件年龄及死信。
- 发布或关闭 Worker 时停止 Dispatcher 领取，等待正在进行的投递及状态写入，同时调用 `worker.close()` 停止消费新作业并等待正在执行的任务。随后关闭 Queue、释放自有 Redis 客户端和 Prisma 连接。部署平台的关停宽限覆盖约定的排空时限。超时退出后由 BullMQ stalled 恢复和 PostgreSQL 租约继续处理，停机期间的新事件由数据库保留。
- 成功与失败的 Redis 任务使用 [技术设计](TDD.md) 中的年龄与数量上限分批清理，只清理终态任务。PostgreSQL 的业务任务和 Outbox 状态用于对账。死信处理时根据事件 ID 查询 BullMQ 并核对文档版本与任务状态，确认仍适用后再重放并留审计记录。

## GitHub Actions

- PR 工作流检出代码、固定 Node.js 与 pnpm、`pnpm install --frozen-lockfile`，并在对应脚本接入后运行 `pnpm typecheck`、`pnpm lint`、`pnpm build` 和 `pnpm test`。云集成任务通过独立受控环境使用测试凭据。
- 发布工作流以提交标识生成不可变产物。通过生产环境审批后，运行单独的 Prisma 迁移步骤，再发布 API、Worker 和 Web，完成就绪和端到端烟雾检查。
- Web 构建只使用公开配置。API 和 Worker 注入 pooled `DATABASE_URL`、`REDIS_URL` 与各自需要的服务凭据。生产 API 必须注入有效的 `rediss://` Redis URL、`APP_ORIGIN`、`SESSION_CSRF_SECRET` 和独立的 `LOGIN_RATE_LIMIT_SECRET`，各 API 副本使用同一环境的配置。迁移任务注入生产 `DIRECT_URL`。限流密钥轮换会开启新计数器窗口，旧计数器按 TTL 到期。

### 登录限流密钥轮换

1. 同一环境所有 API 实例必须使用相同的 `LOGIN_RATE_LIMIT_SECRET`。暂停接收登录请求，并排空进行中的登录请求。
2. 向所有实例统一更新密钥，验证旧实例已退出且新实例配置一致，再恢复登录流量。滚动更新期间保持登录暂停，避免两组 Redis 计数器同时接收流量。
3. 新密钥生成新的 Redis 键空间。旧计数器继续消耗各自的剩余 TTL，默认窗口最长 15 分钟，交由 Redis 自然过期。记录切换时点和当时配置的最大窗口，保留该窗口作为旧键的到期观察期。

## 开发 Redis 真库验收

先从独立的开发实例记录确认主机名、端口和 TLS 要求，并通过代码审查把目标加入仓库内的 [开发 Redis 清单](../apps/api/scripts/redis-integration-config.ts)。当前清单为空，脚本会在连接前退出。获得单独执行授权后，在本地进程环境中注入该开发实例的 `REDIS_URL`，再运行 `pnpm --filter @ai-knowledge-hub/api run test:redis --development`。URL 必须使用 `rediss://` 和清单中的显式端口。脚本拒绝生产运行模式和额外 CLI 参数。

使用仅授权开发实例的测试凭据。脚本检查 TLS 和 PING，在写入前通过 Redis Lua 的 `redis.acl_check_cmd` 检查所需命令权限，检查本轮精确键均不存在，并登记归属。执行验收后按归属清理并核对残留。异常中途创建的计数器使用最长 15 分钟的补救 TTL，归属记录使用 30 分钟 TTL。报告残留或无法核实时，应由开发实例维护者按本轮范围检查。普通 `pnpm test` 保持离线。 [Redis 验收待办](../logs/issues/0008-redis-rate-limit-integration.md)

## 生产发布与恢复

1. 准备生产 Neon PostgreSQL 17、Upstash Redis、OSS 和 AI 服务配置，核验部署环境能访问各云端服务。
2. 确认备份和迁移兼容性。独立发布任务使用 `DIRECT_URL` 执行 `prisma migrate deploy`，成功后发布应用。
3. 验证 API 存活和就绪、Cookie Session、Worker 测试任务、向量扩展和文件流程。通过生产代理验证问答增量、停止与断连，并确认 Outbox 持续投递、Worker 可排空、Redis 用量受控。
4. 应用异常时按兼容性回退至上一已验证的应用产物。数据库迁移失败时停止发布，检查迁移状态，并按变更性质修复或恢复备份。
