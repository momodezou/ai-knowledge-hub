# 数据库设计

## 约定

使用 Neon PostgreSQL 17，Prisma 7 管理常规模型和迁移，pgvector 管理文档向量。实体主键采用 UUID，时间字段使用 `timestamptz` 并统一存储 UTC。下表为设计，随应用阶段实现。

| 实体 | 核心字段 | 关系与约束 |
| --- | --- | --- |
| `users` | `id`, `email`, `password_hash`, `role`, `status`, `created_at`, `updated_at` | 规范化邮箱唯一，角色为 `user` 或 `admin`，账号状态为 `active` 或 `disabled` |
| `sessions` | `id`, `user_id`, `token_hash`, `created_at`, `expires_at`, `revoked_at` | 会话属于用户。`token_hash` 唯一，配合用户和过期时间索引。原始令牌仅由 Cookie 携带 |
| `knowledge_bases` | `id`, `owner_id`, `name`, `description`, `archived_at`, `created_at`, `updated_at` | `owner_id` 关联用户。组合索引为 `(owner_id, updated_at DESC, id DESC)`，支持稳定分页 |
| `documents` | `id`, `knowledge_base_id`, `owner_id`, `source_type`, `object_key`, `file_name`, `mime_type`, `size_bytes`, `content_version`, `indexed_version`, `status`, `error_code`, `deleted_at`, `created_at`, `updated_at` | `source_type` 为 `upload` 或 `markdown_editor`。上传原件对象键唯一，在线创建可为空。`indexed_version` 为空或不大于 `content_version`。所属知识库与文档的 `owner_id` 一致 |
| `document_markdown_versions` | `document_id`, `content_version`, `content`, `created_at` | 复合主键 `(document_id, content_version)`。在线创建或编辑在保存时写入当前版本，上传 Markdown 的首版文本由解析任务写入。文本与索引分开存储 |
| `document_chunks` | `id`, `document_id`, `content_version`, `position`, `content`, `page_number`, `token_count`, `embedding`, `embedding_model` | 属于文档，`(document_id, content_version, position)` 唯一。检索时限制文档归属、状态与当前版本 |
| `document_summaries` | `id`, `document_id`, `content_version`, `model`, `content`, `created_at` | 按文档版本保存摘要。用户通过所属文档访问 |
| `conversations` | `id`, `owner_id`, `knowledge_base_id`, `title`, `auto_title`, `deleted_at`, `created_at`, `updated_at` | 复合外键关联同一用户的知识库。按所有者、知识库、删除状态、更新时间及 ID 查询 |
| `messages` | `id`, `conversation_id`, `role`, `content`, `status`, `client_message_id`, `reply_to_message_id`, `generation_deadline_at`, `finished_at`, `error_code`, `created_at` | 用户消息创建时为 `completed`，其 `client_message_id` 在对话内唯一。助手消息关联同对话内的用户消息，从 `generating` 进入 `completed`、`cancelled` 或 `failed`。同一对话至多一条 `generating`。按 `conversation_id`, `created_at`, `id` 稳定分页 |
| `message_citations` | `id`, `message_id`, `source_number`, `chunk_id`, `source_document_id`, `source_content_version`, `source_title`, `page_number`, `position` | 随已完成的助手消息原子写入。来源编号在消息内唯一。分块清理可将 `chunk_id` 置空，保留版本与展示元数据。旧版本或已删除来源在历史中标明 |
| `tags` | `id`, `owner_id`, `name`, `normalized_name` | `(owner_id, normalized_name)` 唯一 |
| `document_tags` | `document_id`, `tag_id`, `owner_id` | 文档与标签的多对多映射，复合约束确保同属一个用户 |
| `async_tasks` | `id`, `owner_id`, `type`, `resource_id`, `resource_version`, `status`, `run_token`, `run_lease_expires_at`, `error_code`, `created_at`, `updated_at` | 保存业务任务状态。索引任务按文档、内容版本和任务类型限制最多一个 `queued` 或 `running` 任务。执行租约用于校验写入者 |
| `outbox_events` | `id`, `task_id`, `event_type`, `document_id`, `content_version`, `state`, `attempt_count`, `next_attempt_at`, `lease_token`, `lease_expires_at`, `published_at`, `last_error_code`, `created_at`, `updated_at` | 每个任务一条事件，`task_id` 唯一。事件 ID 用作 BullMQ `jobId`。按状态和下次尝试时间索引待投递事件，并按租约到期时间索引可恢复事件 |
| `ai_logs` | `id`, `user_id`, `request_id`, `task_id`, `message_id`, `model`, `operation`, `duration_ms`, `input_tokens`, `output_tokens`, `total_tokens`, `status`, `error_code`, `created_at` | 记录用量和诊断元数据。请求 ID 为应用生成的上游调用追踪 ID。BullMQ 作业可关联 `task_id`，问答可关联 `message_id` |
| `audit_logs` | `id`, `actor_id`, `action`, `target_type`, `target_id`, `result`, `created_at` | 记录管理操作，按时间和操作者查询 |

