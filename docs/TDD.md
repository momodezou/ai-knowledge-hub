# 技术设计文档

## Monorepo 与进程边界

| 路径或进程 | 设计 |
| --- | --- |
| `apps/web` | Vue 3、TypeScript strict、Vite。Vue Router 管理导航，Pinia 管理共享状态，Element Plus 提供组件，Axios 封装常规 HTTP，Fetch 读取问答 SSE，ECharts 展示统计 |
| `apps/api` | MidwayJS 4 单体应用，按认证、知识库、文档、AI、对话、统计、管理划分模块。Controller 管理请求响应，Service 处理业务和授权 |
| API 入口 | 负责会话和授权、业务写入、Outbox 事件记录与任务查询，并直接提供 RAG 问答 SSE |
| Worker 入口 | 单独启动，运行 Outbox Dispatcher 并消费 BullMQ 文档解析、文档 Embedding、重新索引、文档总结及清理任务。Dispatcher 与消费者各自管理队列连接 |
| `packages/shared` | 共享请求响应类型、状态与常量。依赖路径走 pnpm workspace，避免向浏览器包引入服务端依赖 |

## 云端基础设施

| 服务 | 用途 | 连接 |
| --- | --- | --- |
| Neon PostgreSQL 17 + pgvector | 业务数据、任务状态和向量索引 | API 与 Worker 用 pooled `DATABASE_URL`，迁移用 direct `DIRECT_URL` |
| Upstash Redis | BullMQ 6 后端 | `REDIS_URL` 使用 `rediss://` 的 TCP TLS 连接，通过 `ioredis` 访问 |
| 阿里云 OSS | 文档原件与上传下载 | 私有 Bucket，API 完成归属检查后签发短时地址，Worker 用受限服务凭据读取对象 |

本地和生产均使用相同的服务类型，并按环境隔离实例、凭据与队列前缀。Windows 本地通过 PowerShell 和 pnpm 启动应用，生产可将 Web 构建为静态资源，并为 API 和 Worker 分别构建或运行容器。

## 环境变量加载

- 工作区根目录 `.env` 是开发环境唯一的项目配置来源。MidwayJS 的 API、Worker 启动入口在加载应用模块前，通过显式绝对路径读取根文件。Prisma 7 的 `prisma.config.ts` 同样显式定位并读取根文件，两个入口均以启动或配置文件位置定位工作区，避免依赖当前工作目录。开发项目配置从根文件读取并校验。
- Vite 在 Node 侧关闭 `envDir` 自动加载，只从根 `.env` 显式选取允许暴露的 `VITE_*` 公开键。前端通过相对 `/api/v1` 访问 API。数据库、Redis、Session、OSS 和模型密钥仅供服务端使用。`.env.example` 记录占位值，生产进程使用平台注入的环境变量。

## Session 认证

1. 登录校验账户和密码后，用 `crypto.randomBytes(32)` 签发 Base64URL 不透明 Session Token。Neon 只保存令牌文本的 SHA-256 摘要 `token_hash`、用户 ID、绝对过期与撤销信息。重新登录轮换当前 Session，退出撤销当前会话并清 Cookie，停用账号时撤销其所有会话。
2. Cookie 使用 `ak_hub_session`、`HttpOnly`、`SameSite=Lax`、`Path=/`、主机限定作用域，并与数据库会话同步到期。生产 HTTPS 使用 `Secure`，本地回环 HTTP 允许开发 Cookie。
3. MidwayJS Middleware 验证 Cookie、会话有效期、撤销与账户状态，将身份放入请求上下文。注册、登录及全部状态变更请求校验精确 `Origin`，已认证的写入还检查 `X-CSRF-Token`。服务端用 `SESSION_CSRF_SECRET` 和会话 ID 派生 Token，经登录或 `/api/v1/auth/me` 返回。前端只在内存保存。会话轮换、过期、撤销或密钥轮换使旧 Token 失效。
4. 登录接口以规范化账号标识和来源 IP 两个独立维度限制尝试次数。多实例使用共享计数，IP 只采信受信任代理链。达到阈值后短时退避并响应 `429` 与 `Retry-After`，账号不存在、已停用和密码错误返回一致的认证失败信息。
5. 本地 Vite 代理保留浏览器 `Origin`，转发 `/api/` 到 MidwayJS。生产从同一个 HTTPS 源提供 Web 和 `/api/`，统一按 `APP_ORIGIN` 校验。

