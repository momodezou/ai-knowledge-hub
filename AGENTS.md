# AI Knowledge Hub 开发规范

## 1. 项目介绍

AI Knowledge Hub 是面向学习资料的智能知识库与学习助手。产品范围包括认证、知识库与文档管理、AI 摘要、基于检索增强生成的问答、对话、统计和管理端。具体范围以 `docs/PRD.md` 为准。

## 2. 技术栈

- 前端使用 Vue 3、TypeScript、Vite、Element Plus、Pinia、Vue Router、Axios 和 ECharts。
- 后端使用 Node.js 24.23.0、MidwayJS 4、TypeScript、Prisma 7 Driver Adapter 和 BullMQ 6。
- 云端使用 Neon PostgreSQL 17 与 pgvector、Upstash Redis TCP TLS、阿里云 OSS。
- 工程使用 pnpm 12.17.0 workspace、Git、GitHub 和 GitHub Actions。Windows 上使用 PowerShell、VS Code 和 Codex。Docker 用于后续生产部署。

## 3. 目录结构

| 位置 | 职责 |
| --- | --- |
| `apps/web` | 浏览器界面、路由、状态与 API 调用 |
| `apps/api` | 单体后端、数据库迁移、HTTP API 及独立 Worker 入口 |
| `packages/shared` | 跨应用共享的类型、常量和可安全在浏览器运行的纯逻辑 |
| `docs` | 产品、技术、数据库、API、开发、测试与部署规范 |
| `logs/daily`、`logs/decisions`、`logs/issues` | 开发记录、决策和问题追踪 |

## 4. 前端编码

- TypeScript 启用 `strict`。Vue 组件使用 Composition API 和 `<script setup lang="ts">`，按页面和业务模块组织。跨页面共享状态由 Pinia 管理，组件临时状态保留在组件内。
- Axios 处理常规 API、会话失效及错误转换。问答使用 Fetch POST 与 `ReadableStream` 解析 SSE，主动停止使用 `AbortController`。断线先查持久状态，禁止自动重发生成请求。表单和异步页面提供加载、空结果及错误状态。Vue Router 的路由守卫用于导航体验，授权由服务端执行。
- 文档归属判断、AI 调用和密钥处理放在服务端。用户资料及模型输出以安全文本或经过清洗的 Markdown 渲染。

## 5. 后端编码

- TypeScript 启用 `strict`。以 MidwayJS 单体按业务模块组织，Controller 负责请求校验与 HTTP 响应，Service 负责业务规则、授权、事务与任务编排。
- API 与 Worker 使用独立启动入口并复用服务层。API 负责请求和问答 SSE。Worker 入口运行 Outbox Dispatcher 和 BullMQ 消费者，处理文档解析、文档 Embedding、重新索引和文档总结。任务携带 `documentId` 与 `contentVersion`，重复投递与执行必须保持幂等。
- 以根 `.env` 作为开发配置的唯一来源。MidwayJS API、Worker 和 Prisma 7 的 `prisma.config.ts` 通过显式路径加载，Vite 仅选取允许公开的 `VITE_*` 键。新增依赖前先检查现有能力，存在必要性时说明替代方案、影响和用途。

## 6. 数据库规范

- Prisma 7 运行时通过 `@prisma/adapter-pg` 和 Neon pooled `DATABASE_URL` 初始化。`prisma.config.ts` 用 `datasource.url` 读取 Neon direct `DIRECT_URL`，用 `datasource.shadowDatabaseUrl` 读取 `SHADOW_DATABASE_URL`。`prisma migrate dev` 必须使用独立可重置的 Neon 影子库。Prisma 7 已移除 `datasource.directUrl`。pgvector 的 `vector` 扩展由可版本化的 SQL 迁移启用。
- Markdown 文本、`content_version`、索引状态、任务和 Outbox 事件必须在同一 PostgreSQL 事务提交。Dispatcher 在事务之外可靠投递，Worker 只可为当前版本原子发布索引。RAG 仅检索已发布的当前版本。
- 用户数据的所有读取与写入必须校验当前用户与记录的归属关系。列表、单条查询、批量写入、文档检索、下载和 Worker 回写均需覆盖归属，管理员例外必须验证角色并记录审计。
- 原生 SQL 使用参数化查询，事务覆盖相关数据库更新。先审查迁移 SQL、兼容性和数据影响，再在开发环境验证。生产迁移由独立发布步骤执行。