## 生命周期与访问控制

- 文档状态为 `pending_upload`、`queued`、`processing`、`ready` 或 `failed`。删除通过 `deleted_at` 立即屏蔽访问，再异步清理 OSS 对象、分块和摘要。
- 任务状态为 `queued`、`running`、`succeeded`、`failed` 或 `superseded`。Outbox 单独记录投递状态。Worker 按任务 ID、资源版本和执行租约更新，过时索引任务只将自身标为 `superseded`。
- 所有用户查询在 Service 层以当前用户限定数据范围。跨表数据结合外键和复合约束防止错误关联。管理访问验证角色并写入审计记录。
- RAG 在查询内限定当前用户、指定知识库、未归档且未删除的可用资源，并同时要求 `documents.status = 'ready'`、`documents.indexed_version = documents.content_version` 和 `document_chunks.content_version = documents.content_version`。引用访问同样校验归属。

## Task 6 知识库迁移

`knowledge_bases` 使用 UUID 主键，`owner_id` 引用 `users.id`，删除用户时由外键限制，主键更新时级联。Prisma 在创建时生成 UUID，API 将时间序列化为 UTC。`created_at` 和 `archived_at` 使用 `timestamptz(6)`，分页使用的 `updated_at` 固定为 `timestamptz(3)`，与 JavaScript 日期和游标的毫秒精度一致。名称为 `varchar(100)`，简介为可空的 `varchar(500)`。归档通过第一次填充 `archived_at` 保留历史记录。

迁移 `20261205000000_add_knowledge_bases` 从基线和当前 Prisma 模型离线生成。SQL 在一个事务内创建该表、组合索引和归属外键。2026-12-05 经授权在 Neon development 核对 pooled、direct 和历史后，使用现有 Prisma 配置执行 `migrate deploy`。迁移状态为最新，新表、约束和索引已核验，`users` 与 `sessions` 的列、约束及索引与迁移前一致。生产迁移沿用独立发布流程。 [迁移 SQL](../apps/api/prisma/migrations/20261205000000_add_knowledge_bases/migration.sql)

## Task 7 文档与 Markdown 迁移

迁移 `20261206000000_add_markdown_documents` 增加 `documents`、`document_markdown_versions`、`async_tasks` 和 `outbox_events`。`documents(knowledge_base_id, owner_id)` 引用 `knowledge_bases(id, owner_id)`，`async_tasks(resource_id, owner_id)` 引用 `documents(id, owner_id)`。版本主键使用 `(document_id, content_version)`，每个任务通过唯一 `task_id` 关联一个 Outbox 事件。`file_name` 存放在线 Markdown 标题，`object_key` 可空，`size_bytes` 存放当前正文的 UTF-8 字节数。文档 `updated_at` 使用 `timestamptz(3)`，与游标精度一致，列表按知识库、归属、删除标记、更新时间和 ID 索引。

新增 SQL 包裹在一个事务中。除离线生成的结构差异外，SQL 显式检查文档大小和版本范围，并为 `embed_document`、`reindex_document` 的 `queued` 和 `running` 状态建立部分唯一索引。Outbox 按状态与下次尝试时间、租约到期时间建立索引。存量知识库只增加外键引用所需的唯一索引。 [迁移 SQL](../apps/api/prisma/migrations/20261206000000_add_markdown_documents/migration.sql)

