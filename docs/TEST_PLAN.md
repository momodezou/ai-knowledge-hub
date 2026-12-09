# 测试计划

## 测试分层

| 层级 | 重点 | 环境 |
| --- | --- | --- |
| 单元测试 | Session 与 CSRF 校验、服务授权、版本状态、SSE 分帧及取消、文本切分、错误和引用校验 | 注入存储、队列、时钟和模型替身，可离线运行 |
| 集成测试 | Prisma 直连与独立影子库、Cookie 与 Session 生命周期、Outbox 故障恢复、Markdown 原子发布、SSE 终态与引用、Worker 幂等和关停 | 独立 Neon 测试库或分支及专用影子库、Upstash 测试实例或专用测试队列前缀，以及隔离的 OSS Bucket 或前缀 |
| E2E 测试 | 用户及管理员主流程、在线编辑、问答增量展示和停止、代理断连、跨用户权限和来源追溯 | 使用临时测试账号及文档。默认用确定的模型替身，基于单独测试凭据运行真实模型烟雾测试 |

## 关键用例

1. 注册、登录、退出与账号停用。验证 `HttpOnly`、生产 `Secure`、`SameSite=Lax`、`Path=/` 和主机限定，数据库只存 `token_hash`。覆盖绝对过期、登录轮换、当前会话撤销、停用账号批量撤销与重新启用。Vite 和生产同源代理下验证 Origin 精确匹配。检查跨会话、已撤销及密钥轮换前的 CSRF Token 被拒绝，有效会话可通过 `/auth/me` 获取新 Token。
2. 两名普通用户各自创建知识库、上传文档和提问，通过列表、直接 ID、下载、任务查询、引用和统计验证访问隔离。
3. 上传不同支持格式，覆盖超限、空文件、伪造类型、解析失败和无文本 PDF，验证失败提示与重试。
4. 验证 Outbox 与 Markdown 内容、`content_version`、索引状态、任务同事务提交。注入 Outbox 写入失败验证全部回滚。覆盖多个 Dispatcher 并发领取、领取后退出、Redis 成功但发布确认丢失、临时不可用、重复投递、死信重放及已投递作业丢失。旧租约不得提交确认，补投复用同一 `jobId`。
5. 在线创建、查看和编辑 Markdown，覆盖已解析的上传 Markdown、保存冲突与越权。确认旧向量在保存提交后立即退出 RAG。模拟连续编辑、旧作业晚完成、执行租约过期及向量写入失败，验证仅完整当前版本可原子发布。失败后手动重试复用内容版本但创建新任务，重复请求复用在途任务。
6. 验证 PostgreSQL 主版本、pooled/direct SQL 连通性与 `vector` 扩展。用独立影子库验证 `migrate dev` 迁移重放、影子库缺失和同库拒绝，使用 `migrate deploy` 验证生产迁移只需 `DIRECT_URL`。通过 Upstash `rediss://` 验证 TCP TLS `PING`、生产者有限重试及独立 Worker 连接。
7. 检查凭据、模型原始输入和用户私有文档内容不进入错误响应、日志、CI 产物或构建镜像。
8. 验证 Fetch POST 与 `ReadableStream` 能解析跨块 UTF-8 和 SSE 分帧，模型完成前浏览器收到 `message.delta`。15 秒心跳可穿过无缓冲代理且不会当成回答。验证 `message.done` 始终晚于正文与引用提交，数据库写入失败时无完成事件。覆盖跨用户、证据不足、已归档知识库和生成期间文档版本变化。
9. 模拟主动停止、首帧前断线、生成中断线、超时、进程退出和完成与断线竞态。确认 `AbortController` 停止原请求，API 向上游 LLM 传递取消，消息终态仅写一次。验证断线后按 `clientMessageId` 找回：已完成恢复结果，未入库可手动复用同 ID，已取消或失败由用户用新 ID 重试，客户端不自动重发。历史引用按原版本展示，来源删除后标记已移除。
10. 分别从工作区根目录和 API 子目录验证后端、Prisma 读取同一个根 `.env`。验证 Vite 只暴露允许的公开键，Prisma 迁移用 `DIRECT_URL`，应用使用 `DATABASE_URL`。
11. 验证登录限流按账号标识和可信来源 IP 独立生效，并跨 API 副本共享。覆盖伪造转发头、多 IP 尝试同一账号、同 IP 尝试不同账号、`429` 与 `Retry-After`、窗口结束后恢复，以及未知账号、停用账号与密码错误的统一失败响应。
12. 验证 Worker 关停顺序和超时恢复，分别模拟正常排空、活动任务超时与投递在途。验证 BullMQ 终态保留上限、空闲队列清理和相同作业在 Redis 已清理后重投，PostgreSQL 幂等条件仍有效。确认可观测指标覆盖 Redis 用量、失败和 Outbox 积压。

## Task 5.1B-1 注册校验与 HTTP 错误契约

- 离线单元测试覆盖邮箱语法、ASCII 与长度边界、整址小写和 `+`、`.`、`-` 保留，以及密码 NFC、15 与 128 码点边界、非 BMP 字符和空格保留。注册对象只接受 `email`、`password`，缺失、额外字段和非对象请求均返回安全的字段级原因。
- Origin 用例覆盖完整匹配、协议、主机或端口不匹配、缺失、非法 URL 和多值来源。HTTP 测试通过现有测试应用注入业务错误，验证 `400`、`403`、`409`、`413`、`415`、`500` 的响应结构、日志脱敏及 `requestId` 关联，并保留健康检查与 `404` 回归。
- 路由级解析与并发写入测试在 Task 5.1C 接入。