## 7. AI 应用开发

- 通过服务层封装摘要、生成和嵌入调用。记录供应商、模型、耗时、使用量和请求标识，采用超时、限流和可观测错误。
- 输入应视为非可信内容。RAG 检索限定用户、知识库及已发布的当前文档版本。模型输出的来源仅引用本次检索到的分块，证据不足时明确提示。SSE 正文与引用提交后才发送 `message.done`。停止或断连时取消上游 LLM，按 `completed`、`cancelled` 或 `failed` 结算。
- 将嵌入模型、维度与索引的距离度量作为明确的版本化设计。变更模型时先设计重算与切换流程。

## 8. 安全规范

- API 密钥、访问令牌和连接串不得写入源码、提交、文档示例或日志。示例文件仅放占位符，本地使用忽略的 `.env`，生产使用部署平台的密钥管理。
- 认证只使用 `HttpOnly` Cookie 和服务端 Session。登录用 `crypto.randomBytes(32)` 签发随机令牌，数据库仅保存 `token_hash`。Middleware 检查绝对过期、撤销及账号状态。退出撤销当前会话并清 Cookie，停用账号撤销其全部会话。Cookie 采用 `SameSite=Lax`、`Path=/` 和主机限定，生产使用 `Secure`。
- 修改状态的浏览器请求校验 `Origin`，已认证的写请求同时校验会话绑定的 `X-CSRF-Token`。旧 Token 随会话轮换、过期、撤销或服务端密钥轮换失效。登录对账号标识和可信来源 IP 限制尝试次数。开发通过 Vite 转发 `/api/`，生产从前端同一 HTTPS 源访问 API。详细约定见 [API 设计](docs/API.md)。
- 权限默认收紧。校验上传类型与大小，OSS 使用私有对象和短时签名 URL。生成上传或下载地址前核对登录态与资源归属。
- Queue 和 Worker 通过各自的 `rediss://` TCP TLS 连接使用 Upstash，生产者采用有限重试，Worker 使用 `maxRetriesPerRequest: null`。关停先停止领取和消费，再排空并释放连接。数据库和 Redis 检查输出状态及脱敏错误。

## 9. Git Commit 规范

- 提交采用 Conventional Commits，格式为 `<type>(<scope>): <summary>`，例如 `docs(deployment): document Neon migrations`。
- 单次提交聚焦一个变更。提交前核查变更范围、敏感文件和相关测试结果。按用户授权执行提交或推送。

## 10. 测试规范

- 业务规则、权限和错误转换优先通过单元测试覆盖。数据库归属、迁移、队列与文件流程通过集成测试覆盖，核心用户旅程通过 E2E 验证。
- 测试数据使用独立环境。单元测试注入外部服务替身。完成变更后运行对应检查，报告通过项、失败项及受环境限制的验证。
- 根脚本 `dev`、`build`、`test` 随子包接入。`typecheck`、`lint` 和 `check:infra` 在相关实现可用时接入，阶段见 [开发计划](docs/DEVELOPMENT_PLAN.md)。

## 11. 开发工作流程

1. 修改前查看当前目录、相关文档、现有实现和 Git 状态，确认任务范围。
2. 沿用既定技术栈和架构。发现需要变更时先说明原因、影响和建议，取得确认后实施。
3. 在执行数据库迁移、修改云资源、发布生产、删除数据等重要操作前向用户说明目标与影响。
4. 实现后检查代码与文档一致性并执行相应测试，汇报实际变更、验证结果和待确认项。

## 12. 开发日志维护

- Codex 每完成一个开发任务，都必须在最终报告前更新 `logs/daily`。记录任务编号、实际产出、验证结果和待办，注明哪些内容仅有设计、哪些已实现、哪些已测试、哪些仍待审核。当日有日志时更新同一文件，历史补录使用可确认的日期或 Day 编号。
- 新增或变更架构决策时维护 `logs/decisions`，写明背景、决策、影响和状态。发现问题、定位原因或变更处理状态时维护 `logs/issues`，写明现象、状态、处理记录和待办。已有记录优先原处更新。
- 最终报告必须列出本次新增或更新的日志文件。日志使用可核验的来源，敏感运行信息须脱敏，凭据、完整连接串和用户私有数据禁止入日志。命名、状态和索引见 [开发日志说明](logs/README.md)。
