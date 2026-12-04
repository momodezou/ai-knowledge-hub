# 15 天开发计划

| 天数 | 目标 | 交付与验收 |
| --- | --- | --- |
| Day 1 | 初始化 Monorepo 与技术基线 | Task 1 建立骨架和记录。Task 1.1 统一项目设计，Task 1.2 明确 Outbox、独立影子库、队列、SSE 和 Session 最终约束 |
| Day 2 | 初始化 Vue、MidwayJS、shared 与独立 Worker 入口 | 接入 TypeScript strict，补齐 `dev`、`build`、`test` 的子包实现，接入 `typecheck` 和 `lint`。配置 Vite API 代理，API 提供健康接口 |
| Day 3 | 接入云端基础设施 | 配置 Neon pooled/direct 和独立影子数据库，接入 Prisma 7 Adapter、Upstash TCP TLS 与 OSS。验证迁移、User 和 Session 的真实数据库 CRUD 与约束，以及 `check:infra`。验证生产者 Queue、消费 Worker 和连接释放 |
| Day 4 | 实现账号与会话 | 完成 Cookie Session、过期和撤销、Origin 与 CSRF 生命周期、按账号及来源 IP 的登录防暴力限制 |
| Day 5 | 实现知识库管理 | 创建、编辑、列表及归档操作可用，两用户的数据范围测试通过 |
| Day 6 | 实现文档、OSS 上传与 Markdown 编辑 | 完成签名上传及下载授权，在线创建和编辑按事务写入文本、版本、索引状态、任务及 Outbox，验证冲突与回滚 |
| Day 7 | 实现 Dispatcher 和文件解析 | Dispatcher 领取、投递、重试和对账。Worker 解析 PDF、TXT 和 Markdown，验证发布确认丢失、过期租约、死信和消费幂等 |
| Day 8 | 实现分块、Embedding、重新索引与向量检索 | 选择模型和维度，验证 Worker 原子发布当前版本、失败重试、RAG 版本与归属过滤、旧任务隔离 |
| Day 9 | 实现 AI 摘要 | 支持摘要生成、查看、失败提示和重试，记录模型用量 |
| Day 10 | 实现 RAG 问答 SSE | 接入 Fetch POST、`ReadableStream` 和心跳，验证提交后发送 `message.done`、取消上游 LLM、断线对账和显式重试 |
| Day 11 | 完善对话和文档组织 | 支持对话列表、重命名、删除和历史回看，支持文档标签及筛选 |
| Day 12 | 实现统计与管理端 | 用户数据图表、系统摘要、账号启停和审计可用，管理权限测试通过 |
| Day 13 | 联调与回归测试 | 完成跨用户、异步重试、输入异常与核心 E2E，核验错误与日志脱敏 |
| Day 14 | 构建与发布演练 | 在隔离环境验证容器、迁移、同源 HTTPS、SSE 无缓冲、Worker 排空与 Outbox 恢复、Redis 用量和保留策略 |
| Day 15 | 全链路验收与交付 | 验收主流程和发布演练，整理运行手册、已知问题与交付记录，正式发布按确认执行 |

每个阶段完成后执行对应测试并记录进展。架构决定写入 `logs/decisions`，影响后续进度的问题写入 `logs/issues`。

## Day 4 注册基础进度

| 阶段 | 状态 | 交付 |
| --- | --- | --- |
| Task 5.1A | 方案已完成 | 核对既有认证设计、数据模型与注册范围 |
| Task 5.1B-1 | 已实现并验证 | 注册输入校验、Origin 校验基础、统一业务错误和离线回归测试 |
| Task 5.1C（合并原 5.1B-2 与 5.1B-3） | 已实现 | 注册路由、8 KiB 专用解析、Argon2id、常见弱密码拒绝、有限哈希队列、Prisma 用户创建及并发冲突处理 |
| Task 5.1D Recovery | Neon development 真库验收已通过 | 按已确认 User ID 清理并复查，验证普通注册、密码校验、并发冲突及零 Session |
| Task 5.2 | 已实现并离线验证 | 登录、Session 轮换、Cookie、CSRF、当前用户、退出和 Redis 限流。登录与 Session 真库验收待单独授权 |
| Task 5.2R | 已实现并离线验证 | PostgreSQL 与 Redis 双就绪探针、停用账号的原子化会话撤销、Logout 体积与时限、独立限流密钥。真实 Redis 与可信代理待独立验收 |
| Task 5.2R-Fix | 离线验证通过，待独立 Code Review | 探针超时回收与恢复、停用时撤销全部未撤销会话、Redis 开发目标审批与精确清理、Logout 资源验证和密钥协调轮换。真实基础设施验收待独立授权 |
| Task 5.3 | 前端认证已实现，待人工审核 | 登录、注册、工作区、会话恢复、CSRF、限流提示与站内返回。知识库模块留待 Task 6，真实基础设施验收独立进行 |

仓库已维护小型常见弱密码列表。扩大泄露密码覆盖前需评估名单来源及更新方式。公网开放注册前需完成分布式注册限流设计与验证。

## 根目录脚本规划

| 脚本 | 当前状态 | 接入阶段与用途 |
| --- | --- | --- |
| `dev` | 根脚本已声明，等待应用接入 | Day 2 并行启动 Web、API 和 Worker 的开发入口 |
| `build` | 根脚本已声明，等待应用接入 | Day 2 构建各工作区产物 |
| `test` | 根脚本已声明，等待各子包接入 | Day 2 接入测试命令，随功能阶段增加用例 |
| `typecheck` | 规划 | Day 2 接入各 TypeScript 子包的类型检查 |
| `lint` | 规划 | Day 2 接入工作区静态规则检查 |
| `check:infra` | 规划 | Day 3 验证 Neon pooled/direct、PostgreSQL 17、pgvector 和 Redis PING |

## Neon 数据库集成验证

初始迁移应用后，通过 `pnpm --filter @ai-knowledge-hub/api test:db` 显式运行 User 和 Session 集成检查。脚本只接受已核验的 Neon `development` pooled 端点和数据库，使用独立的测试记录验证 CRUD、唯一约束和外键，并在结束时核对残留记录。普通 `pnpm test` 保持离线。

获得真实写入授权后，通过 `pnpm --filter @ai-knowledge-hub/api run test:db:registration --development` 单独验证注册。入口检查 Neon development 的 pooled/direct 目标及 API 实际连接配置。通过 HTTP 创建随机测试账号、回查 PHC 并验证并发重复注册。清理范围由 Prisma 创建成功后记录的 User ID 限定，按原 ID 复查残留。 [验收证据](../logs/daily/2026-12-04.md#task-51d-recovery-注册清理修复与真库验收)
