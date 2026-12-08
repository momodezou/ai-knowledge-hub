# Issue 0012 Development Worker 索引发布事务超时

状态 `Open`

2026-12-08 Task 12.2 集中验收期间，合成 Markdown 的独立 BullMQ 验收任务在等待期内仍为 `queued`，其 Outbox 未被领取。该轮资源按 UUID 清理，未取用共享业务队列。另一次模式下，现有 Worker 处理链到达真实 SiliconFlow 并获得正常 Embedding 响应，默认 Prisma 事务在发布时返回 `P2028`。

验收脚本通过隔离投递适配器调用同一 Outbox、DocumentProcessor、TaskStore 和索引发布逻辑，在捕获 `P2028` 后用 20 秒事务上限复用当轮生成结果。索引、用量日志、语义搜索与 RAG 引用随后通过。业务代码和根环境配置保持原值。

最终审核将任务行锁收窄为 `FOR NO KEY UPDATE`。任务状态继续串行更新，异步 AI 日志插入所需的外键键共享锁可与发布事务共存。这个改动移除了已识别的锁冲突，集中验收时的超时仍需在 Development 复验。

待在单独授权的隔离任务中复验默认 Worker 的真实 BullMQ 投递和 Neon Development 索引发布，定位独立队列未领取原因，并测量默认事务在当前连接延迟下的执行时间。 [集中验收记录](../daily/2026-12-08.md#task-122-真实集中验收)
