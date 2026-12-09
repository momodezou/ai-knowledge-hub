# API 设计

## 通用约定

- API 前缀为 `/api/v1`，常规请求与响应使用 JSON，问答流使用 `text/event-stream`。时间使用 UTC ISO 8601。数据库主键经 API 序列化为 UUID 字符串。
- `GET` 用于读取，`POST` 用于创建和触发操作，`PUT` 用于完整替换，`PATCH` 用于局部修改，`DELETE` 用于删除。资源创建返回 `201`，接收异步任务返回 `202`，成功且无响应体返回 `204`。
- 列表支持 `cursor` 和 `limit`，使用稳定排序。响应在 `data` 下返回 `items` 和 `nextCursor`，末页游标为 `null`。按模块定义允许的筛选参数与默认页大小。
- 浏览器通过同源 `/api/v1` 访问 API。登录后由 `HttpOnly` Cookie 携带不透明的服务端 Session Token。资源访问由服务端校验当前用户与归属。
- 份额或速率限制返回 `429`，状态冲突返回 `409`。`401` 表示缺少有效会话，`403` 表示缺少操作权限，用户范围内找不到资源返回 `404`。

## 统一响应

成功响应包含 `data` 与 `requestId`。

```json
{
  "data": { "status": "queued" },
  "requestId": "req-demo"
}
```

