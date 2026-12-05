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

## 验收标准

- Day 1 检查根文件、工作区匹配规则、Node.js 版本声明、文档链接、Git 忽略规则和设计一致性。应用接入后运行 `pnpm typecheck`、`pnpm lint`、`pnpm test` 和 `pnpm build`，云环境验收运行 `pnpm check:infra`。各入口接入阶段见 [15 天开发计划](DEVELOPMENT_PLAN.md)。
- 上线候选版本通过类型检查、构建、相关单元与集成测试，以及认证、上传、在线 Markdown、摘要、RAG SSE、对话、统计、管理端的核心 E2E。
- 隔离环境迁移和服务就绪检查通过。跨用户权限、密钥泄露、迁移失败和任务数据不一致均阻止上线。
- 测试报告列出已运行场景、失败与受环境限制的验证。共享 CI 测试只使用专用测试数据和凭据。
