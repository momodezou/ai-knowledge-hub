# 开发日志

## Daily Logs

`daily/` 按任务记录实际产出、验证结果和待办。当日记录使用 `YYYY-MM-DD.md`，日期无法确认的历史补录使用 `day-NN.md`。同日继续工作时更新当天文件。记录明确注明仅设计、已实现、已验证或待审核，测试结果注明是历史记录还是本次执行。

- [Day 1 工作区、设计与 API 基线](daily/day-01.md)
- [Day 2 Neon 连接与 readiness](daily/day-02.md)
- [2026-12-03 影子库、初始迁移与日志启用](daily/2026-12-03.md)
- [2026-12-04 注册、登录、Session 与前端认证](daily/2026-12-04.md)
- [2026-12-05 多标签页认证状态同步](daily/2026-12-05.md)
- [2026-12-06 Task 6 知识库管理最终交付](daily/2026-12-06.md)
- [2026-12-07 Task 9 文档向量交付](daily/2026-12-07.md#task-9-最终交付) · [Task 10 非流式 RAG 最终交付与 2026-12-08 复验](daily/2026-12-07.md#task-10-最终交付)
- [2026-12-08 Task 11 SSE 流式问答最终交付](daily/2026-12-08.md#task-11-最终交付) · [离线验证](daily/2026-12-08.md#task-11-sse-流式智能问答) · [真实集中验收](daily/2026-12-08.md#task-11-真实集中验收)
- [2026-12-08 Task 12.1 统计与管理员后台方案](daily/2026-12-08.md#task-121-统计与管理员后台方案) · [Task 12.2 离线实施](daily/2026-12-08.md#task-122-统计与管理员后台) · [真实集中验收](daily/2026-12-08.md#task-122-真实集中验收) · [最终交付](daily/2026-12-08.md#task-12-最终交付)
- [2026-12-09 Task 12.3 Phase 2 恢复本地开发服务](daily/2026-12-09.md#task-123-phase-2-恢复本地开发服务) · [Phase 3 隔离 BullMQ 验收预检](daily/2026-12-09.md#task-123-phase-3-隔离-bullmq-验收预检) · [Phase 3.1 Dispatcher Outbox 精确隔离整改](daily/2026-12-09.md#task-123-phase-31-dispatcher-outbox-精确隔离整改)
- [2026-12-09 Task 12.3 Phase 3.2 真实 BullMQ 隔离集成验收](daily/2026-12-09.md#task-123-phase-32-真实-bullmq-隔离集成验收)
- [2026-12-09 Task 12.3 Phase 4 真实模型索引闭环验收](daily/2026-12-09.md#task-123-phase-4-真实模型索引闭环验收)
- [2026-12-09 Task 12.3 Phase 5 人工验收](daily/2026-12-09.md#task-123-phase-5-人工验收) · [Task 12.3 Final Acceptance](daily/2026-12-09.md#task-123-final-acceptance)
- [2026-12-09 Task 13 联调与回归测试](daily/2026-12-09.md#task-13-联调与回归测试)

## Architecture Decisions

`decisions/` 使用 `NNNN-topic.md`，每条记录包含背景、决策、影响和状态。`Proposed` 表示仍待确认，`Accepted` 表示设计已明确采用。实施与验证情况在正文单独说明。

- [0001 工作区与技术栈](decisions/0001-monorepo-and-stack.md)
- [0002 API 与 Worker 进程](decisions/0002-api-and-worker-processes.md)
- [0003 Prisma 7 与数据库连接](decisions/0003-prisma-and-connections.md)
- [0004 Neon 开发与影子环境隔离](decisions/0004-neon-environment-isolation.md)
- [0005 Cookie Session 认证](decisions/0005-cookie-session-authentication.md)
- [0006 SSE 与 Transactional Outbox](decisions/0006-sse-and-transactional-outbox.md)
- [0007 登录限流使用独立 Redis 连接与原子预占](decisions/0007-login-rate-limiter.md)
- [0008 独立限流密钥、账号锁定风险与代理边界](decisions/0008-auth-hardening.md)
- [0009 Upstash Lua 兼容与限流计数器 TTL](decisions/0009-upstash-lua-counter-compatibility.md)
- [0010 Markdown 向量索引与精确语义检索](decisions/0010-document-embedding-and-retrieval.md)
- [0011 非流式 RAG 与持久化生成生命周期](decisions/0011-rag-generating-turns.md)
- [0012 用户统计、账号审计与 AI 用量日志](decisions/0012-statistics-and-admin-logging.md)

## Issues

`issues/` 使用 `NNNN-topic.md`，记录现象、影响和处理过程。`Open` 表示仍需处理，`Deferred` 表示暂缓处理，`Resolved` 表示当前问题已解决。临时绕过且仍会复现的问题保持 `Open`。根因未知时写明已知证据和未确认的部分。

- [0001 NVM 信任检查拦截 pnpm](issues/0001-nvm-pnpm-trust.md)（Open）
- [0002 pg 的 SSL 模式兼容提示](issues/0002-pg-ssl-mode-warning.md)（Deferred）
- [0003 Vite 生产构建包体积警告](issues/0003-vite-chunk-size-warning.md)（Deferred）
- [0004 Neon 分支归属需要人工核验](issues/0004-neon-branch-verification.md)（Resolved）
- [0005 Prisma 初始迁移预览的数据库副作用](issues/0005-prisma-migration-preview.md)（Resolved）
- [0006 Koa 请求体解析异常状态丢失](issues/0006-koa-body-parser-status.md)（Resolved）
- [0007 注册集成测试清理未按本轮用户 ID 限定](issues/0007-registration-fixture-cleanup.md)（Resolved）
- [0008 登录限流开发 Redis 真库验收](issues/0008-redis-rate-limit-integration.md)（Resolved）
- [0009 生产反代客户端 IP 信任边界待确认](issues/0009-trusted-proxy-rollout.md)（Open）
- [0010 Neon Development 直连偶发超时](issues/0010-neon-development-connection-timeouts.md)（Open）
- [0011 Task 10 隔离验收清理复核](issues/0011-task10-fixture-cleanup.md)（Resolved）
- [0012 Development Worker 索引发布事务超时](issues/0012-development-worker-index-publication.md)（Open）
- [0013 管理员用户状态确认弹窗缺失](issues/0013-admin-user-status-dialog.md)（Resolved）

每次完成任务时更新对应的 daily。涉及决策或问题时更新已有记录，新增记录后补充本索引。日志只记录脱敏的证据，不保存凭据、完整连接串或用户私有数据。维护要求见 [开发规范](../AGENTS.md#12-开发日志维护)。
