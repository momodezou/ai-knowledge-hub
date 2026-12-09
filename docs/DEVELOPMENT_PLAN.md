# AI Knowledge Hub MVP 开发计划与收尾状态

| 天数 | 目标 | 交付与验收 |
| --- | --- | --- |
| Day 1 | 初始化 Monorepo 与技术基线 | Task 1 建立骨架和记录。Task 1.1 统一项目设计，Task 1.2 明确 Outbox、独立影子库、队列、SSE 和 Session 最终约束 |
| Day 2 | 初始化 Vue、MidwayJS、shared 与独立 Worker 入口 | 接入 TypeScript strict，补齐 `dev`、`build`、`test` 的子包实现，接入 `typecheck` 和 `lint`。配置 Vite API 代理，API 提供健康接口 |
| Day 3 | 接入开发环境基础设施 | 配置 Neon pooled/direct 和独立影子数据库，接入 Prisma 7 Adapter 与 Upstash TCP TLS。验证迁移、User 和 Session 的真实数据库 CRUD 与约束，以及 `check:infra`。验证 Queue 生产者、Worker 消费和连接释放；不接入 OSS |
| Day 4 | 实现账号与会话 | 完成 Cookie Session、过期和撤销、Origin 与 CSRF 生命周期、按账号及来源 IP 的登录防暴力限制 |
| Day 5 | 实现知识库管理 | 创建、编辑、列表及归档操作可用，两用户的数据范围测试通过 |
| Day 6 | 实现 Markdown 文档管理 | 在线创建和编辑按事务写入文本、版本、索引状态、任务及 Outbox，验证冲突与回滚。当前 MVP 仅支持 Markdown |
| Day 7 | 实现 Dispatcher 和 Markdown 索引 Worker | Dispatcher 领取、投递、重试和对账。Worker 处理 Markdown 分块与向量索引，验证发布确认丢失、过期租约、死信、版本隔离和消费幂等 |
| Day 8 | 实现分块、Embedding、重新索引与向量检索 | 选择模型和维度，验证 Worker 原子发布当前版本、失败重试、RAG 版本与归属过滤、旧任务隔离 |
| Day 9 | AI 摘要范围取消 | AI 文档摘要不纳入当前 MVP；不实现摘要任务、接口、页面或相关数据模型 |
| Day 10 | Task 10 非流式 RAG 与对话（已完成） | 对话管理和历史、硅基流动生成、当前版本检索、引用原子发布与取消恢复 |
| Day 11 | Task 11 接入 RAG SSE（已完成） | 支持增量回答、主动停止及断线恢复。复用 Task 10 的核心状态和原子发布 |
| Day 12 | Task 12 统计与管理端及 Task 12.3 最终验收 | 已验证开发库迁移、统计、账号启停、审计和 AI 用量。隔离 BullMQ、默认 Worker 真实模型索引闭环及浏览器人工验收均通过。Task 12.3 已提交并推送，交付提交为 `1939cc1` |
| Day 13 | 联调与回归测试 | 自动化回归及生产构建浏览器 E2E 已通过并进入当前 `main`。后续代码复核记录 3 项 Medium、2 项 Low，修复或明确接受前不标记为最终 PASS |
| Day 14 | 生产部署准备（暂停） | 只读部署适配检查已完成。按当前决定暂停生产部署：不购买资源、不配置生产服务器或域名、不执行生产迁移、HTTPS、反向代理和发布演练 |
| Day 15 | 本地开发环境验收与项目收尾 | 完成 README、PRD、开发计划和环境变量说明核对，处理最终代码复核事项，执行本地 Web/API/Worker 全链路验收及 Git 最终交付；不进行生产发布 |

当前 MVP 范围：在线 Markdown 文档、BullMQ 异步索引、Embedding/pgvector、语义搜索、RAG/SSE、个人统计和管理员功能。PDF/TXT 上传解析、OSS/对象存储和 AI 文档摘要已从项目范围移除。生产环境部署与公网发布暂停。