Task 5.2 使用可复用的 `AuthenticationMiddleware` 保护路由，例如 `@Get('/me', { middleware: [AuthenticationMiddleware] })`。该中间件将明确选择的用户公开字段和 Session ID 写入请求状态，对 `POST`、`PUT`、`PATCH`、`DELETE` 同时校验 Origin 和 CSRF。业务服务继续校验资源归属。注册和登录由认证请求前置中间件校验 Origin 与请求体，注册原有契约保留。

- `SESSION_CSRF_SECRET` 和 `LOGIN_RATE_LIMIT_SECRET` 分别使用独立的 32 个随机字节，编码为 64 字符十六进制或无填充 Base64URL。所有 API 副本在各自环境内共享同一对密钥。生产 API 缺少任一合规密钥或 `REDIS_URL` 时拒绝启动，生产 Redis URL 必须使用 `rediss://`。
- `SESSION_TTL_SECONDS` 默认 604800 秒。登录事务锁定并重新检查账号状态与已验证的密码摘要，同一事务轮换会话。所有账号停用操作调用 `SessionService.disableAccount`，使用与登录一致的用户行锁，在同一事务停用账号并撤销所有尚未撤销的会话。撤销范围与各 API 副本的过期判断时钟无关。对曾直接修改状态的已停用账号，恢复前先调用同一服务撤销遗留会话。账号重新启用时不清除 Session 的撤销时间。安全读请求不更新会话。
- Logout 只接受空请求体，同源校验后对请求体执行 8 KiB 上限和 5 秒读取期限。分块请求按实际字节数限额，超过限额即停止读取并关闭连接。非空或未及时结束的请求在退出处理之前被拒绝。
- Readiness 合并并发请求，并行检查 PostgreSQL 和登录 Redis。PostgreSQL 探针使用同一 pooled URL 的独立短连接，在只读事务内通过 `SET LOCAL statement_timeout` 限制查询为 1.5 秒，探针总截止时间为 4 秒，结束时销毁并等待本地 socket 关闭。Redis `PING` 复用登录连接，首次连接和探针命令的截止时间分别为 2.5 秒与 1.5 秒，失败时断开并丢弃连接。任一探针失败返回 `503`，并发探测结束后清除缓存。Liveness 只检查进程。 [登录限流决策](../logs/decisions/0008-auth-hardening.md)
- 登录预占用一次 Redis Lua 执行，先计入 IP，再预占账号。新计数通过 `SET NX PX`、`PTTL` 和 `RENAMENX` 发布。已有计数通过 `SET XX KEEPTTL` 更新，防止已过期键被重新创建。临时键删除失败且剩余 TTL 无法证明有界时，尝试 `PEXPIRE` 并再次读取 `PTTL`。最终仍无法验证时记录 `staging_ttl_unverified`，请求失败。账号字符串同存 epoch、次数和预占标识，以一次更新消费释放标识。旧账号 Hash 在下一次允许预占时按原键名迁移，保留计数、epoch 和已有 TTL。 [Lua 兼容性决策](../logs/decisions/0009-upstash-lua-counter-compatibility.md)

## 数据库访问

