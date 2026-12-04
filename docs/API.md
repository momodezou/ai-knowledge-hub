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
| 健康检查 | `GET /health`, `GET /health/ready` | 存活探针只检查 API 进程。就绪探针复用该进程的数据库连接池执行 `SELECT 1` |
| 认证 | `POST /auth/register`, `POST /auth/login`, `POST /auth/logout`, `GET /auth/me` | 注册、签发或撤销会话、读取当前账号与 CSRF Token |
| 知识库 | `GET/POST /knowledge-bases`, `GET/PATCH /knowledge-bases/{id}` | 列表、创建、详情、编辑和归档 |
| 文档 | `GET/POST /knowledge-bases/{id}/documents`, `GET/DELETE /documents/{id}` | 创建上传记录时返回签名上传地址。列表和详情返回处理状态。删除触发清理 |
| 文档上传与处理 | `POST /documents/{id}/upload-complete`, `POST /documents/{id}/retry`, `GET /documents/{id}/download-url` | 对象校验、接受后台任务、重试和授权下载 |
| Markdown | `POST /knowledge-bases/{id}/documents/markdown`, `GET/PATCH /documents/{id}/content` | 在线创建、读取当前 Markdown 文本和保存新版本 |
| 标签 | `GET/POST /tags`, `PATCH/DELETE /tags/{id}`, `PUT /documents/{id}/tags` | 标签管理与替换文档的标签集合 |
| 摘要 | `GET/POST /documents/{id}/summary` | 读取当前版本摘要或排队生成 |
| 对话与 RAG | `GET/POST /knowledge-bases/{id}/conversations`, `GET/PATCH/DELETE /conversations/{id}`, `GET /conversations/{id}/messages`, `POST /conversations/{id}/messages/stream` | 管理对话、查询持久化消息和实时接收问答 SSE |
| 异步任务 | `GET /tasks/{id}` | 查询文档类任务的 `queued`、`running`、`succeeded`、`failed` 或 `superseded`。成功时包含结果资源位置 |
| 统计 | `GET /stats/overview`, `GET /stats/activity` | 当前用户汇总与指定日期范围内的趋势 |
| 管理端 | `GET /admin/users`, `PATCH /admin/users/{id}`, `GET /admin/stats`, `GET /admin/tasks`, `GET /admin/audit-logs` | 权限校验后提供账号管理、系统汇总、失败任务和审计 |

文档解析、文档 Embedding、重新索引和 AI 文档总结使用 BullMQ。相关操作返回任务 ID，客户端可以按建议间隔查询状态。签名上传和下载直接与 OSS 传输，业务接口返回短时 URL 与必要参数。

`GET /health/ready` 在 PostgreSQL 可用时返回 `200` 和 `data.status: "ready"`，查询失败或超时时返回 `503` 和 `data.status: "not ready"`。两种响应均包含 `requestId` 和 `Cache-Control: no-store`。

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

注册中间件在内置 `bodyParser` 前检查 Origin 和媒体类型，仅允许 UTF-8 `application/json`，请求体使用未压缩的传输内容。中间件按实际读取字节限制为 8 KiB，覆盖分块请求，并将解析结果交给 Controller。其他接口继续使用应用级解析配置。 [解析问题记录](../logs/issues/0006-koa-body-parser-status.md)

每个 API 进程最多同时执行两个注册哈希，另外允许十个等待任务。公网开放前仍需配置独立的分布式注册限流。`409` 会暴露邮箱是否已经注册。

## Cookie Session 与 CSRF

1. `POST /auth/login` 按规范化账号标识和来源 IP 两个维度在共享存储原子计数，来源 IP 仅采信受信任代理链。超限返回 `429` 和 `Retry-After`，窗口结束后可重试。未知账号、停用账号和密码错误采用相同的通用 `401` 响应，避免泄露账号状态。 [OWASP 登录限制指南](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling)
2. 校验通过后，用 `crypto.randomBytes(32)` 生成随机字节并编码为 Base64URL。服务器在 `sessions.token_hash` 写入令牌文本的 SHA-256 摘要，向浏览器以 `ak_hub_session` Cookie 签发原始令牌。若请求已有有效会话，签发新会话时撤销该会话。
3. Cookie 设置 `HttpOnly`、`SameSite=Lax`、`Path=/`，省略 `Domain`，`Max-Age` 与数据库的绝对过期时间一致。生产 HTTPS 设置 `Secure`，本地回环 HTTP 省略该属性。认证响应使用 `Cache-Control: no-store`。
4. MidwayJS Middleware 对有效格式的 Cookie 值求哈希，查找未过期、未撤销且用户状态为 `active` 的会话，将用户与会话信息写入请求上下文。业务层继续检查角色和资源归属。`POST /auth/logout` 在数据库撤销当前会话，以相同 Cookie 名与作用域发送 `Max-Age=0`，返回 `204`。账号停用时撤销该账号全部会话，恢复账号后需重新登录。
5. 所有修改状态的浏览器请求（含注册、登录和 SSE POST）都要求 `Origin` 与配置 `APP_ORIGIN` 的协议、主机、端口精确匹配。来源缺失或不匹配返回 `403`。注册和登录只接受 JSON。已认证的写请求额外要求 `X-CSRF-Token`，服务端以 `SESSION_CSRF_SECRET` 和当前会话 ID 派生 HMAC-SHA-256 值并进行恒时比较。
6. 登录响应和 `GET /auth/me` 提供当前 CSRF Token，浏览器只在内存保存。会话轮换、过期、撤销或服务端密钥轮换使旧 Token 失效。浏览器在退出或收到会话失效 `401` 时清除 Token，页面重载或密钥轮换后可用有效会话重新获取。前端重新获取 Token 后，由用户决定是否重试写操作。
7. 开发时浏览器请求 Vite 的相对 `/api/v1` 路径，Vite 代理转发给 MidwayJS 并保留浏览器 `Origin`。生产用同一个 HTTPS 源托管 Web，并将 `/api/` 反代到 MidwayJS。