创建、保存和软删除在 `ReadCommitted` 事务内按归属读取知识库并使用 `FOR SHARE` 锁定该行，归档更新必须等锁释放，先完成归档时后续写入会返回冲突。保存按文档归属、删除标记及 `expectedContentVersion` 条件递增版本。读取当前正文使用单条 SQL 按当前版本连接版本表，正文与响应版本来自同一快照。软删除保留历史正文、任务和待投递事件。Task 8 领取及处理事件时须核对当前版本、软删除和归档状态。 [PostgreSQL 行级锁](https://www.postgresql.org/docs/17/explicit-locking.html#LOCKING-ROWS)

**Neon Development 迁移已通过。** 2026-12-06 获授权后，核对 pooled 和 direct 的开发目标、两条已应用迁移校验值与唯一待执行项。使用现有 `prisma.config.ts` 执行 `prisma migrate deploy`，随后由 `prisma migrate status` 确认已到最新。核验四张新表、归属外键、列精度、版本检查、Outbox 唯一索引和在途任务部分唯一索引。迁移前后 `users`、`sessions`、`knowledge_bases` 的数据行数及摘要一致。现有表结构仅增加用于复合归属外键的知识库唯一索引。生产迁移按独立发布流程执行。 [验收记录](../logs/daily/2026-12-06.md#task-7-数据库迁移与真实业务验收)

## Markdown 版本与索引发布

1. 在线创建在同一 PostgreSQL 事务内写入文档和 Markdown 版本 `1`，设 `status = 'queued'`、`indexed_version = null`，同时插入 `reindex_document` 任务和对应的 Outbox 事件。
2. 保存时按用户、文档 ID 和 `expectedContentVersion` 条件更新。同一事务内递增 `content_version`、写入新 Markdown 文本、设置 `status = 'queued'`、清除旧错误并插入新版本任务及 Outbox 事件。任一写入失败时全部回滚。旧 `indexed_version` 可留作追踪，版本不匹配会在事务提交后立即使旧分块退出检索。
3. 显式重试以失败的当前版本为目标，原版本文本和 `content_version` 保持不变。在同一事务中将状态恢复为 `queued`，创建新的任务与 Outbox 事件。针对已有在途任务的重复请求返回该任务。
4. Worker 领取任务时校验文档归属、`documentId`、`contentVersion` 和任务状态，取得执行租约并按处理时长续期。遇到终态任务直接确认，遇到有效租约下的另一个执行则延后重试。计算完成后，事务内锁定文档并验证目标仍是当前版本、资源仍可用、执行租约仍有效，再写入该版本完整向量、更新 `indexed_version` 和 `status = 'ready'`，以及将任务标为 `succeeded`。旧任务标为 `superseded`，过期执行不能提交结果。
5. Worker 的瞬时错误通过 BullMQ 以有限次数退避重试。重试前按租约令牌释放执行权，保持索引不可检索。不可重试或耗尽时将任务记为 `failed`，仅在目标仍是当前版本且任务仍有执行权时更新文档状态。索引失败时当前文本仍可读。

## Outbox 投递与恢复

Task 8 复用 Task 7 的表、索引和约束。Dispatcher 仅领取已注册处理器的类型。Task 9 接入 `reindex_document`，默认关闭业务队列。每批最多领取 10 条，投递领取和执行使用独立的 60 秒租约。Redis 操作在领取事务提交后执行。两组令牌分别约束投递确认和任务状态更新。

- 事件状态为 `pending`、`dispatching`、`published` 和 `dead_letter`。业务事务只创建 `pending`。Dispatcher 通过 `FOR UPDATE SKIP LOCKED` 批量领取到期事件并写入 `lease_token` 和 `lease_expires_at`，提交后才向 BullMQ 投递。确认结果时必须匹配当前租约令牌，防止已失效的 Dispatcher 覆盖新状态。 [PostgreSQL 锁定查询](https://www.postgresql.org/docs/17/sql-select.html)
- Redis 载荷包含 `outboxEventId`、`taskId`、`documentId`、`contentVersion`。投递成功后记录 `published_at`，它只表示队列接收。确认丢失时按相同事件 ID 重投，Worker 通过持久任务状态和版本条件处理重复执行，即使旧 Redis 作业已清理也适用。
- Dispatcher 恢复过期领取租约。瞬时错误按带抖动的指数退避和次数上限处理，耗尽时记录脱敏错误进入 `dead_letter` 并告警。对死信或已投递但超期未完成的任务分批对账。队列不可查询时保留待核查状态，避免把连接失败判为作业不存在。确认作业缺失、任务仍适用且仍有恢复额度时，用同一事件 ID 补投。可重放的死信由运维审计后重新领取。若确认作业已经失败终止或缺失且已耗尽恢复额度，并且无活跃执行，再以条件更新将任务标为 `failed`。只允许当前版本的失败影响文档索引状态，用户可为该版本发起新任务。
- 终态业务任务及 Outbox 记录至少保留到约定的重放窗口结束。清理前确认任务终态且事件无在途租约或恢复需求。Redis 终态作业可先清理。Worker 收到已不存在的持久任务时跳过业务写入。
- 当前恢复以每个事件最多 5 次投递领取为上限。超时已发布事件和死信按 `next_attempt_at` 单独分批对账，查询 Redis 错误或收到不明确状态时延后复查。只有确认 Job 丢失或终止，且任务仍适用、无有效执行租约时，才会补投或结算失败。关系不一致的死信留待人工核对。过期版本、已删除或归档资源的任务按 `superseded` 收尾。
- 执行事务按知识库、文档、任务加锁，锁定后复查归属与版本。运行期间每 20 秒续租，结束以仍有效的 `run_token` 结算。真实处理器通过发布回调将索引结果和成功状态在同一事务内提交。旧令牌或事务完成前过期的令牌无法发布结果。

## Session 与问答消息

- 登录使用 `crypto.randomBytes(32)` 生成 Base64URL 令牌。数据库保存令牌文本的 SHA-256 摘要。Middleware 检查绝对过期时间 `expires_at`、撤销标记 `revoked_at` 和账号状态。退出仅撤销当前会话，停用账户撤销该账户所有会话，重新启用后重新登录。CSRF Token 由服务端密钥和会话 ID 派生，随会话过期、撤销或轮换失效。Cookie 属性及 Origin 校验见 [API 设计](API.md)。
- 登录事务锁定当前用户行并复核账号状态和已经验证的密码摘要，随后撤销浏览器携带的有效旧会话并创建新会话。Cookie 在事务完成后签发。当前用户查询仅使用只读查找，过期、已撤销与停用账号的会话均不认证，读取不会更新 `expires_at`。
- Task 10 迁移 `20261207010000_add_rag_conversations` 建立对话、消息和引用表。消息角色的复合自引用外键保证助手问题属于同一对话。部分唯一索引限制每轮客户端 ID、每个问题的助手数量和每个对话的活跃生成。检查约束限定角色字段及状态组合，引用的复合外键仅接受完成的助手消息。对话排序和消息排序均使用毫秒精度时间与 UUID。 [迁移 SQL](../apps/api/prisma/migrations/20261207010000_add_rag_conversations/migration.sql)
- 接受生成时，同一事务保存用户问题及带绝对截止时间的 `generating` 助手占位。成功事务依次锁知识库、对话、按 ID 排序的文档和分块，校验所有发送给模型的资料，然后写入正文、引用、终态与对话更新时间。取消、失败及超期回收均使用以 `generating` 为前提的条件更新。历史上下文只读取完整问答。引用展示根据授权范围实时查来源状态，保留历史标题和版本。
- 2026-12-07，Neon Development 已应用 Task 10 唯一新增迁移。pooled 与 direct 身份、pgvector 0.8.7、五条迁移校验值以及 Prisma 迁移状态均通过复核。迁移前后分别保存脱敏行数与摘要。验证三张新增表、五个外键、五项 CHECK、三个部分唯一索引，并在真实库验证旧分块删除后引用的 `chunk_id` 置空且保留历史元数据。 [验收记录](../logs/daily/2026-12-07.md#task-10-真实-rag-集中验收)

## Task 12 统计、用量与审计

- 迁移 `20261208000000_add_statistics_and_admin_logs` 新增 `ai_logs` 和 `audit_logs`，并为用户、文档、消息及任务补充查询索引。历史迁移完整保留。 [迁移 SQL](../apps/api/prisma/migrations/20261208000000_add_statistics_and_admin_logs/migration.sql)
- 用户统计按 `owner_id` 聚合。知识库包含归档，文档库存排除软删除，文档和提问趋势保留软删除前的活动。文档按 `(owner_id, created_at)` 限定日期，提问按 `(conversation_id, role, created_at)` 筛选。每条统计 SQL 一次返回该视图所需的数据库聚合结果。
- 用户和审计列表分别按 `(created_at, id)` 倒序，失败任务按 `(updated_at, id)` 倒序。审计可用 `(actor_id, created_at, id)` 筛选分页。游标由 PostgreSQL 格式化成 UTC 六位小数和 UUID，比较时将原字符串绑定为 `timestamptz`。
- 用量日志的 `request_id` 唯一。用户字段有外键，任务、消息均为可空外键，移除关联记录时置空。每条调用至多关联其中一种资源。用量字段允许空值，计数及耗时有非负约束。
- 审计采用追加模式，操作者有用户外键。账号状态、Session 撤销和成功审计进行同一事务提交。相同状态请求返回 `no_change`，只读回目标状态。
- 2026-12-08 已在 Neon Development 应用唯一新增迁移。六条迁移校验值和 Prisma 状态复核通过。确认新表的主键、外键和 CHECK 约束，以及 12 项新增索引。迁移前后 11 类既有业务表的行数和摘要一致。 [集中验收](../logs/daily/2026-12-08.md#task-122-真实集中验收)

## 向量与迁移

1. 通过首个 SQL 迁移启用 `vector` 扩展，通过 `pg_extension` 查验安装及版本。
2. Task 9 迁移 `20261207000000_add_document_chunks` 新建 `document_chunks`。分块使用 UUID 主键，文档版本外键引用 `document_markdown_versions(document_id, content_version)`，级联删除。唯一 B-tree 键 `(document_id, content_version, position)` 支持按文档版本过滤和清理。Prisma 将 `embedding` 映射为 `Unsupported("vector(1024)")`，使用绑定参数写入和读取。Markdown 的 `page_number`、`token_count` 为 `NULL`，硅基流动的批次用量只记入调用指标。 [迁移 SQL](../apps/api/prisma/migrations/20261207000000_add_document_chunks/migration.sql)
3. 模型标识为 `siliconflow:BAAI/bge-m3`。保存提交后，状态或版本变化立即使旧分块退出检索。删除文档和归档知识库同样立即使其退出检索。发布事务替换该文档全部分块，保留 Markdown 历史版本。检索使用匹配模型的已发布当前分块，按余弦距离精确排序，首版采用常规 B-tree 索引。
4. Prisma CLI 通过 `datasource.url` 使用 Neon direct `DIRECT_URL`。`prisma migrate dev` 通过 `datasource.shadowDatabaseUrl` 使用 `SHADOW_DATABASE_URL` 指向的独立可重置影子数据库或专用 Neon 影子分支，影子目标与开发目标必须隔离。发布前在隔离环境验证迁移，并为影响存量数据的变更制定备份与恢复方案。

切换模型需先确定新向量维度、距离和回填策略，再对当前版本重新构建索引，并在重建完成后切换查询模型。以模型标识隔离向量空间。软删除文档的向量可在后续清理任务中按文档清理。

Task 9 集中验收的迁移前检查比对已批准 Development 的 pooled 与 direct 目标、三条历史迁移校验值，以及 pgvector 余弦算子。执行唯一新增迁移后检查 UUID 主键、1024 维列、版本复合外键、位置唯一 B-tree 和三项检查约束。迁移前后对用户、Session、知识库、文档、Markdown 版本、任务和 Outbox 使用行数与数据库内摘要比对。 [验收入口](DEPLOYMENT.md#task-9-索引验收与启用)

**Neon Development 已应用 Task 9 迁移。** 2026-12-07 通过 `migrate deploy` 应用唯一新增项 `20261207000000_add_document_chunks`，后续 `migrate status` 及四条迁移校验值通过。确认 pgvector `0.8.7`、分块表 UUID 主键、`vector(1024)`、版本复合外键、位置唯一 B-tree 与三个检查约束。首次 CLI 状态检查中断时，迁移前内存快照未持久化，无法逐项补比迁移前后的摘要。运行隔离索引前后，完整业务摘要一致，包含 4 篇文档与 8 条待投递事件。 [集中验收](../logs/daily/2026-12-07.md#task-9-集中验收)
