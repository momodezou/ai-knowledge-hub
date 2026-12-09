# Issue 0012 Development Worker 索引发布事务超时

状态 `Open`

## 历史与验证记录

2026-12-08 Task 12.2 集中验收期间，合成 Markdown 的独立 BullMQ 验收任务在等待期内仍为 `queued`，其 Outbox 未被领取。该轮资源按 UUID 清理，未取用共享业务队列。另一次模式下，现有 Worker 处理链到达真实 SiliconFlow 并获得正常 Embedding 响应，默认 Prisma 事务在发布时返回 `P2028`。

验收脚本通过隔离投递适配器调用同一 Outbox、DocumentProcessor、TaskStore 和索引发布逻辑，在捕获 `P2028` 后用 20 秒事务上限复用当轮生成结果。索引、用量日志、语义搜索与 RAG 引用随后通过。业务代码和根环境配置保持原值。

最终审核将任务行锁收窄为 `FOR NO KEY UPDATE`。任务状态继续串行更新，异步 AI 日志插入所需的外键键共享锁可与发布事务共存。这个改动移除了已识别的锁冲突。

集中验收后安排在单独授权的隔离任务中复验真实 BullMQ 投递和 Neon Development 索引发布，核查独立队列未领取的现象，并测量默认事务执行时间。 [集中验收记录](../daily/2026-12-08.md#task-122-真实集中验收)

2026-12-09 Task 12.3 Phase 3 在静态预检停止。整改前隔离验收入口为 Dispatcher 提供测试归属 ID，`deliver` 和 `reconcile` 的领取 SQL 均未按本轮 Outbox ID 限定。Phase 3 要求按 Outbox UUID 限定候选、投递及对账更新，因此未启动测试 Dispatcher 或 Worker，也未创建测试资源。 [Phase 3 预检](../daily/2026-12-09.md#task-123-phase-3-隔离-bullmq-验收预检)

2026-12-09 Task 12.3 Phase 3.1 已实现显式全局模式和隔离 UUID 白名单，并在领取、对账、租约校验及状态写回使用同一范围。PGlite 验证同归属白名单外事件在领取、过期恢复与状态写回中保持原值。使用确定性 Embedding 替身完成离线 Prisma 发布。 [Phase 3.1 记录](../daily/2026-12-09.md#task-123-phase-31-dispatcher-outbox-精确隔离整改)

2026-12-09 Task 12.3 Phase 3.2 在真实 Neon Development 和开发 Upstash 通过隔离领取、对账、投递、消费、同 ID 去重、退避重试及分块发布。使用确定性 Embedding 替身和默认事务配置，两次发布 `finish` 分别耗时 2,596.5 ms 与 2,619.9 ms，未观察到 `P2028`、发布回滚或部分发布。数据库及 Redis 测试资源零残留，业务摘要与默认队列一致。 [Phase 3.2 记录](../daily/2026-12-09.md#task-123-phase-32-真实-bullmq-隔离集成验收)

2026-12-09 Task 12.3 Phase 4 使用真实 SiliconFlow、Neon Development、开发 Upstash 和默认 Worker 处理链，在白名单与专属队列范围完成领取、消费和索引发布。默认 5 秒事务配置下，`finish` 为 2,094.7 ms，未出现 `P2028`、事务回滚或部分发布，采样未观察到锁等待。真实语义查询与两条 AiLog 通过，隔离资源零残留，默认数据保持一致。 [Phase 4 记录](../daily/2026-12-09.md#task-123-phase-4-真实模型索引闭环验收)

## 当前状态与剩余事项

Phase 3.2 和 Phase 4 已验证隔离队列正常领取及默认事务发布，两轮均未复现 `P2028`。Phase 5 用户确认人工验收 25/25 PASS，其中 Worker 与索引 4/4 PASS。 [Phase 5 记录](../daily/2026-12-09.md#task-123-phase-5-人工验收)

保持 `Open` 跟踪 2026-12-08 独立队列未领取的历史根因，以及全局 Dispatcher 使用默认业务队列时的运行验证。Phase 3.2 和 Phase 4 的真实证据均来自专属队列及白名单范围，Phase 5 汇总记录未标明共享队列或全局模式。两项剩余事项列为运维跟踪，不阻塞 Task 12.3 功能与验收归档。 [最终验收摘要](../daily/2026-12-09.md#task-123-final-acceptance)