错误响应采用 `error.code`、`error.message` 与 `requestId`，参数错误可以提供字段级 `error.details`。响应禁止暴露异常堆栈、密钥和内部连接信息。

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "请检查请求参数",
    "details": [{ "field": "name", "reason": "required" }]
  },
  "requestId": "req-demo"
}
```

## 接口划分

下表路径均相对于 `/api/v1`。

| 模块 | 接口 | 说明 |
| --- | --- | --- |
| 健康检查 | `GET /health`, `GET /health/ready` | 存活探针只检查 API 进程。就绪探针并行检查 PostgreSQL `SELECT 1` 和登录 Redis `PING`，并合并并发探测 |
| 认证 | `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` | 注册、签发或撤销会话、读取当前账号与 CSRF Token |
| 知识库 | `GET/POST /knowledge-bases`, `GET/PATCH /knowledge-bases/{id}` | 列表、创建、详情、编辑和归档 |
| 文档 | `GET /knowledge-bases/{id}/documents`, `GET/DELETE /documents/{id}` | 列表和详情返回处理状态，删除立即屏蔽访问 |
| 索引重试与语义搜索 | `POST /documents/{id}/retry`, `POST /knowledge-bases/{id}/search` | 重试当前失败版本，检索已发布的当前版本分块 |
| 文档上传与处理（后续） | `POST /knowledge-bases/{id}/documents`, `POST /documents/{id}/upload-complete`, `GET /documents/{id}/download-url` | 创建签名上传地址、对象校验、接受后台任务与授权下载 |
| Markdown | `POST /knowledge-bases/{id}/documents/markdown`, `GET/PATCH /documents/{id}/content` | 在线创建、读取当前 Markdown 文本和保存新版本 |
| 标签 | `GET/POST /tags`, `PATCH/DELETE /tags/{id}`, `PUT /documents/{id}/tags` | 标签管理与替换文档的标签集合 |
| 摘要 | `GET/POST /documents/{id}/summary` | 读取当前版本摘要或排队生成 |
| 对话与 RAG | `GET/POST /knowledge-bases/{id}/conversations`, `GET/PATCH/DELETE /conversations/{id}`, `GET/POST /conversations/{id}/messages` | Task 10 管理对话、查询持久化消息和生成完整 JSON 答案 |
| RAG SSE（Task 11） | `POST /conversations/{id}/messages/stream` | 生成并增量展示回答，提交后返回持久化消息与引用 |
| 异步任务 | `GET /tasks/{id}` | 查询自己文档任务的类型、版本、状态和公开错误码 |
| 统计 | `GET /stats/overview`, `GET /stats/activity` | 当前用户汇总与指定日期范围内的趋势 |
| 管理端 | `GET /admin/users`, `PATCH /admin/users/{id}`, `GET /admin/stats`, `GET /admin/tasks`, `GET /admin/audit-logs` | 权限校验后提供账号管理、系统汇总、失败任务和审计 |

### 统计与管理端（Task 12）

| 接口 | 请求与响应 |
| --- | --- |
| `GET /stats/overview` | 当前用户的 `knowledgeBaseCount`、`documentCount`、`documentStatusCounts` 和 `questionCount` |
| `GET /stats/activity` | 同传或同省略 `from`、`to`（`YYYY-MM-DD`）。返回 `from`、`to`、`timezone` 及 `items`，每项含 `date`、`questionCount`、`newDocumentCount` |
| `GET /admin/stats` | 返回用户、正常和停用账号数、知识库和文档总数、文档与任务的状态计数和失败任务数 |
| `GET /admin/users` | `search` 按邮箱片段搜索。列表返回 `id`、`email`、`role`、`status`、`createdAt` |
| `PATCH /admin/users/{id}` | 只接受 `{ "status": "active" }` 或 `{ "status": "disabled" }`。返回 `{ user, result }` |
| `GET /admin/tasks` | 仅返回失败任务。字段为 `id`、`type`、`status`、`resourceId`、`resourceVersion`、`errorCode`、`createdAt`、`updatedAt` |
| `GET /admin/audit-logs` | 可按 `actorId` 和 `action`（`enable_user`、`disable_user`）筛选。字段为 `id`、`actorId`、`action`、`targetType`、`targetId`、`result`、`createdAt` |

用户统计按当前 Session 所属用户聚合。知识库包含归档，文档库存排除软删除。累计及每日提问按已持久化的用户消息计数，历史新增趋势保留后来软删除的记录。趋势按 Asia/Shanghai 切日，默认含当天最近 30 天，最多 90 天。界面首尾日期均包含，查询使用左闭右开的时间区间并补零。

管理接口要求有效 Session 和当前管理员角色，无有效 Session 返回 `401 UNAUTHENTICATED`，权限不足返回 `403 ADMIN_REQUIRED`。写请求同时校验 Origin 和 CSRF，目标账号缺失返回 `404 ADMIN_USER_NOT_FOUND`。账号已处于目标状态时直接返回 `no_change`。发生变更返回 `success` 并原子写入审计。自停返回 `409 ADMIN_SELF_DISABLE`，停用最后一个正常管理员返回 `409 LAST_ACTIVE_ADMIN`。审计记录只提供读取。

管理列表沿用 `cursor` 和 `limit`（默认 20，最大 100），响应为 `{ items, nextCursor }`。用户和审计按创建时间倒序，失败任务按更新时间倒序，UUID 为第二排序键。游标保留数据库微秒精度，切换筛选后重新从第一页开始。列表仅返回公开字段。非法日期、筛选、分页参数或额外写入字段返回 `400 VALIDATION_ERROR`。

文档解析、文档 Embedding、重新索引和 AI 文档总结使用 BullMQ 基础设施。Task 9 接入 Markdown 索引发布，业务队列默认关闭。使用 OSS 短时签名 URL 的上传与下载由后续阶段接入。

`GET /health/ready` 在 PostgreSQL 和登录 Redis 均可用时返回 `200` 和 `data.status: "ready"`。任一依赖失败或达到探测截止时间时返回 `503` 和 `data.status: "not ready"`。下一次请求可以发起新探测。两种响应均包含 `requestId` 和 `Cache-Control: no-store`，响应不暴露依赖连接信息。

## 用户注册

`POST /api/v1/auth/register` 创建普通用户账号。请求只接受 `email` 与 `password`，响应采用统一 JSON 契约。

- 请求体为 `application/json` 对象，只接收必填字符串 `email` 和 `password`。邮箱去除首尾空白后接受 ASCII 点分本地部分和合法的多标签域名，总长至多 254 字符，本地部分至多 64 字符。整址转小写，保留 `+`、`.`、`-`，不按供应商改写地址。
- 密码先做 Unicode NFC 规范化，再按 Unicode 码点计数，接受 15 至 128 个码点并保留首尾空格。密码无需混用不同字符类别。应用使用项目内维护的常见弱密码列表，按完整密码比较，忽略名单匹配的 ASCII 大小写，同时拒绝由同一 Unicode 码点重复组成的密码。名单覆盖明显的数字序列、键盘序列与常见短语重复，不覆盖完整的泄露密码语料。
- 注册读取 `Origin` 请求头并与 `APP_ORIGIN` 的序列化 HTTP(S) 来源精确比较。缺失、无效、多个或不匹配的来源返回 `403`。`X-Forwarded-*` 不参与来源校验。
- 创建成功返回 `201`，遵循 `{ data, requestId }` 结构，`data` 仅含 `id`、`email`、`role`、`status` 和 `createdAt`。`role` 为 `user`，`status` 为 `active`。注册响应使用 `Cache-Control: no-store`，注册流程只创建账号。
- API 异步计算 Argon2id v19，起始参数为 19,456 KiB 内存、2 次迭代与并行度 1。每个密码使用 16 字节随机盐和 32 字节摘要，数据库保存使用标准无填充 Base64 的 PHC 字符串。邮箱预查命中直接返回 `409`，并发写入由 `users_email_key` 唯一索引裁决。

| HTTP 状态 | `error.code` | 触发条件 |
| --- | --- | --- |
| `400` | `VALIDATION_ERROR` | JSON 语法、请求对象或字段校验失败 |
| `403` | `INVALID_ORIGIN` | 注册来源校验失败 |
| `413` | `PAYLOAD_TOO_LARGE` | 超过注册路由的请求体字节上限 |
| `415` | `UNSUPPORTED_MEDIA_TYPE` | 注册请求媒体类型不受支持 |
| `409` | `EMAIL_ALREADY_REGISTERED` | 规范化邮箱已注册 |
| `429` | `RATE_LIMITED` | 注册哈希队列已满，附带 `Retry-After: 1` |
| `500` | `INTERNAL_SERVER_ERROR` | 内部处理失败 |

`VALIDATION_ERROR` 可携带 `error.details`。注册字段标识为 `body`、`email` 和 `password`，原因使用固定标识 `required`、`invalid_type`、`invalid_format`、`too_short`、`too_long`、`local_part_too_long`、`unexpected_fields` 或 `weak_password`。错误响应和异常日志均省略原始字段值、请求体、密码哈希和底层错误原文。

注册中间件在内置 `bodyParser` 前检查 Origin 和媒体类型，仅允许 UTF-8 `application/json`，请求体使用未压缩的传输内容。中间件按实际读取字节限制为 8 KiB，覆盖分块请求，并将解析结果交给 Controller。 [解析问题记录](../logs/issues/0006-koa-body-parser-status.md)

每个 API 进程最多同时执行两个注册哈希，另外允许十个等待任务。公网开放前仍需配置独立的分布式注册限流。`409` 会暴露邮箱是否已经注册。

## Cookie Session 与 CSRF

- `POST /auth/login` 只接受 `email` 与 `password` 两个字符串，JSON 请求体最多 8 KiB。邮箱复用注册规范化，密码经 NFC 规范化并保留首尾空格。登录允许 1–128 个 Unicode 码点。未知邮箱、错误密码和停用用户统一返回 `401 INVALID_CREDENTIALS`，未知邮箱也执行一次 Argon2id 验证。
- 登录成功返回 `200`，`GET /auth/me` 对有效会话也返回 `200`。两者均使用 `{ data: { user, csrfToken }, requestId }`。`user` 包含 `id`、`email`、`role`、`status`、`createdAt`。缺失、无效、过期或已撤销的会话在 `/auth/me` 返回 `401 UNAUTHENTICATED`。
- 登录生成 32 个随机字节的 Base64URL 令牌。数据库仅保存令牌文本的 SHA-256 摘要。事务提交后设置 `ak_hub_session`，同一事务撤销请求携带的有效旧会话。会话默认 7 天绝对过期，由 `SESSION_TTL_SECONDS` 配置，读取会话不会续期。
- Cookie 使用 `HttpOnly`、`SameSite=Lax`、`Path=/`，省略 `Domain`。公开 HTTPS 来源使用 `Secure`。`Expires` 和 `Max-Age` 对齐会话的绝对到期时间。认证响应使用 `Cache-Control: no-store`。
- 注册、登录、退出和受保护的 `POST`、`PUT`、`PATCH`、`DELETE` 校验 `Origin` 与 `APP_ORIGIN` 精确匹配。受保护的写入还要求 `X-CSRF-Token`。服务端以 `SESSION_CSRF_SECRET` 和会话 ID 派生 HMAC-SHA-256，并进行恒时比较。CSRF Token 只在浏览器内存保存。会话轮换、过期、撤销或密钥轮换使旧 Token 失效。
- `POST /auth/logout` 要求空请求体并先检查同源。非空请求体返回 `400 VALIDATION_ERROR`，超过 8 KiB 返回 `413 PAYLOAD_TOO_LARGE`，未在 5 秒内结束的请求体以 `400` 结束。上述校验同样适用于分块传输，并在撤销会话和清除 Cookie 之前完成。对有效会话校验 CSRF 并仅撤销当前会话。会话缺失、过期或已撤销时，同源退出仍清除 Cookie 并返回无响应体的 `204`。清除 Cookie 复用签发属性并设置 `Max-Age=0`。
- 停用账号必须通过 `SessionService.disableAccount` 在同一事务停用用户并撤销其全部尚未撤销的会话。恢复账号后，旧会话仍返回 `401 UNAUTHENTICATED`，需要重新登录。
- Upstash Redis 在同一原子操作中检查账号和实际 TCP 对端的限额。默认窗口为 15 分钟，账号有 5 个名额，IP 有 30 次尝试额度。密码校验前预占账号名额，在途校验计入额度。凭据失败保留预占，成功验证有效账号后释放本次预占。进入账号预算检查的请求消耗一次 IP 额度，账号名额释放后 IP 额度仍按原窗口计算。超限返回 `429 RATE_LIMITED` 和 `Retry-After`。Redis 不可用返回 `503 RATE_LIMITER_UNAVAILABLE`。键名用独立的 `LOGIN_RATE_LIMIT_SECRET` 生成，当前只采信 TCP 对端地址。 [登录限流设计](../logs/decisions/0008-auth-hardening.md)
- 新窗口的临时键通过 `SET NX PX` 在创建时取得 TTL，校验后发布。Redis 提供 Lua ACL 函数时预检本次写入和清理权限。函数缺失时依靠命令自身的权限检查，任一步失败返回 `503 RATE_LIMITER_UNAVAILABLE`。已成功计入的 IP 尝试按原窗口过期。计数更新保留原 TTL，遗留的无 TTL 计数器从修复时起补设一个完整窗口。账号按 epoch 和单次预占标识释放，重复释放不影响其他尝试。 [计数窗口设计](../logs/decisions/0009-upstash-lua-counter-compatibility.md)
- 开发时 Vite 转发同源 `/api/v1` 请求并保留浏览器 `Origin`。生产从同一 HTTPS 源提供 Web 和 `/api/`，API 置于反代后。客户端在退出或收到会话失效响应时清除内存中的 CSRF Token，可通过 `/auth/me` 重新取得当前 Token。

## 知识库管理

知识库接口均位于 `/api/v1/knowledge-bases`，需要有效 Cookie Session。所有查询与写入均按会话用户的 ID 限定归属。写请求需精确匹配 `Origin`，携带当前会话的 `X-CSRF-Token`，并使用 `application/json`。

创建、编辑和归档接受最多 1 MiB 的未压缩 UTF-8 JSON。无效 UTF-8 或畸形 JSON 返回 `400 VALIDATION_ERROR`，超限返回 `413 PAYLOAD_TOO_LARGE`，不支持的媒体类型、字符集或内容编码返回 `415 UNSUPPORTED_MEDIA_TYPE`。错误响应含 `requestId`。

| 接口 | 参数 | 成功响应 |
| --- | --- | --- |
| `GET /knowledge-bases` | 见下方列表参数 | `200`，`data: { items: KnowledgeBase[], nextCursor: string \| null }` |
| `POST /knowledge-bases` | `{ name, description? }` | `201`，`data: KnowledgeBase` |
| `GET /knowledge-bases/{id}` | UUID | `200`，`data: KnowledgeBase`，允许详情中查看归档记录 |
| `PATCH /knowledge-bases/{id}` | UUID，编辑字段或仅 `{ "archive": true }` | `200`，`data: KnowledgeBase` |

成功响应沿用 `{ data, requestId }`，并设置 `Cache-Control: no-store`。`KnowledgeBase` 包含 `id`、`name`、`description`、`archivedAt`、`documentCount`、`createdAt` 和 `updatedAt`。`documentCount` 是该用户在该知识库中未删除的文档数，归档知识库仍显示历史文档数量。简介可为 `null`。时间使用 UTC ISO 8601 字符串，未归档时 `archivedAt` 为 `null`。

| 列表参数 | 规则 |
| --- | --- |
| `search` | 可选，去除首尾空白，最多 100 个 Unicode 码点。按名称大小写不敏感的字面子串搜索，空字符串表示不筛选 |
| `status` | `active` 或 `archived`，默认 `active` |
| `limit` | 1–100 的十进制整数，默认 20 |
| `cursor` | 可选，从上一页的 `nextCursor` 原样传入。按 `updatedAt DESC, id DESC` 定位，使用相同的搜索和归档筛选。末页返回 `null`，修改筛选后从第一页开始 |

创建和编辑的名称在去除首尾空白后为 1–100 个 Unicode 码点，允许同名。简介在去除首尾空白后最多 500 个码点，空白简介按 `null` 保存。编辑可传入 `name`、`description` 或两者，未传入的字段保留原值。归档只能单独提交 `{ "archive": true }`。第一次归档写入时间，重复归档保留原归档和更新时间。已归档资源可以查看，编辑返回 `409 KNOWLEDGE_BASE_ARCHIVED`。列表按实时数据分页，分页期间更新记录可能改变其位置。

- 缺少或无效会话返回 `401 UNAUTHENTICATED`。写请求的来源或 CSRF 校验失败返回 `403 INVALID_ORIGIN` 或 `403 INVALID_CSRF_TOKEN`。
- 资源不存在或不属于当前用户时统一返回 `404 KNOWLEDGE_BASE_NOT_FOUND`。格式错误的 UUID、游标或参数、重复查询参数、未知字段和无效状态转换请求返回 `400 VALIDATION_ERROR`。非 JSON 媒体类型返回 `415 UNSUPPORTED_MEDIA_TYPE`。请求字段不接受 `ownerId`、`archivedAt` 等服务端字段。

## 文档管理与 Markdown 编辑

以下接口需要有效 Cookie Session。写请求继续校验 `Origin` 和会话绑定的 `X-CSRF-Token`。除 `204` 外，成功响应使用 `{ data, requestId }`，文档成功响应设置 `Cache-Control: no-store`。

| 接口 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /knowledge-bases/{id}/documents` | `search`、`cursor`、`limit` 均可选 | `200`，`data` 含 `items`、`nextCursor` |
| `POST /knowledge-bases/{id}/documents/markdown` | `{ title, content }` | `201`，文档元数据和 `taskId`，内容版本为 `1` |
| `GET /documents/{id}` | 文档 UUID | `200`，文档元数据 |
| `GET /documents/{id}/content` | 文档 UUID | `200`，文档元数据及同版本的 `content` |
| `PATCH /documents/{id}/content` | `{ content, expectedContentVersion }` | `200`，更新后的元数据和新 `taskId` |
| `DELETE /documents/{id}` | 文档 UUID | `204`，软删除，无响应体 |