## Task 5.1C 注册业务验收

- 密码测试使用真实 Node.js Argon2id，覆盖随机盐、NFC、非 BMP 字符、保留空格、标准无填充 Base64、异常 PHC 参数、恒时摘要比较和运行异常。哈希并发测试验证两个执行名额、十个等待名额和失败后释放资源。
- 注册 HTTP 测试使用 Prisma 替身，覆盖 `201` 响应白名单、无 Cookie、输入校验、来源、媒体类型、损坏 JSON 与无效 UTF-8、超限和分块请求、`409`、`429` 及内部错误脱敏。并发测试确保两个请求均通过邮箱预查，模拟唯一索引冲突，验证返回 `201` 和 `409`。常规测试应用启动时禁用数据库连接配置。
- 独立真库验收入口为 `pnpm --filter @ai-knowledge-hub/api run test:db:registration --development`。仅在获得授权后执行，使用已核验的 Neon development pooled 目标。验证 HTTP 注册的公开字段、无 Cookie 和 `no-store`，回查 PHC 并检查正确密码可验证、错误密码被拒绝，再验证并发 `201` 与 `409`、单条规范化记录和无 Session。
- 测试在 Prisma `User.create` 成功返回时记录本轮 User ID。清理前关闭测试请求入口并等待已进入的处理器结束，在 `finally` 中仅按记录的 ID 删除 Session 和用户，再按同一批 ID 核对残留。未确认归属的邮箱匹配记录只读报告。离线用例覆盖去重、断连后等待已开始处理的请求、未确认归属的保护、清理失败后的核查，以及 pooled/direct 端点白名单。
- Task 5.1D Recovery 已在获授权的 Neon development 完成真库验收。普通注册 `201`，并发注册各一次 `201` 和 `409`。清理两个已确认用户后，用户、Session、疑似残留均为 0，Prisma 连接已释放。 [本轮验收记录](../logs/daily/2026-12-04.md#task-51d-recovery-注册清理修复与真库验收)

## Task 5.2 登录与 Session

- 离线 HTTP 回归覆盖登录成功、统一 `401`、请求校验、Session 摘要、Cookie、旧会话轮换、过期和撤销、事务失败、来源与 CSRF、退出幂等及健康接口。Redis 测试使用共享替身覆盖双维度并发、窗口预占和释放、来源 IP、`429` 和依赖失败。构建冒烟使用隔离的进程配置，检查生产 Cookie、依赖不可用和弱密钥启动行为。
- 真库入口 `pnpm --filter @ai-knowledge-hub/api run test:db:auth --development` 需要明确的登录与 Session 写入授权。入口固定检查 Neon development pooled/direct 端点，使用真实 HTTP 注册、登录、查询、退出和数据库会话回查。仅用 Redis 替身，清理由测试应用在创建边界确认的 User ID 限定，等待请求结束并复查残留。

## Task 5.2R 认证补强

- 离线覆盖 PostgreSQL 和 Redis 双依赖组合、Redis 单连接、脱敏失败与关停，以及生产启动对 Redis 和两个独立密钥的校验。用户行锁与事务替身模拟登录和禁用的两种顺序，确认重启用账号后原会话仍然无效。HTTP 回归覆盖 Logout 空体、非空体、超大分块与慢请求，以及拒绝后有效会话和 Cookie 未被撤销。
- `test:redis` 是独立的真实 Redis 验收入径，覆盖 TLS、PING、同账号与同 IP 并发、成功释放、失败保留、旧 epoch、固定窗口 TTL、按精确归属清理与关闭连接。执行需要仓库内已审核的开发目标、进程级 `REDIS_URL`、独立执行授权和 `--development`。开发实例的执行结果见 R3 记录。 [执行约定](DEPLOYMENT.md#开发-redis-真库验收)
- `test:db:auth` 是 PostgreSQL + HTTP 集成。它通过真实 HTTP 验证登录和会话，但 Redis 使用替身。该命令与 `test:redis` 都不会由普通 `pnpm test` 调用。

Task 5.2R-Fix 增加 pg 本地协议替身测试，验证挂起查询后的连接关闭、下轮恢复和两项探针超时后返回 `503`。另覆盖 Redis 重连与并发去重、双时钟 Session 和事务回滚、Logout 持续分块与客户端断开，以及 Redis 预登记、权限失败、部分写入、连接中断和精确清理报告。真实 PostgreSQL 的服务端截止时间与真实 Redis 的 ACL、Lua 执行仍需独立验收。

### Task 5.2R-Fix-2 生产限流 Lua

- 普通 Mocha 通过开发依赖 Fengari 执行原样的生产 Lua，Redis 命令由内存替身提供。验证 IP 和账号初始化遇到 `PEXPIRE` 的错误、返回 `0`、异值及成功但实际缺少 TTL，覆盖写权限拒绝、发布失败、删除与补设 TTL 失败、归属冲突和旧计数修复。验证双重补偿失败后，后续请求可用新的临时键成功预占。Fengari 使用 Lua 5.3，测试覆盖脚本控制流，目标服务行为需另行验证。
- 真 Redis 故障注入入口是 `pnpm --filter @ai-knowledge-hub/api run test:redis:faults --development`。它和 `test:redis` 共用已审核的开发目标清单和精确归属清理。仅在单独授权后使用清单内的开发端点。注入只影响测试脚本本次执行的命令结果，运行后核对测试键清零。开发验收需核对 Lua 的 `redis.acl_check_cmd` 可用性、`RENAMENX` 的 TTL 转移和计数键权限。 [执行约定](DEPLOYMENT.md#开发-redis-真库验收)

## Task 5.3 前端认证

- Vitest 与 Vue Test Utils 使用 Axios 替身覆盖注册、登录、会话恢复和退出。并发启动检查共享一次 `GET /auth/me`。跨会话的迟到 `401` 保留新登录状态。受保护写入使用内存中的 CSRF Token，登录和注册不附加该请求头，退出请求体为空。
- 路由和页面用例覆盖受保护入口、已登录访客页跳转、站内返回地址、离线恢复提示、重复提交防护、`429 Retry-After` 和 `503` 提示。注册测试验证邮箱规则和 NFC 规范化后的码点边界，保留密码空格，确认密码仅参与本地校验。
- 运行 Web TypeScript、Vitest、生产构建和根工作区 API 回归。真实 Cookie 与基础设施集成仍按后端验收流程独立核验。

## Task 5.4A 多标签页认证状态同步

- 用两个独立 Pinia Store 验证登录和退出成功后仅发送 `SESSION_CHANGED` 或 `SESSION_ENDED`。接收方用 `GET /api/v1/auth/me` 获取用户和 CSRF Token，退出通知立即清除两者。覆盖会话轮换、失败操作和注册不广播、未知消息忽略、单 Store 单通道及销毁时关闭通道。
- 用可控的请求完成顺序覆盖启动检查与重复变更通知交叠、重复退出通知、迟到的成功响应和 `401`。后发生的会话变更优先，网断时显示可重试的不可用状态。通道不存在或构造失败时验证本地认证流程。
- 路由集成测试在 jsdom 中通过 Node.js 原生 `BroadcastChannel` 与 Axios 替身验证接收方回到原工作区、展示更新后的用户、受保护写入带新 Token，以及退出后回到登录页。运行 Web Vitest、TypeScript 和生产构建。

## Task 5.4B 认证表单重复提交防护

- Vitest 和 Vue Test Utils 使用挂起的 Axios 请求覆盖鼠标连点及直接触发表单 `submit`。登录和注册在请求完成前各只发送一次 API 请求，提交按钮禁用，表单标记为忙碌。
- 验证登录成功后结束提交状态并返回工作区，`401` 或 `503` 失败后显示错误、恢复按钮并允许重新提交。注册返回 `409` 后显示邮箱错误并允许重试，成功后跳转到登录页。
- 使用 Fake Timers 验证 `429 Retry-After` 倒计时。截止前重复点击和提交均不会增加请求次数。倒计时结束时按钮恢复可用，用户再次提交后才发起下一次登录请求。

## Task 5.4D-R2 Upstash Lua 兼容性

- Fengari 执行生产脚本，覆盖 ACL 检查允许、拒绝、缺失和返回类型异常。故障注入覆盖新计数 `SET NX PX`、遗留 TTL 修复、`PTTL`、`RENAMENX`、`DEL` 和既有计数 `SET XX KEEPTTL`。核对临时键创建时带 TTL、清理失败后仍会过期、IP 已扣时保留计数以及失败关闭。
- 回归检查账号与 IP 阈值、并发预占、固定 TTL、`Retry-After`、旧 Hash 转换、旧 epoch 和重复释放。HTTP 与服务替身覆盖 `503` 契约、脱敏分类和释放失败时保留主操作异常。
- 真实开发实例需另行验证 `SET NX PX`、`SET XX KEEPTTL` 和 `RENAMENX` 的组合，以及并发、重复释放和精确归属清理。真库入口的归属登记兼容 ACL 函数缺失，本阶段只执行离线测试。 [执行约定](DEPLOYMENT.md#开发-redis-真库验收)

### Task 5.4D-R2-FIX 复审整改

- 模拟仅账号 `RENAMENX` 目标键被拒，确认脚本在写入 IP 前失败。内存移除账号权限预检并重复运行该断言，确认能够检出回归。
- 驱动替身覆盖 Lua 脚本内命令和键权限拒绝、原生 `NOPERM` 及普通 Lua 错误。API 启动测试以合成数据通过 ioredis 内存流发送 `AUTH` 与 `EVAL`，验证精确和通配符 `DEBUG` 下敏感参数不可见，同时保留应用调试日志。
- 故障验收包装脚本返回预期 `RENAMENX` 的命中状态和 `DEL` 尝试状态。离线验证提前 `SET` 失败时标志未命中，以及验收断言拒绝提前失败和遗漏 `DEL` 的情况。发布前演练关闭登录入口、排空旧版、切换和回滚的检查顺序。 [发布检查](DEPLOYMENT.md#登录限流格式切换与回滚)

### Task 5.4D-R2-FIX2 临时键 TTL 补偿

- 用 Fengari 注入 `SET NX PX` 确认成功但 `PTTL` 返回 `-1`，确认临时计数禁止发布。覆盖 `DEL` 成功，以及 `DEL` 被拒后 `PEXPIRE` 恢复有界 TTL 的 IP 和账号分支。核对账号发布失败时保留已经完成的 IP 计数。
- 覆盖 `PEXPIRE` 被拒、确认成功但未设置 TTL、最终 `PTTL` 报错或超过窗口。只有复核证明有界才报告有界残留，无法证明时记录 `staging_ttl_unverified` 并保持脱敏 `503`。已证实有界的残留沿用原 TTL。
- 回滚验收遍历账号键名 `akh:{login}:v1:account:*`，以值是否为 `v2:` 字符串格式判定，保留真实 Redis 检查作为独立验收。 [部署检查](DEPLOYMENT.md#登录限流格式切换与回滚)

### Task 5.4D-R3-1 开发 Redis 离线安全预检

- 目标守卫校验固定开发主机、TLS、显式端口、密码及唯一的 `--development` 参数。离线用例拒绝生产运行模式、其他主机或端口、非 TLS、缺少密码和环境变量覆盖。
- 验收脚本将使用同一连接验证 TLS 证书、AUTH、PING、EVAL 和 Lua ACL 函数的可用性。主脚本执行生产 Lua，覆盖 `SET NX PX`、`RENAMENX` 发布后立即存在的 TTL、`SET XX KEEPTTL` 保留窗口、`PTTL`、`PEXPIRE`、IP 与账号并发、旧 epoch 和重复释放。
- 故障脚本验证 IP 和账号发布失败、已有 IP 额度保留及临时键清理。TTL 补偿场景模拟 `PTTL=-1` 和 `DEL` 拒绝，在可用场景实际调用 `PEXPIRE`，在另一个场景模拟补偿与最终读回失败。两种场景均使用实际带 TTL 的测试键，并校验故障命中、生产分类和实际 TTL 是否变化。验收通过注入模拟权限拒绝和永久键读数，离线故障测试覆盖实际无 TTL 的键模型。
- 离线测试覆盖 UUID 命名空间、归属冲突、登记 TTL、误报成功的 TTL 修复、部分写入、断连、清理失败与关闭验证。两项真库入口均在 `finally` 中核对本轮精确键是否清零。任何残留或无法核实均令验收失败。 [执行约定](DEPLOYMENT.md#开发-redis-真库验收)

### Task 5.4D-R3 开发 Redis 验收与认证收尾

| 范围 | 实际执行结果 |
| --- | --- |
| `test:redis --development` | 真实开发 Redis 校验证书、AUTH、PING、EVAL，Lua ACL 函数返回 `nil`。生产 Lua 通过账号和 IP 限流及并发、固定窗口 TTL、预占释放、旧 epoch 和重复释放检查 |
| `test:redis:faults --development` | 在真实开发 Redis 上运行 Lua，注入发布失败、清理命令拒绝和 TTL 读数异常。验证已完成的 IP 预占、实际 TTL、真实 `PEXPIRE` 补偿和模拟补偿失败分支 |
| 测试清理 | 两项入口各自验证精确测试键残留为 0，随后验证连接释放 |
| 根目录 `pnpm test` 与 `pnpm build` | API Mocha 240 项和 Web Vitest 43 项通过。API、Worker 入口与 Web 生产构建检查通过 |

权限拒绝和异常 TTL 读数由验收脚本注入，故障用例保留临时键的实际过期时间。生产代理、发布切换和 Neon 联合验收各自沿用独立验收范围。 [开发日志](../logs/daily/2026-12-05.md#task-54d-r3-redis-集成验收与认证收尾)

## Task 6 知识库管理

**阶段验收完成。**

- API HTTP 测试沿用真实 Session 校验、Origin、CSRF 和错误过滤，Prisma 使用内存替身。验证创建、详情、编辑、重复名称、按名称搜索、同一更新时间的游标分页、归档筛选和重复归档。用两个用户检查列表、详情、编辑和归档隔离，覆盖失效会话、错误 CSRF、非法输入和资源不存在。
- Web Vitest 使用 Axios 替身覆盖列表、搜索、归档筛选和分页，创建与编辑、归档确认、错误与重试、请求在途禁用和重复提交。工作区路由测试验证切换用户与退出后清除列表、搜索状态并丢弃迟到的上一用户请求。
- 2026-12-05 根目录回归为 API Mocha 247 项、Web Vitest 49 项全部通过。API、Worker 和 Web 类型检查及根目录生产构建通过。Prisma 模型校验通过，迁移 SQL 与离线模型差异一致。最终交付沿用上述结果。 [离线验证记录](../logs/daily/2026-12-05.md#task-6-知识库管理)
- 已获授权在 Neon development 执行 `migrate deploy`。核对迁移历史、知识库列、外键和组合索引，`users`、`sessions` 的列、约束和索引与迁移前一致。 [数据库迁移](DATABASE.md#task-6-知识库迁移)
- 通过实际 Vite 代理和 Midway HTTP 路由验证两个独立用户的创建、列表、详情、字面搜索、同一时间戳下的游标分页、编辑、归档筛选及重复归档。验证匿名和缺失 CSRF 被拒绝，跨用户读取、编辑和归档返回 `404`，归档后普通编辑返回 `409`。
- 按已确认 ID 删除 4 个测试知识库、2 个 Session 与 2 个临时用户。三类残留和未确认记录均为 0，监听器与 Prisma 连接均已关闭。就绪探针使用真实 Neon 和 Redis 替身，经 `503` 后重查返回 `200`。 [验收记录](../logs/daily/2026-12-05.md#task-6-最终验收)
- 2026-12-06 用户确认真实桌面与移动浏览器人工验收全部通过，验收范围包括布局、键盘操作、表单与归档反馈、加载更多及两账号的数据隔离。 [浏览器验收记录](../logs/daily/2026-12-06.md#task-6-最终交付)
- PostgreSQL 就绪探针偶发连接超时，重试后就绪检查恢复，保留为运行观察项。 [真实环境验收记录](../logs/daily/2026-12-05.md#task-6-最终验收)

## Task 7 文档管理与 Markdown 编辑

**阶段验收完成。**

- API HTTP 使用真实 Midway 路由、Session 校验、Origin、CSRF 和错误过滤，Prisma 使用离线事务替身。覆盖六条接口、稳定分页、名称字面搜索、空正文、UTF-8 大小与 JSON 转义边界、软删除、知识库计数和归档只读。模拟相同预期版本的并发保存，以及正文版本、任务和 Outbox 写入失败后的整体回滚。
- Web 使用 Vue Router 与 Axios 替身覆盖列表、搜索和分页、创建后跳转、原文和安全预览、重复提交防护、保存失败和版本冲突保留草稿、离开提醒、删除确认及切换用户后的旧响应隔离。
- 2026-12-06 离线检查全部通过，包括 Prisma schema 校验、Client 生成、schema-to-schema 迁移 SQL 比对、API 255 项与 Web 54 项测试、API/Worker/Web TypeScript 检查和根目录生产构建。本次真实业务验收沿用已有全量回归和构建结果。 [离线验证记录](../logs/daily/2026-12-06.md#task-7-文档管理与-markdown-在线编辑)

### Task 7 Neon Development 真实验收

- 应用唯一待执行迁移并核验四张新表、复合外键和部分唯一索引。迁移前后用户、Session、知识库数据行数及摘要一致。 [数据库迁移](DATABASE.md#task-7-文档与-markdown-迁移)
- 两个测试账号通过 Vite 代理完成 Markdown 创建、列表、字面搜索、同时间戳分页、读取与保存，核对版本历史、知识库计数、软删除与跨用户 `404`。成功写入的索引任务为 `queued`，Outbox 为 `pending`，`indexedVersion` 为 `null`。
- 创建和保存分别在 Outbox 写入阶段触发真实外键错误，验证整体回滚。同一 `expectedContentVersion` 的并发请求分别返回 `200` 和 `409 DOCUMENT_VERSION_CONFLICT`，并发读取的正文与返回版本匹配。
- 文档事务先持锁时，归档所需的行锁以 `NOWAIT` 返回 `55P03`，释放后真实 HTTP 归档成功。归档先持锁时，确认保存请求在 PostgreSQL 等待该测试事务，归档提交后保存返回 `409`。归档后读取通过，创建、保存和删除被拒绝。 [真实验收记录](../logs/daily/2026-12-06.md#task-7-数据库迁移与真实业务验收)
- 各测试轮次按创建时确认的资源 ID 和归属清理。七类记录及未确认记录均为 0，Prisma、PostgreSQL 连接和本地监听器均已释放。API 和 Vite 代理的存活检查通过，代理就绪检查使用真实 PostgreSQL 和登录 Redis 替身。PostgreSQL 就绪检查偶发超时继续观察。 [真实验收记录](../logs/daily/2026-12-06.md#task-7-数据库迁移与真实业务验收)

### Task 7 浏览器人工验收

2026-12-06 用户确认浏览器人工验收全部通过。 [最终交付记录](../logs/daily/2026-12-06.md#task-7-最终交付)

1. 使用本地 API 和 Vite 开发环境，保持浏览器来源与 `APP_ORIGIN` 一致。打开 `http://localhost:5173/app`，从知识库卡片进入文档列表及编辑器。
2. 使用专用测试知识库创建 Markdown 文档，验证数量、搜索及加载更多。输入标题、列表和代码块，切换原文、预览与分屏。保存后刷新，核对正文、版本及「待索引」。
3. 两个标签页同时打开同一版本，先保存其中一个，再保存另一个。确认第二个保留草稿并提示冲突。编辑后通过面包屑离开，确认可取消离开并继续编辑。
4. 取消一次删除，再确认删除，检查列表和计数更新。归档知识库后从「已归档」进入，确认历史文档可读。使用独立浏览器会话登录第二个测试账号，确认无法通过直达链接打开第一个账号的文档。

## Task 8 BullMQ 与 Outbox Dispatcher

- 普通 `pnpm test` 使用隔离替身覆盖有界领取、同 ID 恢复、投递重试、确认丢失和死信对账。Redis 查询失败与确认 Job 缺失分别验证。执行侧验证终态、过时资源、重复执行、过期令牌与保存失败重试。关停测试验证停止领取并排空已经开始的投递。
- 任务查询通过真实 HTTP 路由验证 Session 和双用户归属，覆盖软删除后 `404`。Web 验证真实状态、任务刷新和离开时取消。
- 独立验收入口支持 `--dry-run` 离线核对开发目标与隔离范围。获授权后，`--development` 使用专属队列和测试资源。 [执行说明](DEPLOYMENT.md#文档队列与验收)
- 2026-12-06 根目录回归通过 API 270 项和 Web 55 项。API、Worker、Web 与独立验收入口 TypeScript 检查、根目录生产构建和冻结锁文件离线安装通过。 [开发日志](../logs/daily/2026-12-06.md#task-8-bullmq-与-outbox-dispatcher)
- 编译后的 Worker 在默认门禁下正常退出。使用临时内存 PostgreSQL（PGlite）验证实际领取、租约恢复、投递确认恢复、执行令牌保护、过时任务收尾及缺失 Job 对账 SQL。
- Task 12.3 Phase 3.1 用 PGlite 验证同归属 A/B 事件。白名单仅包含 A 时，初次领取、过期投递恢复、对账和持有效令牌的写回都保持 B 原样。空白名单拒绝初始化，全局模式可处理 A 与 B。离线索引用例使用确定性 Embedding 替身，直接调用 `DocumentProcessor` 模拟两次交付，验证原 `TaskStore.finish` 发布向量及 `indexedVersion`。Phase 3.2 随后通过真实 BullMQ 退避和 Neon 发布计时验收。 [Phase 3.2 记录](../logs/daily/2026-12-09.md#task-123-phase-32-真实-bullmq-隔离集成验收)

### Task 8 开发环境集成验收

- 2026-12-06 验证 Neon Development pooled/direct 和 3 条迁移校验值，确认开发 Upstash TCP TLS `PING` 及 BullMQ 6.7.12 的真实 Queue 与 Worker 兼容性。未执行迁移。隔离处理器首轮主动报错，真实队列重试后完成。使用同一 Outbox ID 重复提交，验证仅执行两次，分别对应首次失败和一次重试。两次执行持有不同令牌，最终任务 `succeeded`、Outbox `published`、执行与投递租约清空，测试文档 `indexedVersion` 为空。
- 根 `pnpm dev` 启动 API 和 Web，健康接口和 Vite 代理返回 `200`。代理上的任务 API 返回测试文档持久化的 `queued`、`succeeded` 和 `processingAvailable=false`。独立 Worker 命令验证默认门禁退出。文档页面补充回归后定向测试 7 项通过，覆盖列表及编辑器显示待索引，编辑器查询一次后停止轮询。
- 先关停测试 Dispatcher 和 Worker，再清理。用户、Session、知识库、文档、Markdown 版本、任务、Outbox 和专属 Redis 队列键残留均为 0。快照核对已有 2 篇文档、5 个任务和 5 条 `pending` 事件一致。 [本轮验收记录](../logs/daily/2026-12-06.md#task-8-真实集成验收)

### Task 8 浏览器人工验收

2026-12-06 用户确认浏览器人工验收全部通过。Task 8 阶段验收完成，沿用 API 270 项、Web 55 项全量测试、文档页 7 项定向测试、TypeScript 检查、生产构建及真实 BullMQ 集成结果。原有业务数据保持不变，测试资源零残留。 [最终交付记录](../logs/daily/2026-12-06.md#task-8-最终交付)

1. 通过根目录 `pnpm dev` 启动 API 和 Web，打开 `http://localhost:5173/app`，使用自己的开发账号进入已有待索引 Markdown 文档所在的知识库。
2. 核对文档列表和编辑器均显示「待索引」及「后台索引将在后续模块接入」。无需新建或保存文档。
3. 在开发者工具 Network 中按 `/api/v1/tasks/` 筛选，从列表打开编辑器。已有任务时应查询一次，响应包含 `status: queued` 和 `processingAvailable: false`。等待至少 15 秒，确认无后续轮询，再返回列表。

## Task 9 Embedding、文本分块和语义搜索

- 离线回归覆盖中英文、Unicode、标题路径、代码围栏、超长拆分、预算上限及空内容。Fetch 替身覆盖批次顺序、响应校验、认证与上游错误、超时、取消和关闭模型门禁。
- 用事务替身验证 Worker 批次失败时无发布、完整发布和向量写入失败回滚。覆盖保存新版本、删除、归档及替换或到期的执行令牌。检索检查 SQL 参数绑定、旧版本、文档状态、知识库、用户与模型隔离，并发超限和查询取消。
- HTTP 用例验证 Session、Origin、CSRF、验证错误及搜索禁缓存，并发重试复用任务且失败时回滚。Web 用例验证两种搜索入口、加载、空结果、错误、来源导航、重试及切换知识库时取消请求。
- 离线比较当前 Schema 与 Task 8 基线。本轮校验迁移结构、Prisma Client 生成、冻结锁文件及 API、Worker、Web 的测试和构建。真实数据库事务及 pgvector 算子结果由独立集成入口验证。
- 隔离真库验收已获授权并完成，确认测试资源零残留。浏览器验收覆盖索引状态变化、空白文档、失败后主动重试、搜索并打开来源、切换知识库和删除或归档后的检索屏蔽。 [验收入口](DEPLOYMENT.md#task-9-索引验收与启用)
- 集中验收先发送两条合成短文本验证真实批次响应。隔离链路使用 Vue 计算属性、PostgreSQL 事务和 BullMQ 异步任务三份资料，记录三类自然语言问题的相关性排名和真实分值，并验证相等距离的 UUID 排序和模型过滤。已覆盖的并发重试、过期执行令牌及注入故障继续以离线结果为证据。 [执行顺序](DEPLOYMENT.md#task-9-索引验收与启用)
- 2026-12-07 真实预检与隔离索引共 8 次 Embedding 调用、259 Token。三篇合成 Markdown 及一个新版本均发布一条 1024 维分块，任务和 Outbox 进入预期终态并释放租约。三个问题的正确主题均排名第一。真实 pgvector 验证 Top K、同分排序、模型过滤、版本隔离、跨用户和知识库隔离、软删除与归档。业务快照一致，八类数据库测试记录和专属 Redis 键残留均为 0。 [实际检索分值与资源核验](../logs/daily/2026-12-07.md#task-9-集中验收)
- 本地烟测覆盖 API、Web、代理健康接口、匿名搜索的 `401` 与 `no-store`，以及关闭门禁时默认 Worker 正常退出。缺少模型配置的提示、主动重试及过期执行者由既有离线测试覆盖。
- 2026-12-07 用户确认浏览器人工验收全部通过。正常业务队列已启用，8 条原有积压已结算，2 条成功发布，6 条以 `TASK_SUPERSEDED` 结束。统计投递失败时按 Outbox 错误码区分，6 条过时或不可用资源的结算计为 0 条实际投递失败。最终交付沿用 API 289 项、Web 60 项、类型检查、生产构建及真实验收结果。
- 迁移前内存快照随首次状态检查中断而丢失。迁移及表结构经只读复核通过，完整业务摘要比对覆盖隔离验收前后。Neon Development 偶发连接超时保留为观察项。 [最终交付记录](../logs/daily/2026-12-07.md#task-9-最终交付)

## Task 10 非流式 RAG 与对话

- Provider 用 Fetch 替身覆盖请求参数、用量、响应截断、认证、限流、网络错误、取消与超时。Prompt 测试覆盖 Unicode 预算、完整轮次、文档注入边界和当前来源编号。
- 使用进程内 PGlite PostgreSQL、pgvector 和本机回环端口运行真实 Prisma 查询与 SQL。运行迁移链，结合确定性模型替身覆盖语义检索、对话分页和归属、已归档历史、软删除、并发占位、超期回收、引用 FK 清理、事务回滚及上下文变化。
- 浏览器自动化使用 Axios 替身，验证一次发送、完整回答和清洗后的 Markdown、更新或移除的来源、按客户端 ID 恢复和切换对话时取消。
- 2026-12-07 真实集中验收验证了 SiliconFlow Chat Completion 与 Embedding、只读预检和唯一新增迁移。合成问答涵盖两轮有效回答、实际版本引用、有资料但证据不足、空库固定答复、恢复历史和跨用户拒绝。在真实 PostgreSQL 上使用模型替身验证旧上下文发布失败与历史引用的 SET NULL。并发、超时、事务错误及客户端取消由离线测试覆盖。 [验收记录](../logs/daily/2026-12-07.md#task-10-真实-rag-集中验收)
- 用户确认桌面浏览器人工验收全部通过。验收涵盖从文档页进入问答、创建和管理对话、多轮问答、引用导航、刷新恢复、依据不足、停止与重新提问，以及归档历史和来源变更。Task 10 阶段验收完成。 [浏览器验收步骤](DEPLOYMENT.md#task-10-rag-验收)
- 2026-12-08 最终离线复验通过。根目录 `pnpm test` 通过 API 305 项和 Web 64 项，API、Worker、Web TypeScript 检查、根目录 `pnpm build`、Prisma Schema 校验及 Git 空白检查通过。 [最终交付记录](../logs/daily/2026-12-07.md#task-10-最终交付)

## Task 11 流式 RAG

- Provider 使用 Fetch 和流替身验证 UTF-8 分片和连续帧、`finish_reason`、`[DONE]`、模型异常、非正常关闭、超时与取消。真实上游未报告的用量保留为空。
- API 通过本机 HTTP 和进程内 PostgreSQL 验证 Session、Origin、CSRF、跨用户拒绝及两个入口共用的去重与并发门禁。测试在增量发送后读取占位，确认正文和引用为空，再验证 `message.done` 对应的事务结果可立即读回。引用非法、文档版本变化及引用写入事务回滚时只收到一个终止错误。主动停止或关闭响应连接会取消模型并保留已结算的状态。
- Web 使用 SSE 字节流替身验证 LF、CRLF 和 CR、多个合并事件、跨分片中文、未完成帧和中途取消。页面验证单次 POST、纯文本预览、终态 Markdown 和引用、停止和换页、断线后查询已持久化回答、错误反馈及刷新恢复。
- 最终离线复验使用独立 pnpm 12.17.0。根目录 `pnpm test` 通过 API 312 项和 Web 70 项。API、Worker、Web TypeScript 检查、Prisma Schema 校验及根目录 `pnpm build` 均通过。
- 2026-12-08 集中验收在隔离 HTTP API、真实 SiliconFlow 和 Neon Development 上通过，真实模型调用 2 次。正常流含中文增量、`stop` 和 `[DONE]`，第二连接在完成事件后读回正文与引用。主动取消中断真实上游，数据库保留取消终态。引用写入回滚和来源版本变化使用模型替身在真库验证，业务摘要一致，测试记录零残留。 [集中验收记录](../logs/daily/2026-12-08.md#task-11-真实集中验收)
- 用户确认桌面浏览器人工验收全部通过。Task 11 阶段验收完成。 [最终交付](../logs/daily/2026-12-08.md#task-11-最终交付)

## Task 12 统计与管理端

- API 使用 PGlite 重放迁移，验证用户聚合隔离、软删除历史、Asia/Shanghai 日界和零值补齐、管理员 Session 和角色检查、Origin/CSRF、同状态幂等、会话撤销、启用后旧 Session 失效，以及审计写失败时的事务回滚。
- 使用带微秒的固定数据验证组合游标，覆盖邮箱搜索、审计筛选、失败任务公开字段和非法分页参数。对个人汇总、趋势、系统汇总以及用户、失败任务、审计三种分页 SQL 运行 `EXPLAIN ANALYZE`。真实数据分布和真实开发库的查询计划在单独验收阶段核对。
- Provider 与队列替身验证调用关联、实报用量、取消、超时、写入失败、容量限制与关停。Web 验证图表输入数据、加载、空结果、异常与重试、管理员导航及直达保护、启停、游标和筛选。
- Task 12.2 已核验 Neon Development 迁移、真实统计和管理员接口、AI 用量及故障隔离。当时使用隔离投递适配器验证真实模型与数据库发布。Task 12.3 随后通过真实 BullMQ、默认 Worker 处理链及浏览器人工验收。 [Task 12.2 集中验收记录](../logs/daily/2026-12-08.md#task-122-真实集中验收) · [Task 12.3 最终验收](../logs/daily/2026-12-09.md#task-123-final-acceptance)
- 最终交付重新运行根目录测试，API 323 项和 Web 75 项通过。API、Worker、Web TypeScript、Prisma Schema 和生产构建通过。Worker 任务锁的回归断言通过，锁与用量日志的任务外键兼容。 [最终交付](../logs/daily/2026-12-08.md#task-12-最终交付)

### Task 12.3 最终验收

| 阶段 | 结果 |
| --- | --- |
| Phase 3.2 | 完成。真实 BullMQ 通过白名单领取、对账、同 ID 去重、过期租约恢复及失败退避重试验证，隔离资源零残留 |
| Phase 4 | 完成。默认 Worker 处理链在隔离范围完成真实索引、语义搜索和 AiLog 核对。`TaskStore.finish()` 耗时 2,094.7 ms，默认 5 秒事务内未发生 `P2028`。真实 Embedding 调用 2 次，共 41 Token |
| Phase 5 | 完成。用户确认人工验收 25/25 PASS，覆盖业务主流程、桌面端、移动端及 Network 检查 |

最终仓库检查通过 API 329 项、Web 75 项，API 总数含 Worker 专项 30 项。API、Worker、Web 与两个验收脚本的 TypeScript 检查、Prisma Schema 校验及生产构建均通过。Vite 统计页面产物为 539.50 kB，保留非阻塞体积告警。Task 13 以 Task 12.3 提交 `0aec72a` 为基线。 [人工验收](../logs/daily/2026-12-09.md#task-123-phase-5-人工验收) · [最终验收摘要](../logs/daily/2026-12-09.md#task-123-final-acceptance)

## Task 13 联调与回归测试

- 根目录 `pnpm test` 包含六条离线 HTTP 集成用例，覆盖独立用户的权限隔离、当前版本向量发布和检索、带引用的 SSE 追问与历史、断开后的生成结算、管理员权限及审计，以及非法输入和上游异常的脱敏错误。PGlite 在内存中初始化，使用本地 SQL 迁移文件。模型、登录限流连接和 BullMQ 运输由确定性替身提供，Dispatcher、DocumentProcessor 和 TaskStore 发布事务使用实际实现。
- Worker 专项验证全局与白名单领取、同 ID 投递、确认丢失和失败退避、投递及执行租约恢复、旧版本和删除归档保护、发布回滚、幂等和有序关停。真实 Redis 投递、消费和模型烟雾属于独立环境验收。
- 浏览器入口使用 Node.js 原生 WebSocket 和 Chromium DevTools 协议。项目已有 Mocha 和本机 Edge，可复用它们验证生产 Web 页面与真实本机 API 的衔接。Playwright 可为以后需要浏览器版本锁定和多引擎 CI 时提供覆盖，本轮沿用已安装浏览器，依赖和锁文件维持现状。
- 运行浏览器用例前，执行 `pnpm build`，将 `TASK13_BROWSER_PATH` 指向本机 Chromium 或 Edge 可执行文件，再执行 `pnpm --filter @ai-knowledge-hub/api run test:e2e:browser`。使用临时浏览器配置与回环端口，关闭后清理。默认 CI 的 `pnpm test` 可独立执行，浏览器用例可在已安装浏览器的 CI 环境显式运行。
- PDF、TXT 上传、OSS、AI 摘要仍属后续范围。 [本轮结果](../logs/daily/2026-12-09.md#task-13-联调与回归测试)

## 验收标准

- Day 1 检查根文件、工作区匹配规则、Node.js 版本声明、文档链接、Git 忽略规则和设计一致性。应用接入后运行 `pnpm typecheck`、`pnpm lint`、`pnpm test` 和 `pnpm build`，云环境验收运行 `pnpm check:infra`。各入口接入阶段见 [15 天开发计划](DEVELOPMENT_PLAN.md)。
- 上线候选版本通过类型检查、构建、相关单元与集成测试，以及认证、上传、在线 Markdown、摘要、RAG SSE、对话、统计、管理端的核心 E2E。
- 隔离环境迁移和服务就绪检查通过。跨用户权限、密钥泄露、迁移失败和任务数据不一致均阻止上线。
- 测试报告列出已运行场景、失败与受环境限制的验证。共享 CI 测试只使用专用测试数据和凭据。
