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

## 文档队列与验收

独立入口为 `pnpm --filter @ai-knowledge-hub/api dev:worker`。根 `pnpm dev` 启动 API 和 Web，Worker 单独运行。生产入口为 `start:worker`。默认 `DOCUMENT_QUEUE_ENABLED=false`，保持现有 `pending` 事件等待投递。Worker 通过现有 `REDIS_URL` 的 TCP TLS 连接使用 `akh-development` 或 `akh-production` 前缀，生产者和消费者分别持有 Redis 客户端。Redis 淘汰策略由部署负责人核对。 [连接与保留策略](TDD.md#bullmq-与-upstash-连接)

`pnpm --filter @ai-knowledge-hub/api run test:document-queue:integration --dry-run` 离线验证开发目标与业务队列门禁。获取开发库及开发 Redis 写入授权后，启动根目录 `pnpm dev`，确认 5173 端口的 Web 代理可访问 API，再使用同一验收命令的 `--development` 参数。脚本只读核对 direct 端点迁移校验值，通过 pooled 端点建立独立测试资源。测试用户仅使用短时 Session，通过本地代理查询持久化任务状态。专属随机队列使用测试入口独有的处理器验证领取、投递、同 ID 去重与首次失败重试。测试文档的索引版本保持为空。

关停测试 Dispatcher 和 Worker 后，按确认的 ID 清理数据库记录，销毁专属测试队列并核对残留，比较验收前后的已有业务摘要，最后关闭连接。2026-12-06 已在 Neon Development 与开发 Upstash 通过上述集成验收，七类数据库记录及专属队列键残留均为 0，已有 5 条业务 `pending` 事件保持原状。 [验收记录](../logs/daily/2026-12-06.md#task-8-真实集成验收)

### Task 9 索引验收与启用

- 在根 `.env` 或生产密钥管理中配置 `EMBEDDING_PROVIDER=siliconflow`、`EMBEDDING_BASE_URL=https://api.siliconflow.cn/v1`、`EMBEDDING_API_KEY`、`EMBEDDING_MODEL=BAAI/bge-m3`、`EMBEDDING_DIMENSIONS=1024`。API 与 Worker 使用同一个模型标识和维度。Key 仅在服务端读取。
- `pnpm --filter @ai-knowledge-hub/api run test:document-index:integration --dry-run` 离线核对开发目标与业务门禁。获授权后，先用同一入口的 `--model-preflight` 发送一批两条合成短文本，核对模型、批次结构、1024 维、耗时和已报 Token 用量。
- 用 `--preflight` 只读核对 Neon Development pooled 与 direct、三条历史迁移校验值、pgvector 算子及开发 Upstash 的 TLS PING。确认唯一待应用项为 `20261207000000_add_document_chunks` 后，使用 `--migrate` 复核并通过现有 Prisma 配置执行 `migrate deploy` 和 `migrate status`，检查分块表、约束及业务数据摘要。
- `migrate deploy` 返回成功后，可使用 `--verify-migration` 只读复核四条迁移记录、分块表和 CLI 状态。验收脚本对可识别的瞬时连接错误只重试一次只读检查。
- 用 `--development` 验证第四条迁移、随机队列和三篇合成资料。脚本核对向量、索引提交、两个租约释放、真实检索排序、Top K、模型和用户隔离、旧版本退出、删除与归档。复查同一问题时复用本轮真实查询向量。关停测试 Dispatcher 与 Worker 后复核业务数据摘要及数据库、Redis 测试资源残留。
- 正式启用需要单独授权。确认上述验收、Worker 部署、数据库表结构及 Redis TCP TLS 后，才在相应环境为 API 和 Worker 设置 `DOCUMENT_QUEUE_ENABLED=true`。Worker 在启动 Redis 处理前检查分块列和向量算子。缺少模型配置时 API 与 Web 继续启动，索引与语义搜索显示暂不可用。

2026-12-07 已在批准的开发环境应用 Task 9 新增迁移，并完成 SiliconFlow、pgvector 和独立队列联调。隔离记录与队列键残留均为 0，8 条既有 `pending` 事件通过验收前后摘要比对。API、Web 和 Vite 代理烟测通过，正常 Worker 在业务门禁关闭时退出。 [集中验收记录](../logs/daily/2026-12-07.md#task-9-集中验收)

用户授权在本开发环境启用业务索引，并于 2026-12-07 确认浏览器人工验收全部通过。根配置的业务队列保持开启，API、Web 和独立 Worker 继续运行。8 条积压已结算，2 条当前版本任务成功，6 条由 Dispatcher 以 `TASK_SUPERSEDED` 结束。运维统计按错误码识别实际投递失败，单列上述 6 条 `dead_letter` 结算。配置示例继续以队列关闭为默认。 [最终交付记录](../logs/daily/2026-12-07.md#task-9-最终交付)

Neon Development 的偶发连接超时仍为观察项。Task 9 迁移经历史校验与表结构复核通过。首次状态检查中断时迁移前内存快照丢失，隔离验收前后的完整业务摘要一致，测试资源零残留。 [连接问题记录](../logs/issues/0010-neon-development-connection-timeouts.md)

授权开启开发业务索引时，在根开发环境设置并确认模型配置，启动 `pnpm dev` 和独立的 `pnpm --filter @ai-knowledge-hub/api dev:worker`，然后在 Web 中完成以下验收。

1. 创建一个专用知识库与非敏感 Markdown，保存后查看状态从待索引或索引中变为已索引。保存新版本后，待索引期间旧片段退出检索。
2. 在知识库用自然语言提问，检查片段、相似度和来源文档链接。切换知识库时复查当前页面结果。保留空白文档、空搜索结果、错误提示和名称搜索的检查。
3. 用另一个账户检查知识库隔离。只删除或归档本轮测试资料，再确认它们退出检索。失败重试可使用带有明确索引长度错误的专用文档验证按钮和任务状态，清理浏览器验收期间创建的记录。

### Task 12.3 隔离索引验收方案

1. 在获批的 Development 环境核对 pooled 和 direct 目标、当前完整迁移历史及 Upstash TLS。记录既有业务数据摘要和默认队列计数。为本轮生成 UUID、专用 Redis 前缀和测试记录清单。保存合成 Markdown 后，从任务读取对应 Outbox UUID，并核验归属、文档和版本。
2. 使用 `OutboxStore` 的 `isolated` 模式，传入归属与确切 Outbox UUID 白名单。用相同专属前缀创建真实 BullMQ Queue 和 Worker。以 `DocumentProcessor`、`TaskStore` 和 `createDocumentHandlers` 运行真实索引路径。Embedding 替身仅为测试文档返回确定性的非零 1024 维向量，外部模型调用数应为 0。先等待生产者、消费者就绪，再验证 R1 收发和 R2 同 ID 去重。为 R3 的独立任务注入一次可重试的 Embedding 错误，观察 `queued` 回退、BullMQ 退避和第二次成功。
3. 为 R4 另设隔离事件。使首次 `Queue.add` 成功后模拟确认丢失，并在消费者执行前等待投递租约到期。再次领取时应查到相同 Job ID 并确认 `published`。恢复消费后核对两个租约都已释放，已成功任务的重复消费保持终态及分块原样。
4. 在验收入口包裹 `OutboxStore.claim`、`Queue.add`、处理器入口和 `TaskStore.finish`，用单调时钟记录各段耗时及尝试次数。`finish` 计时从调用开始到事务返回，覆盖连接获取、锁定、写入和提交。始终委托给原 `finish`，使用默认 Worker 的查询超时和默认 Prisma 事务配置。若发生 `P2028`，在异常交回处理器前记录错误码和该次耗时，再核对回滚后的文档、分块和任务状态。最终核对 `ready`、`indexedVersion` 等于当前版本，`DocumentChunk` 的版本、数量、模型和内容与替身输入一致。
5. 停止验收 Dispatcher 并排空 Worker，按清单清理本轮数据库记录和专用 Redis 队列。确认两端零残留后，比对业务数据摘要和默认队列计数。

Task 8 入口适用于队列行为验证，测试文档索引版本为空。Task 9 入口需要真实模型。两个入口保留各自的历史开发验收基线。Task 12.3 的隔离方案已完成 PGlite 回归及真实 Neon Development 和开发 Upstash 验收。 [离线用例](../apps/api/test/worker/outbox-store.test.ts)

#### Task 12.3 验收结果

- **Phase 3.2 完成。** 真实 BullMQ 验证了同归属 Outbox 白名单、投递、消费、同 ID 去重、退避重试及租约恢复。隔离测试资源零残留，业务数据摘要和默认队列计数一致。 [Phase 3.2 记录](../logs/daily/2026-12-09.md#task-123-phase-32-真实-bullmq-隔离集成验收)
- **Phase 4 完成。** 默认 Worker 处理链在专属队列和 UUID 白名单范围内完成真实模型索引、语义搜索和 AiLog 核验。默认 5 秒事务配置下，`TaskStore.finish()` 实测 2,094.7 ms，未发生 `P2028`。使用同一真实 Embedding 模型调用 2 次，共 41 Token。 [Phase 4 记录](../logs/daily/2026-12-09.md#task-123-phase-4-真实模型索引闭环验收)
- **Phase 5 完成。** 用户确认开发环境人工验收 25/25 PASS，涵盖桌面端、移动端和 Network 检查。 [Phase 5 记录](../logs/daily/2026-12-09.md#task-123-phase-5-人工验收)

Task 12.3 功能与开发验收完成，Git 最终交付待执行。生产发布和部署演练继续按对应流程推进。 [最终验收摘要](../logs/daily/2026-12-09.md#task-123-final-acceptance)

## Task 10 RAG 验收

本地开发使用根目录服务端配置 `LLM_PROVIDER=siliconflow`、`LLM_BASE_URL=https://api.siliconflow.cn/v1`、`LLM_MODEL=Qwen/Qwen3.6-27B` 与 `LLM_API_KEY`。LLM 未配置时，对话历史及 Task 9 业务可继续使用。问答还依赖已配置的 Task 9 向量检索能力。测试应先在脱离运行实例的离线副本中执行。

```powershell
pnpm --filter @ai-knowledge-hub/api test:rag:integration --dry-run
```

下列步骤用于在获得授权的开发环境中复现集中验收。

1. `pnpm --filter @ai-knowledge-hub/api test:rag:integration --model-preflight`。只发送一条非敏感控制输入，检查指定模型、JSON 输出及用量。
2. `pnpm --filter @ai-knowledge-hub/api test:rag:integration --preflight`。只读核对已批准的 Neon Development pooled 和 direct、Task 9 迁移历史校验值和 1024 维 pgvector。将已有业务行数和摘要保存至忽略的 `dist/task10-neon-audit/before.json`。归档同名历史快照后才能重新捕获迁移前状态。
3. 确认仅待应用 `20261207010000_add_rag_conversations` 后，对 Development direct 执行 `pnpm --filter @ai-knowledge-hub/api exec prisma migrate deploy --config prisma.config.ts`。运行 `test:rag:integration --post-migration` 校验新增约束、五条迁移历史与迁移前后摘要，再运行 `prisma migrate status --config prisma.config.ts`。
4. `pnpm --filter @ai-knowledge-hub/api test:rag:integration --development`。上限为 4 次 Embedding 和 3 次生成。测试直接为合成 Markdown 创建已发布分块，按事先记录在 `dist/task10-neon-audit/fixture.json` 的 UUID 与归属清理。查证据不足与空库响应、引用、多轮历史、跨用户拒绝，并用模型替身和真库检查发布期间的版本变化与分块清理。运行期间停止正常开发 Worker。首次清理未验证时，使用同一清单运行 `test:rag:integration --cleanup-fixture`，已清零时该入口只读核对摘要和残留。
5. 数据摘要与残留核对通过后，使用 `pnpm dev` 与 `pnpm --filter @ai-knowledge-hub/api dev:worker` 恢复开发服务。打开 `http://localhost:5173` 登录，在知识库文档页面进入「智能问答」。新建对话，针对已索引的合成 Markdown 提问及追问，检查完整回答、引用链接、刷新恢复与重命名。用空库验证固定回复。检查停止、重新提问、归档历史、文档更新后的来源状态和对话软删除。

Task 10 开发阶段验收完成。2026-12-07 的真实模型、Neon Development 迁移、隔离问答和资源清理均通过，开发 API、Web 与 Worker 在集中验收后已恢复。用户确认第 5 步桌面浏览器人工验收全部通过。2026-12-08 最终交付沿用该次真库和真实模型验收记录。 [集中验收记录](../logs/daily/2026-12-07.md#task-10-真实-rag-集中验收) · [最终交付记录](../logs/daily/2026-12-07.md#task-10-最终交付)

## Task 11 流式 RAG 验收

沿用 Task 10 的服务端模型及索引配置。SSE 与非流式接口共用现有三张对话表和迁移。2026-12-08 已通过隔离 HTTP API 验证真实流式问答、主动取消与 Neon Development 持久状态，开发库确认 5 条迁移均已应用。桌面浏览器人工验收覆盖开发同源代理下的完整界面流程。 [集中验收记录](../logs/daily/2026-12-08.md#task-11-真实集中验收)

1. 核对 Neon Development 的现有迁移与服务配置。使用独立测试账号、知识库和合成 Markdown，在已有开发同源代理上验证正常问答、引用、主动停止、断线和刷新后的历史。用第二个测试账号复核归属限制。
2. 验证 SiliconFlow 实际流帧、正常结束标志、首段到达和最终消息。记录模型、耗时及供应商实报 Token 用量。核对生成中的占位正文与引用为空，成功后通过历史接口读回已保存结果，取消后只保留问题和终态。
3. 复核浏览器逐段显示、停止后重提、断线恢复和 Task 10 非流式入口。按本轮资源 ID 清理并核对残留。代理对该 SSE 路由关闭缓冲和压缩，空闲超时大于 15 秒，若有固定请求时限需覆盖完整生成窗口，并验证下游断开能传到 API。 [接口契约](API.md#rag-问答-ssetask-11)

开发 API 与 Web 分别运行在 7001、5173。API 和 Vite 代理的存活、就绪及经代理登录均通过检查。用户确认桌面浏览器人工验收全部通过，Task 11 开发阶段验收完成。生产反代检查保留在发布步骤。 [最终交付](../logs/daily/2026-12-08.md#task-11-最终交付)

## 开发 Redis 真库验收

仓库内的 [开发 Redis 清单](../apps/api/scripts/redis-integration-config.ts) 仅包含 Task 5.4D-R1 只读探针确认的开发端点。Task 5.4D-R3-1 离线复核了根 `.env` 与 API 本地模式的配置。取得 R3-2 独立写入授权后，在本地进程环境中注入该开发实例的 `REDIS_URL`，依次运行 `pnpm --filter @ai-knowledge-hub/api run test:redis --development` 和 `pnpm --filter @ai-knowledge-hub/api run test:redis:faults --development`。第一条失败时停止。URL 必须使用 `rediss://`、清单中的精确主机和显式端口，并包含密码。脚本拒绝生产运行模式、未登记的目标和额外 CLI 参数。

使用仅授权开发实例的测试凭据。脚本核对 TLS 证书、AUTH 和 PING，确认本轮精确键不存在，再以 `SET NX PX` 登记 30 分钟的归属并读取实际 TTL。Lua ACL 函数存在时预检登记和清理权限，生产限流脚本预检本次计数写入。验收使用各自的 UUID 测试命名空间，计数键和临时键具有至多 15 分钟的 TTL。在 `finally` 中按精确归属清理并验证残留为零，随后验证连接关闭。清理或连接释放无法确认时以失败退出，交由维护者处理。普通 `pnpm test` 使用替身。 [Redis 验收待办](../logs/issues/0008-redis-rate-limit-integration.md)

### 登录限流格式切换与回滚

新版与旧版共用账号计数键名。新版可读取旧 Hash，在获准预占时将其转换成 `v2:` 字符串并保留计数、epoch 和 TTL。旧版只支持 Hash，预占和释放都会在遇到 `v2:` 字符串时失败。两版的 IP 数字字符串兼容。Redis `PING` 就绪无法验证账号格式兼容性。 [格式决策](../logs/decisions/0009-upstash-lua-counter-compatibility.md)

**发布切换**

1. 在反代或负载均衡器暂停 `POST /api/v1/auth/login`，确认所有登录入口均已关闭。可由入口在维护期间直接返回 `503`。关闭入口后再开始换版。
2. 保留旧实例运行以排空已接收的登录请求，直至预占、密码校验、释放和响应全部完成。根据入口或实例的在途请求数确认归零。排空超时保持入口关闭并调查。
3. 确认全部旧 API 实例退出，并从路由目标中移除。核对实际实例与不可变产物标识，防止自动扩容或重启重新拉起旧版。
4. 启动并核对新版实例的产物标识与就绪状态。确认旧版实例数为零、全部目标为新版之后，才恢复登录流量。

**回滚到只支持 Hash 的产物**

1. 保持登录入口关闭。排空并停用所有会写入新版账号计数值的实例，记录最后可能写入的时间。不能确认写入已停止时，保持维护状态。
2. 按该环境实际生效过的最大窗口等待自然过期。迁移保留历史 TTL，不能直接按当前默认 15 分钟推算。使用审批范围内的只读检查完整遍历 `akh:{login}:v1:account:*`，对字符串键读取值并统计以 `v2:` 开头的账号计数值，确认数量为零。`v2:` 是值的格式前缀，账号键名保持原样。检查只记录数量和状态。发现仍有新格式值、无 TTL 的键、未知格式或结果无法确认时，禁止恢复旧版登录，保留维护状态或换用已验证支持两种格式的产物。
3. 核对回滚产物还支持目标 Redis 的 Lua 能力。直接依赖 `redis.acl_check_cmd` 的产物无法在缺少该函数的 Upstash 环境恢复登录。仅在兼容检查和目标实例就绪均通过后重开登录入口。

**发布检查自动化方案**

发布平台可将登录入口状态、在途登录数、运行实例的产物标识和路由目标接入发布任务。正向切换在登录入口关闭、在途为零且旧实例和旧路由目标均为零时允许切换。在所有目标均为预期新版并通过就绪后，才执行恢复入口步骤。回滚到只支持 Hash 的产物时，增加新版计数写入已冻结和只读检查中值以 `v2:` 开头的账号键数量为零两项断言。任一指标缺失、超时或不满足时保持入口关闭。当前由发布执行人按上述步骤记录核对，平台自动化尚待接入。

API 启动和创建登录 Redis 客户端时排除 `ioredis:*` 调试命名空间，保留其他应用调试命名空间。Redis 故障排查使用 API 输出的固定错误分类。

## 生产发布与恢复

1. 准备生产 Neon PostgreSQL 17、Upstash Redis、OSS 和 AI 服务配置，核验部署环境能访问各云端服务。
2. 确认备份和迁移兼容性。独立发布任务使用 `DIRECT_URL` 执行 `prisma migrate deploy`，成功后发布应用。
3. 验证 API 存活和就绪、Cookie Session、Worker 测试任务、向量扩展和文件流程。通过生产代理验证问答增量、停止与断连，并确认 Outbox 持续投递、Worker 可排空、Redis 用量受控。
4. 应用异常时按兼容性回退至上一已验证的应用产物。跨登录限流格式版本时执行上文的切换和回滚约束。数据库迁移失败时停止发布，检查迁移状态，并按变更性质修复或恢复备份。