元数据包含 `id`、`knowledgeBaseId`、`fileName`、`sourceType`、`mimeType`、`sizeBytes`、`contentVersion`、`indexedVersion`、`status`、`errorCode`、`createdAt` 和 `updatedAt`。在线创建将去除首尾空白的 `title` 原样存入 `fileName`，接受 1–200 个 Unicode 码点，无需 `.md` 扩展名。`sizeBytes` 是当前在线正文的 UTF-8 字节数。正文允许空字符串并保留空白，最大 512 KiB。Markdown 写请求接受未压缩的 UTF-8 `application/json`，原始 JSON 请求体上限为 3 MiB 加 4 KiB，以容纳 JSON 转义。

`search` 对 `fileName` 做大小写不敏感的字面子串匹配，去除首尾空白，最多 200 个 Unicode 码点。`limit` 默认 20，范围 1–100。列表按 `updatedAt DESC, id DESC` 排序，改动搜索条件时从第一页开始。后续页使用上页 `nextCursor`，末页返回 `null`。

- 没有有效会话返回 `401 UNAUTHENTICATED`，来源或 CSRF 校验失败返回 `403`。他人的资源、已删除文档和不存在的资源返回对应的 `404 KNOWLEDGE_BASE_NOT_FOUND` 或 `404 DOCUMENT_NOT_FOUND`。
- 归档知识库允许读取，创建、保存和删除返回 `409 KNOWLEDGE_BASE_ARCHIVED`。保存版本不匹配返回 `409 DOCUMENT_VERSION_CONFLICT`，客户端保留草稿并由用户处理。当前正文不可用返回 `409 DOCUMENT_CONTENT_UNAVAILABLE`。
- 无效 UUID、游标、JSON 或字段返回 `400 VALIDATION_ERROR`。正文或 JSON 超限返回 `413 PAYLOAD_TOO_LARGE`，不受支持的媒体类型、字符集或压缩编码返回 `415 UNSUPPORTED_MEDIA_TYPE`。