本计划保留历史阶段记录；如历史章节中的待办与本节当前范围冲突，以本节和顶部总表为准。每个仍在执行的阶段完成后记录进展。架构决定写入 `logs/decisions`，影响后续进度的问题写入 `logs/issues`。

## Day 4 注册基础进度

| 阶段 | 状态 | 交付 |
| --- | --- | --- |
| Task 5.1A | 方案已完成 | 核对既有认证设计、数据模型与注册范围 |
| Task 5.1B-1 | 已实现并验证 | 注册输入校验、Origin 校验基础、统一业务错误和离线回归测试 |
| Task 5.1C（合并原 5.1B-2 与 5.1B-3） | 已实现 | 注册路由、8 KiB 专用解析、Argon2id、常见弱密码拒绝、有限哈希队列、Prisma 用户创建及并发冲突处理 |
| Task 5.1D Recovery | Neon development 真库验收已通过 | 按已确认 User ID 清理并复查，验证普通注册、密码校验、并发冲突及零 Session |
| Task 5.2 | 已实现并离线验证 | 登录、Session 轮换、Cookie、CSRF、当前用户、退出和 Redis 限流。登录与 Session 的 Neon 联合验收待单独授权 |
| Task 5.2R | 已实现并离线验证 | PostgreSQL 与 Redis 双就绪探针、停用账号的原子化会话撤销、Logout 体积与时限、独立限流密钥。开发 Redis 验收见 R3，可信生产代理待独立验收 |
| Task 5.2R-Fix | 离线验证通过，待独立 Code Review | 探针超时回收与恢复、停用时撤销全部未撤销会话、Redis 开发目标审批与精确清理、Logout 资源验证和密钥协调轮换。真实基础设施验收待独立授权 |
| Task 5.3 | 前端认证已实现，待人工审核 | 登录、注册、工作区、会话恢复、CSRF、限流提示与站内返回。知识库模块留待 Task 6，真实基础设施验收独立进行 |
| Task 5.4A | 已实现并离线验证，待人工审核 | 使用原生 `BroadcastChannel` 同步登录、退出和 Session 轮换，接收方通过 `/auth/me` 更新用户和 CSRF Token，覆盖网络异常、通道不可用及请求竞争 |
| Task 5.4B | 自动化验证通过，待人工审核 | 补齐登录和注册的重复提交、禁用状态、失败后重试及 `Retry-After` 倒计时边界测试 |
| Task 5.4D-R2 | 已实现并离线验证 | 兼容缺少 ACL Lua 函数的 Redis，计数创建时设置 TTL，保留旧窗口并防止重复释放。开发 Redis 验收见 R3 |
| Task 5.4D-R2-FIX | 整改已纳入后续复审 | 明确格式切换和回滚检查，修复 ACL 归因、调试输出与故障测试证据。发布自动化留待部署阶段 |
| Task 5.4D-R2-FIX2 | 已通过第三轮独立审核 | 临时键删除失败后的 TTL 补偿、二次核验及固定错误分类，修正回滚对新版账号值的统计。开发 Redis 验收见 R3 |
| Task 5.4D-R3-1 | 离线预检完成 | 核对已确认的开发目标和 TLS 白名单，完善验收脚本的 AUTH、测试键 TTL、零残留、连接释放及补偿故障验证 |
| Task 5.4D-R3-2 | 开发 Redis 验收通过 | 在独立写入授权下执行正常与故障用例。两个入口分别确认 0 个测试键残留，连接均已释放 |
| Task 5 最终交付 | 阶段验收完成 | 认证流程、多标签页同步、表单重复提交防护和 Redis 限流已纳入交付。R3 全量回归与生产构建结果见开发日志 |