## Markdown 编辑

- `POST /knowledge-bases/{id}/documents/markdown` 接收 `title`、`content`，创建版本 `1` 并记录待投递的索引任务，返回 `201`，`data` 含文档 ID、`contentVersion`、文档状态及 `taskId`。
- `GET /documents/{id}/content` 返回当前 Markdown 的 `content`、`contentVersion` 和索引状态。已解析的上传 Markdown 也适用。文件的 OSS 原件仍通过 `download-url` 获取，当前编辑文本从 `content` 接口读取。
- `PATCH /documents/{id}/content` 接收完整的 `content` 和读取时的 `expectedContentVersion`。保存后 `contentVersion` 加一并返回 `200` 和新的 `taskId`。版本不匹配返回 `409 DOCUMENT_VERSION_CONFLICT`，由客户端重新读取并处理冲突。
- 文档变更、索引状态、待投递任务与 Outbox 事件在同一 PostgreSQL 事务中提交。`201` 或 `200` 表示已持久接受任务，Dispatcher 随后投递到 BullMQ。保存后文本立即可读，旧版本分块立即退出 RAG，新版本原子发布后才可检索。 [数据库设计](DATABASE.md)
- `POST /documents/{id}/retry` 对已失败的当前版本返回 `202` 和新 `taskId`，复用该内容版本并通过 Outbox 投递。如当前版本已有在途任务，返回已有 `taskId`。客户端使用 `GET /tasks/{id}` 查询状态。瞬时投递失败由服务端重试，确认无法自动恢复时任务显示 `failed`。

## RAG 问答 SSE

`POST /api/v1/conversations/:id/messages/stream` 接收 JSON `{ "content": "问题", "clientMessageId": "<UUID>" }`。前端通过 Fetch POST 携带同源 Cookie、`X-CSRF-Token` 与 `Accept: text/event-stream`，从响应 `ReadableStream` 增量解码和解析，浏览器原生 `EventSource` 不参与。鉴权、对话归属、参数和并发校验在开启流前完成，失败使用统一 HTTP JSON 响应。`clientMessageId` 在对话内去重，重复提交返回 `409`。每个对话同时只接受一次生成。

MidwayJS API 直接建立 `200` SSE 响应，设置 `Content-Type: text/event-stream; charset=utf-8` 和 `Cache-Control: no-store, no-transform`。事件以空行分隔，`data` 为 JSON。连接空闲时每 15 秒发送一条 SSE 注释心跳，客户端将其忽略。生产代理禁止缓冲和压缩该流。

| 事件 | 内容 |
| --- | --- |
| `message.start` | `requestId`、用户消息 ID、助手消息 ID，表示 `generating` |
| `message.delta` | 助手消息 ID 和新增文本，客户端按接收顺序追加 |
| `message.done` | 助手消息 ID、已保存的引用及 `completed` 状态。消息正文和引用提交事务后才发送 |
| `error` | 助手消息 ID、可展示的错误码和 `failed` 状态，用于流已开启后的服务端失败。生成期间所用文档版本变更时返回 `RAG_CONTEXT_CHANGED` |

“停止生成”通过 `AbortController` 取消原 `fetch`。API 监听响应提前关闭，并将取消信号传给查询嵌入和上游 LLM，仍处于 `generating` 的助手消息进入 `cancelled`。服务端超时或异常进入 `failed`。用户问题保留，取消或失败的部分回答和引用不写入历史。已提交的 `completed` 消息在断线后仍可读取。

断线或收到重复请求 `409` 后，可用 `GET /conversations/{id}/messages?clientMessageId=<UUID>` 查询该问题与对应回答。未入库时返回空列表，可手动用同一 ID 重试。若已 `completed` 则恢复结果，仍在 `generating` 时等待状态更新，`cancelled` 或 `failed` 时由用户用新 ID 发起新一轮。客户端不会自动重发生成请求或恢复旧事件流。