创建和保存把文档当前版本、该版本正文、`queued` 的 `reindex_document` 任务及 `pending` Outbox 事件在一个事务中提交。成功后正文立即可读。`indexingAvailable` 表示部署配置已允许索引。列表和详情在已发布的当前 Markdown 版本提供 `hasSearchableContent`，用于提示零分块版本。正文响应中的 `taskId` 对应当前版本的最新重新索引任务，可以为 `null`。 [数据库设计](DATABASE.md#markdown-版本与索引发布)

## 文档任务状态

`GET /tasks/{id}` 使用现有 Cookie Session，返回 `200` 和 `{ data, requestId }`，并设置 `Cache-Control: no-store`。任务、关联文档及知识库均限当前用户，归档知识库仍可查看历史任务。资源不存在、已删除或不属于该用户时返回 `404 TASK_NOT_FOUND`，匿名请求返回 `401 UNAUTHENTICATED`。

`data` 包含 `id`、`type`、`resourceId`、`resourceVersion`、`status`、`errorCode`、`processingAvailable`、`createdAt` 和 `updatedAt`。`processingAvailable` 表示当前部署是否配置该任务类型的处理能力。`errorCode` 的公开值为 `DOCUMENT_TASK_FAILED`、`DOCUMENT_DISPATCH_FAILED`、`DOCUMENT_JOB_LOST`、`DOCUMENT_INDEX_LIMIT_EXCEEDED` 或 `null`。时间使用 UTC ISO 8601。 [任务生命周期](DATABASE.md#outbox-投递与恢复)

### 主动重试

`POST /documents/{id}/retry` 使用空请求体，要求 Cookie Session、`Origin`、`X-CSRF-Token` 和文档归属。返回 `202` 和 `{ data: { taskId }, requestId }`。只为当前失败版本新建任务，保持 `contentVersion`。事务锁定知识库和文档，将文档恢复到 `queued` 并写入任务及 Outbox。并发请求复用当前版本已有在途任务的 ID。

已删除或越权的文档返回 `404 DOCUMENT_NOT_FOUND`。归档知识库返回 `409 KNOWLEDGE_BASE_ARCHIVED`，当前版本无在途任务且状态未失败时返回 `409 DOCUMENT_RETRY_NOT_ALLOWED`。索引能力或数据表未配置时返回 `503 DOCUMENT_INDEX_UNAVAILABLE`。

## 语义搜索

`POST /knowledge-bases/{id}/search` 需要 Cookie Session、`Origin` 和 `X-CSRF-Token`。接受最多 8 KiB 的未压缩 UTF-8 JSON，请求示例为 `{ "query": "Vue 3 如何缓存计算结果？", "topK": 5 }`。问题去除首尾空白后为 1–500 个 Unicode 码点，`topK` 可省略，默认 5，范围 1–20 的整数。

成功返回 `200` 及 `{ data: { items }, requestId }`，并设置 `Cache-Control: no-store`。每项包含 `chunkId`、`documentId`、`documentTitle`、`contentVersion`、`position`、`content`、`pageNumber` 和 `similarity`。Markdown 的页码为 `null`，位置从 0 开始。相似度为 `1 - 余弦距离`，按距离升序、分块 UUID 升序排列。空知识库或无可检索的分块返回空列表。首版按 `topK` 截取，余弦相似度表示向量接近程度。

他人的知识库返回 `404 KNOWLEDGE_BASE_NOT_FOUND`，归档返回 `409 KNOWLEDGE_BASE_ARCHIVED`。未配置能力返回 `503 DOCUMENT_INDEX_UNAVAILABLE`，查询并发或上游限流返回 `429 RATE_LIMITED`，模型失败返回 `502 EMBEDDING_SEARCH_FAILED`，模型超时返回 `504 EMBEDDING_SEARCH_TIMEOUT`。

## 对话与非流式 RAG（Task 10）

所有接口按当前 Cookie Session 限定所有者，响应设置 `Cache-Control: no-store`。写请求校验 `Origin` 和 `X-CSRF-Token`。POST 和 PATCH 接受最多 8 KiB 的未压缩 UTF-8 JSON，拒绝未知字段。ID 使用 UUID，标题去掉首尾空白后为 1–100 个 Unicode 码点。

| 方法及路径 | 请求及成功响应 |
| --- | --- |
| `GET /knowledge-bases/{id}/conversations` | `200`，按 `updatedAt DESC, id DESC`，返回 `data: { items, nextCursor }` |
| `POST /knowledge-bases/{id}/conversations` | `{}` 或 `{ "title": "标题" }`，返回 `201` 及对话。默认标题为“新对话”，首次提问取问题的前 40 个码点作为标题，手动标题优先 |
| `GET /conversations/{id}` | `200` 及对话 |
| `PATCH /conversations/{id}` | `{ "title": "标题" }`，返回 `200` 及对话 |
| `DELETE /conversations/{id}` | `204`，对话软删除 |
| `GET /conversations/{id}/messages` | `200`，按 `createdAt DESC, id DESC`，返回 `data: { items, nextCursor }` |
| `POST /conversations/{id}/messages` | `{ "content": "问题", "clientMessageId": "<UUID>" }`，返回 `201` 及 `data: { userMessage, assistantMessage }` |

分页使用不透明的 `cursor` 和默认 `20`、范围 `1–100` 的 `limit`。消息读取可单独传 `clientMessageId`，按用户消息、助手消息的顺序返回该轮持久状态。还未入库时 `items` 为空。按 ID 查询时 `nextCursor` 为 `null`。对话返回 `id`、`knowledgeBaseId`、`title`、`archivedAt`、`generationAvailable`、`createdAt`、`updatedAt`。归档知识库保留历史读取，所有写入返回 `409 KNOWLEDGE_BASE_ARCHIVED`。跨用户及已删除对话返回 `404 CONVERSATION_NOT_FOUND`。

问题去掉首尾空白后为 1–500 个 Unicode 码点。用户消息为 `completed`。助手消息带 `replyToMessageId`、`generationDeadlineAt`、`finishedAt`、`status` 和 `errorCode`，仅完成后返回完整正文与 `citations`。引用提供 `sourceNumber`、`sourceDocumentId`、`sourceContentVersion`、`sourceTitle`、`pageNumber`、`position` 和 `sourceStatus`。状态为 `current`、`updated` 或 `removed`。客户端打开来源仍通过文档权限检查。Markdown 页码为 `null`，位置从 0 开始。

| 状态 | 公开错误 |
| --- | --- |
| `409` | `MESSAGE_ALREADY_SUBMITTED` 重复问题，`CONVERSATION_BUSY` 对话正生成时提问或删除，`RAG_CONTEXT_CHANGED` 资料变更，`RAG_GENERATION_CANCELLED` 取消 |
| `429` | `RATE_LIMITED` 进程并发已满或服务限流 |
| `502` | `RAG_GENERATION_FAILED` 生成失败，`RAG_INVALID_ANSWER` 回答或引用不符合契约 |
| `503` | `RAG_UNAVAILABLE` 生成或索引配置不可用 |
| `504` | `RAG_GENERATION_TIMEOUT` 超过截止时间 |

重复、并发、模型配置不可用等接受前的错误不会创建消息。已接受的生成失败会保留问题，以及无正文、无引用的 `failed` 或 `cancelled` 助手消息。网络中断后使用 `GET .../messages?clientMessageId=...` 确认持久状态。用户可主动用新 UUID 提问。没有可用资料时返回固定的依据不足答复与空引用。

## RAG 问答 SSE（Task 11）

Task 11 已完成最终验收。`POST /api/v1/conversations/:id/messages` 继续返回 `201` JSON。两个写入入口共用生成状态、发布事务和消息历史。 [最终交付](../logs/daily/2026-12-08.md#task-11-最终交付)

`POST /api/v1/conversations/:id/messages/stream` 接收 JSON `{ "content": "问题", "clientMessageId": "<UUID>" }`。浏览器通过同源 Fetch POST 发送 Cookie、`Content-Type: application/json`、`X-CSRF-Token` 和 `Accept: text/event-stream`。服务端沿用 Task 10 的 Origin、8 KiB 请求限制、鉴权、归属和输入校验。两种问答共用对话内去重、单对话及进程并发限制。开启流前的错误仍使用 HTTP JSON 响应，例如重复提交 `409 MESSAGE_ALREADY_SUBMITTED`。

成功占位后 API 建立 `200` SSE 响应，设置 `Content-Type: text/event-stream; charset=utf-8`、`Cache-Control: no-store, no-transform` 及 `X-Accel-Buffering: no`。每个事件使用 `event` 字段和带 JSON 的 `data` 字段，以空行分隔。发送间隔达到 15 秒时使用 `: heartbeat` 注释保活。代理关闭该路由的缓冲和压缩。 [SSE 协议](https://html.spec.whatwg.org/multipage/server-sent-events.html#parsing-an-event-stream)

| 事件 | 内容 |
| --- | --- |
| `message.start` | `{ requestId, userMessage, assistantMessage }`，助手占位的状态为 `generating`，正文为空，引用为空数组 |
| `message.delta` | `{ assistantMessageId, delta }`，`delta` 为按顺序追加的临时回答文本。有些轮次只产生开始和终止事件 |
| `message.done` | `{ requestId, userMessage, assistantMessage }`，事务提交后发送，助手状态为 `completed`，含完整正文和引用 |
| `message.error` | `{ requestId, assistantMessageId, code, message }`，流开启后发生错误时发送。生成期间来源版本变化返回 `RAG_CONTEXT_CHANGED`，最终状态以历史查询为准 |

终止事件至多发送一次。停止生成通过 `AbortController` 取消原 Fetch。API 将响应提前关闭视为取消信号，取消检索及上游模型，仍处于 `generating` 且未超期的助手消息结算为 `cancelled`。模型异常、超时或写入失败沿用 `failed` 结算，已提交的 `completed` 仍可读取。失败或取消时保留问题与状态，丢弃临时正文及引用。

断线、停止、流内报错或收到重复请求 `409` 后，使用 `GET /api/v1/conversations/{id}/messages?clientMessageId=<UUID>` 查询持久状态。`completed` 恢复正文和引用，`generating` 继续查询状态，`cancelled` 或 `failed` 后可主动提交新问题。未入库时返回空列表，首次查空且接受状态不确定时再确认一次。页面刷新读取持久历史。生成 POST 仅由用户主动发起，恢复过程只读取状态。