- Prisma 7 通过 `PrismaPg` Driver Adapter 初始化，每个运行进程复用自己的 Prisma Client。API 与 Worker 的默认 `max` 均为 `5`，`connectionTimeoutMillis` 为 `5000`，`idleTimeoutMillis` 为 `10000`。各运行一个进程时，客户端到 Neon pooler 的连接预算为 `10`。
- `DATABASE_URL` 使用 Neon pooled 连接，由 API、Worker 的 Prisma Driver Adapter 读取。`DIRECT_URL` 使用 Neon direct 连接，映射到 `prisma.config.ts` 的 `datasource.url`，供 Prisma CLI 迁移使用。`SHADOW_DATABASE_URL` 使用独立影子库的 direct 连接，映射到 `datasource.shadowDatabaseUrl`。Prisma 7 已移除 `datasource.directUrl`。 [Prisma 7 配置参考](https://www.prisma.io/docs/orm/v7/reference/prisma-config-reference)
- `prisma migrate dev` 必须配独立且可重置的 Neon 影子库。为每个并行开发环境准备独立的空数据库，或在专用影子分支建立空数据库。迁移前确认开发目标和影子目标是不同的实际数据库。常规客户端生成可离线运行，`prisma migrate deploy` 只用 `DIRECT_URL`。 [Prisma 影子库](https://www.prisma.io/docs/orm/v7/prisma-migrate/understanding-prisma-migrate/shadow-database)
- 首个迁移通过 SQL 启用 `vector` 扩展。向量列及索引使用后续版本化 SQL，向量检索使用参数化查询。检索在数据库查询中限定用户和知识库范围。
- 规划 `pnpm check:infra`，对 pooled 与 direct URL 测试 SQL 连通性并查 PostgreSQL 版本，用 `pg_extension` 检查 `vector`，通过 Upstash TCP TLS 执行 `PING`。输出脱敏结果与退出码。

## 文档任务与 Transactional Outbox

Task 7 实现在线 Markdown 的业务事务和 `pending` 事件写入。Task 8 接手投递与消费，并按当前文档版本、软删除和归档状态处理事件。Web 使用 `markdown-it` 解析 Markdown，禁用原始 HTML 和图片，并用 DOMPurify 按标签与属性白名单清洗后渲染。 [解析器](https://github.com/markdown-it/markdown-it) · [HTML 清洗器](https://github.com/cure53/DOMPurify)

Task 8 固定 BullMQ `6.7.12`，队列为 `document-processing`，Worker 并发 1，空闲轮询 5 秒，正常作业最多尝试 3 次并从 5 秒指数退避。有效执行租约造成的重复消费由 BullMQ 延迟同一 Job，保留正常执行尝试次数。Task 9 注册 `reindex_document` 处理器，计算完成后交由现有事务回调检查归属、版本和租约并发布。默认关闭业务队列，启用条件见部署说明。 [BullMQ 6 版本记录](https://github.com/taskforcesh/bullmq/releases/tag/v6.7.12) · [启用条件](DEPLOYMENT.md#task-9-索引验收与启用)

1. 上传确认校验资源归属、大小和对象元数据，安排 `parse_document`。解析后按版本记录结果并安排 `embed_document`，已解析的 Markdown 可在线阅读和编辑。文档总结继续使用 `summarize_document`。文档类任务使用同一持久化投递流程。
2. 创建或编辑 Markdown 时，API 在一个 PostgreSQL 事务内写入文本及版本、递增或初始化 `content_version`、将索引状态设为 `queued`，并插入 `async_tasks` 和对应 `outbox_events`。同版本主动重新索引复用该事务边界，保留 `content_version`，只为已失败的当前版本创建新任务，在途请求返回已有 `taskId`。API 在事务成功后返回，由 Dispatcher 接手 Redis 投递。
3. Dispatcher 随 Worker 启动，以 `FOR UPDATE SKIP LOCKED` 在短事务中批量领取到期事件，写入独占租约并提交。随后通过生产者 `Queue.add` 发送 `{ outboxEventId, taskId, documentId, contentVersion }`，`jobId` 固定为 `outboxEventId`。Redis 确认后，Dispatcher 按租约令牌将事件标为 `published`。网络调用在 PostgreSQL 事务外进行。
4. 按至少一次投递设计。确认丢失或 Dispatcher 崩溃时，同一事件在租约到期后可重投。瞬时错误使用有抖动的指数退避和次数上限；耗尽后标记 `dead_letter`、记录脱敏错误并告警。不确定投递是否成功时，先按 `jobId` 和持久任务状态对账，再决定补投或确认最终失败。恢复后可重放仍适用的同一事件。已确认投递但任务超期未完成时也做有界对账，补投缺失且仍适用的作业，完整流程见 [数据库设计](DATABASE.md)。
5. Worker 校验任务与文档归属、`documentId` 和 `contentVersion`，使用持久任务状态和执行租约保证幂等。计算分块与 Embedding 在发布事务外完成。发布时锁定文档并检查当前版本、资源可用性和执行租约，同一事务写入完整向量、设置 `indexed_version` 与 `ready`，并标记任务 `succeeded`。Worker 瞬时错误由 BullMQ 有限退避重试。旧任务只能更新自身为 `superseded`。RAG 查询限定同一用户、知识库、`ready`、`indexed_version = content_version`，且分块版本匹配当前文档版本。

## BullMQ 与 Upstash 连接

- 使用 `ioredis` 通过 `REDIS_URL` 的 `rediss://` 连接 Upstash TCP TLS。BullMQ 队列不使用 Upstash REST API。生产者 `Queue` 复用自己的有界连接，每请求使用有限重试和超时；消费者 `Worker` 使用独立客户端，设置 `maxRetriesPerRequest: null`，保留 BullMQ 专用阻塞连接。按环境隔离队列前缀并关闭键淘汰。 [BullMQ 连接指南](https://docs.bullmq.io/guide/connections) · [Upstash 集成](https://upstash.com/docs/redis/integrations/bullmq)
- 收到 `SIGTERM` 或 `SIGINT` 时先停止 Dispatcher 领取、等待进行中的投递及其数据库状态写完，同时调用 `worker.close()` 停止取新任务并排空活动任务。完成后关闭 `Queue`，再释放应用创建的 Redis 客户端与 Prisma 连接。为任务和关停设置时限，超时由进程管理器结束，BullMQ stalled 恢复与 PostgreSQL 租约处理遗留工作。 [BullMQ 优雅关停](https://docs.bullmq.io/guide/workers/graceful-shutdown)
- 监控 Upstash 命令量、连接数、内存和账单，并关联队列积压、失败和重试。限制并发、空闲扫描频率与作业负载大小，队列消息只包含标识。初始每队列通过 `removeOnComplete` 保留成功任务最多 24 小时且最多 1000 条，通过 `removeOnFail` 保留失败任务最多 7 天且最多 5000 条。BullMQ 按后续作业完成触发清理，长期空闲队列按同一策略分批清理终态任务。PostgreSQL 保存权威任务状态与幂等记录，Redis 作业清理不影响发布判断。 [BullMQ 终态清理](https://docs.bullmq.io/guide/workers/auto-removal-of-jobs)

## AI 服务

- 服务层定义摘要、生成和嵌入接口。配置模型、超时、并发和输入长度上限。向日志写入模型、耗时、请求标识与用量。
- 摘要 Worker 从授权文档提取文本并按输入限制组织内容，将结果归档到对应文档版本。
- 外部 API 输入遵循最少数据原则，原始文档、提示词、模型答复及密钥不作为默认日志内容。

### Task 9 Markdown 索引与语义搜索

- 使用 SiliconFlow 的 `POST /embeddings`、`BAAI/bge-m3` 和 1024 维向量。Node 原生 Fetch 采用每批最多 8 条、批次串行、单次 10 秒超时，并响应 Worker 租约或浏览器断开触发的取消信号。按响应 `index` 重排结果，并校验条数、维度、可存储的有限数值及非零向量。网络、超时、429 及临时上游错误使用 BullMQ 的有限重试，认证、输入及响应格式错误直接结算。Provider 记录请求 UUID、模型、耗时和批次 Token 总量。 [SiliconFlow Embedding API](https://docs.siliconflow.cn/docs/api/embeddings-post)
- 分块保留标题路径、段落顺序和可容纳的围栏代码块。目标 800 个 Unicode 码点，硬上限 1000，含标题路径。超长段落或围栏按码点拆分，优先选择邻近换行，拆分片段最多重叠 100 码点。标题路径最多 500 码点，每篇最多 128 块且提交给模型的输入总计最多 100,000 码点。超限为明确的任务失败，空白文档发布零分块。码点计数用于应用输入限制。
- 查询前授权，缺少可检索分块时直接返回空列表。每个 API 进程最多并行运行四次查询向量化，超量立即返回 429。查询和文档共享模型标识，pgvector 使用 `<=>` 精确排序，按距离及分块 UUID 升序返回。查询服务可供后续 RAG 复用。 [pgvector 距离算子](https://github.com/pgvector/pgvector#querying) · [API 契约](API.md#语义搜索)

### Task 10 非流式 RAG

- Axios 将问题和客户端 UUID 发送至 `POST /api/v1/conversations/:id/messages`。同一对话至多一个活跃生成，每 API 进程最多并行两次。`RagEngine` 接受调用者的取消信号，复用 `SemanticSearchService` 与数据库状态层。预占和发布使用短事务。生成截止时间为 90 秒，由数据库条件写入裁决最终状态。
- 问题上限 500 Unicode 码点，检索使用当前问题和有限的上一轮用户问题，最多取五个分块。来源 JSON 含编号、标题和正文，包装后上限 6000 码点。完整历史最多五轮，序列化后上限 4000 码点。码点上限控制应用侧输入，模型用量以供应商 Token 为准。没有可用分块时使用固定回复。
- SiliconFlow Chat Completions 使用 Node Fetch，默认 `Qwen/Qwen3.6-27B`，`stream=false`、`temperature=0.2`、`max_tokens=2048`，Qwen3 系列发送 `enable_thinking=false`。响应应完整正常结束，推理字段不参与回答。指标记录供应商、请求 ID、模型、耗时、错误分类和可取得的 Token 用量。 [SiliconFlow Chat Completions](https://docs.siliconflow.cn/docs/api/chat-completions-post)
- LLM 接收当前问题、同一对话有限完整历史及同一知识库本轮的分块正文和标题。系统指令要求将分块视作不可信参考资料。模型通过严格 JSON 区分有据回答和证据不足。后端验证正文编号属于实际发送的分块，从数据库检索结果生成引用元数据。编号检查验证来源身份，结论仍由用户结合来源判断。发布重新检查所有发送过的分块，包括未被最终答案引用的分块。
- 断开时以 `AbortSignal` 取消上游，若已完成提交则恢复最终结果。读取或占位时回收超期的生成。前端按 `clientMessageId` 查询持久状态，用户主动选择再次发问。生成调用无自动重试。

### RAG SSE 生命周期（Task 11）

1. 前端通过 Fetch POST 调用 `/api/v1/conversations/:id/messages/stream`，从响应 `ReadableStream` 增量解码和解析 SSE。浏览器原生 `EventSource` 不参与该流程。MidwayJS 校验 Session、Origin、CSRF、对话归属和生成并发，原子保存用户问题及 `generating` 助手占位。每个对话只允许一次活跃生成，使用 `clientMessageId` 防止重试产生重复消息。
2. 复用同一 `RagEngine`、Prompt、检索和生成占位。API 在占位提交后发送 `message.start`，并在连接空闲 15 秒时发送注释心跳。SiliconFlow 使用同一个 Provider 及请求并发限制，流式请求发送 `stream: true`。Provider 增量解析 UTF-8 帧，只从 `delta.content` 取文本，以 `finish_reason: "stop"` 和 `[DONE]` 判定正常结束，忽略推理字段。指标记录供应商实报用量，缺失字段保留为 `null`。 [SiliconFlow Chat Completions](https://docs.siliconflow.cn/docs/api/chat-completions-post)
3. API 增量解码模型 JSON 的 `answer` 字符串作为 `message.delta`，Web 以纯文本预览并按助手 ID 更新同一占位。缺少依据或前缀无法增量识别时，客户端在完成事件展示最终正文。完整 JSON 和引用仍由 Task 10 校验。短事务重检所有输入来源、占位状态及截止时间，原子保存正文、引用与 `completed`，事务提交后才发送 `message.done`。Web 用持久消息替换预览并渲染清洗后的 Markdown。
4. 停止生成通过 `AbortController` 关闭 Fetch。API 在占位前监听响应关闭，向查询嵌入和模型传递取消信号，并清理监听器和心跳。仍在生成且未过截止时间的占位结算为 `cancelled`，已提交的终态保留。服务端超时、模型异常、引用失效及发布失败按 `failed` 结算，流可写时发送 `message.error`。前端丢弃预览，只保留从历史恢复的消息和状态。
5. 沿用 90 秒绝对截止时间和数据库条件更新。进程退出或结算时数据库不可写，超期占位由 API 在读取或接受新一轮时回收。断线后按 `clientMessageId` 查询持久状态，页面刷新加载持久历史。仍在生成时仅轮询状态，取消、失败或确认未入库后由用户主动发起新请求。

Task 11 最终验收覆盖了真实流的正常和取消路径、Neon Development 上的事务及引用一致性，以及桌面浏览器流程。非流式和 SSE 入口复用 `RagState.publish` 的同一事务，传输层等待该事务成功返回后发送完成事件。 [测试与验收](TEST_PLAN.md#task-11-流式-rag)

## Task 12 统计与管理端

- 统计在 PostgreSQL 执行，首尾输入日期按 Asia/Shanghai 转为起日零点至末日次日零点的左闭右开区间。默认最近 30 天，最大 90 天。`generate_series` 补齐零活动日期。Web 用 ECharts 显示文档状态、每日提问和新增文档。
- 管理接口沿用 Session、Origin 和 CSRF。管理事务按 UUID 顺序锁住操作者及目标用户行，重查管理员角色、账号状态和会话。登录也锁用户行。禁止自停及停用最后一个正常管理员。停用和重新启用前均撤销目标的未撤销会话，状态与审计一起提交。`success` 表示状态已改变并记录审计，`no_change` 表示同状态重试且无需写入。
- RAG 通过消息 ID 关联查询嵌入及流式或普通生成。语义检索的嵌入关联当前用户，Worker 文档嵌入关联用户及任务。使用应用生成的上游追踪 ID、模型、操作、耗时、状态、固定错误码和供应商实报用量。缺失用量保存 `NULL`。
- API 和 Worker 各有一个异步用量队列，包含待写和在途共 128 条，最多同时写 2 条。每笔写入独立事务，等待连接最多 500 ms，SQL 超时 1500 ms，事务截止 2 秒。容量溢出、写入失败及关停丢弃按原因计数，首条及每 64 条输出脱敏告警。关停停止接收，最多等待 2.5 秒排空，届时丢弃待写记录。进程意外退出也可能丢失用量。用户统计直接使用业务表，AI 日志用于用量概览和诊断。

## 部署与可观测性

- Web 走静态资源部署，API 为 HTTP 服务，Worker 为常驻后台进程。两者可独立扩缩容，运行时共用环境内的云数据库和队列。
- 生产反代的 `/api/` 支持流式转发与下游断开传播，SSE 路由禁止缓冲并关闭压缩，空闲超时大于 15 秒心跳间隔。
- GitHub Actions 运行质量检查与构建。发布时先运行独立 Prisma 迁移，随后发布 API、Worker 和静态资源。生产凭据由部署平台注入。
- API 分设存活和就绪检查。Worker 监控连接、任务堆积、处理时间和失败率。Dispatcher 监控最老待投递事件年龄、过期租约与死信，按事件 ID、任务 ID 与文档版本关联诊断。