以下多副本流量排空、格式切换与回滚演练、可信生产代理与客户端 IP 核验、发布门禁自动化和公网注册分布式限流均属于生产部署待办。由于生产部署已暂停，这些事项暂不执行；恢复生产部署前再统一评估。开发环境集成测试按实际需要单独安排。 [发布流程](DEPLOYMENT.md#登录限流格式切换与回滚) · [生产代理](../logs/issues/0009-trusted-proxy-rollout.md) · [开发日志](../logs/daily/2026-12-05.md#task-5-最终交付)

仓库已维护小型常见弱密码列表。扩大泄露密码覆盖前需评估名单来源及更新方式。公网开放注册前需完成分布式注册限流设计与验证。

## Day 5 知识库管理

| 阶段 | 状态 | 交付 |
| --- | --- | --- |
| Task 6 知识库管理 | 阶段验收完成 | API 247 项、Web 49 项自动化测试及类型检查和生产构建通过。Neon development 迁移、真实 HTTP 双用户隔离与零残留清理通过。用户于 2026-12-06 确认桌面与移动浏览器人工验收全部通过 |

验收期间 PostgreSQL 就绪探针出现一次连接超时，代理就绪检查重试后恢复，保留为运行观察项。 [数据库迁移](DATABASE.md#task-6-知识库迁移) · [测试计划](TEST_PLAN.md#task-6-知识库管理) · [最终交付记录](../logs/daily/2026-12-06.md#task-6-最终交付)

## Day 6 文档管理与 Markdown 编辑

| 阶段 | 状态 | 交付 |
| --- | --- | --- |
| Task 7 Markdown 文档管理 | 阶段验收完成 | API 255 项、Web 54 项自动化测试、TypeScript 检查与生产构建通过。Neon Development 迁移、真实业务、双用户隔离、事务回滚、并发保存、归档互斥及零残留清理通过。用户于 2026-12-06 确认浏览器人工验收全部通过 |
| Task 8 BullMQ 与 Outbox | 阶段验收完成 | 离线检查、Neon Development 与开发 Upstash 真实集成均通过。用户于 2026-12-06 确认浏览器人工验收全部通过。测试资源零残留，已有业务数据与 5 条 `pending` 事件保持原状 |
| PDF/TXT 上传与 OSS | 不纳入当前 MVP | 不实现文件上传、解析、对象存储或授权下载 |

PostgreSQL 就绪检查偶发超时继续作为运行观察项。 [API 契约](API.md#文档管理与-markdown-编辑) · [数据库迁移](DATABASE.md#task-7-文档与-markdown-迁移) · [测试计划](TEST_PLAN.md#task-7-文档管理与-markdown-编辑) · [最终交付记录](../logs/daily/2026-12-06.md#task-7-最终交付)

## Day 8 文档向量与语义搜索

Task 9 阶段验收完成。API 289 项、Web 60 项自动化测试、类型检查和生产构建通过。Neon Development 已应用唯一新增迁移，SiliconFlow `BAAI/bge-m3` 的 1024 维向量与 pgvector 检索通过验证，三类查询均命中正确首位，隔离测试资源零残留。

开发业务队列已授权启用。原有 8 条积压中，2 条成功发布索引，6 条按 `TASK_SUPERSEDED` 结算。用户于 2026-12-07 确认浏览器人工验收全部通过。Neon Development 偶发连接超时继续观察。迁移前内存快照丢失，完整业务摘要比对覆盖隔离验收前后。 [最终交付记录](../logs/daily/2026-12-07.md#task-9-最终交付)

## Task 10 非流式 RAG 与对话

Task 10 已完成。对话管理、持久问答历史、来源元数据和生成状态恢复已接入。检索复用 Task 9 的 Embedding Provider 和 `SemanticSearchService`，独立的 ChatCompletion Provider 负责生成，版本变更会拒绝失效上下文的发布。Neon Development 迁移、真实模型问答、引用、多轮历史、数据隔离及资源清理均通过集中验收，用户确认桌面浏览器人工验收全部通过。 [最终交付记录](../logs/daily/2026-12-07.md#task-10-最终交付)

## Task 11 流式 RAG

Task 11 最终验收完成。SiliconFlow 流式 Provider、SSE 生成接口和前端实时预览已交付。两种问答共用并发限制、检索、引用校验和发布事务。离线自动化、真实 SiliconFlow 流式问答、Neon Development 持久化和用户确认的桌面浏览器人工验收均通过。 [测试计划](TEST_PLAN.md#task-11-流式-rag) · [最终交付](../logs/daily/2026-12-08.md#task-11-最终交付)

## Task 12.3 最终验收

| 阶段 | 状态 | 验收结果 |
| --- | --- | --- |
| Phase 3.2 隔离 BullMQ | 完成 | 在 Neon Development 与开发 Upstash 验证 Outbox 白名单、同 ID 去重、失败重试、租约恢复及零残留 |
| Phase 4 真实模型索引闭环 | 完成 | 默认 Worker 处理链在隔离范围内完成真实索引和语义搜索。默认 5 秒事务上限下，`TaskStore.finish()` 耗时 2,094.7 ms，未发生 `P2028` |
| Phase 5 人工验收 | 完成 | 用户确认登录与 Session、知识库与文档、Worker 与索引、AI 功能、统计与管理及兼容性共 25/25 PASS |

Task 12.3 功能与验收完成，Git 交付提交为 `1939cc1`。当前仓库 `main` 基线为 `3489e04`。PDF/TXT 上传解析、OSS/对象存储和 AI 文档摘要已从当前项目范围移除；生产部署与发布演练按用户决定暂停。 [最终验收记录](../logs/daily/2026-12-09.md#task-123-final-acceptance)

## Task 13 联调与回归测试

在同一回归阶段验证双用户权限、Markdown 到索引及检索、Worker 租约和重试、输入边界、SSE 对话和管理员权限。API 使用回环 HTTP、PGlite 和确定性模型，浏览器入口使用生产构建及本机 Chromium。真实服务联调沿用 Task 12.3 的独立验收范围。后续代码复核发现 3 项 Medium 和 2 项 Low，仍需修复或由项目负责人明确接受。 [测试入口](TEST_PLAN.md#task-13-联调与回归测试) · [执行记录](../logs/daily/2026-12-09.md#task-13-联调与回归测试)

## 根目录脚本规划

| 脚本 | 当前状态 | 接入阶段与用途 |
| --- | --- | --- |
| `dev` | 已接入 | 并行启动 Web 和 API，Worker 通过独立的 `dev:worker` 启动 |
| `build` | 已接入 | 构建 API、Worker 和 Web |
| `test` | 已接入 | 执行各工作区离线测试 |
| `typecheck` | 已接入 API、Web 子包 | 通过 `pnpm -r run --if-present typecheck` 检查。Worker 入口可单独使用 `tsconfig.worker.json` 检查 |
| `lint` | 规划 | Day 2 接入工作区静态规则检查 |
| `check:infra` | 规划 | Day 3 验证 Neon pooled/direct、PostgreSQL 17、pgvector 和 Redis PING |

## Neon 数据库集成验证

初始迁移应用后，通过 `pnpm --filter @ai-knowledge-hub/api test:db` 显式运行 User 和 Session 集成检查。脚本只接受已核验的 Neon `development` pooled 端点和数据库，使用独立的测试记录验证 CRUD、唯一约束和外键，并在结束时核对残留记录。普通 `pnpm test` 保持离线。

获得真实写入授权后，通过 `pnpm --filter @ai-knowledge-hub/api run test:db:registration --development` 单独验证注册。入口检查 Neon development 的 pooled/direct 目标及 API 实际连接配置。通过 HTTP 创建随机测试账号、回查 PHC 并验证并发重复注册。清理范围由 Prisma 创建成功后记录的 User ID 限定，按原 ID 复查残留。 [验收证据](../logs/daily/2026-12-04.md#task-51d-recovery-注册清理修复与真库验收)
