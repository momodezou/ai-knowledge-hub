# ADR 0006 SSE 与 Transactional Outbox

状态 `Accepted`

## 背景

问答需要实时输出和断线恢复。文档保存后的索引任务需要在队列暂时不可用时保持可恢复，并防止旧版本结果覆盖最新文档。

## 决策

API 通过 Fetch POST 对应的 SSE 路由流式发送问答，消息及引用提交后才发 `message.done`。停止或断开连接时取消上游生成，前端恢复后先查询持久状态再由用户决定是否重试。文档内容、版本、索引状态、任务和 Outbox 事件在同一 PostgreSQL 事务提交。Dispatcher 在事务外向 BullMQ 投递，Worker 按 `documentId` 和 `contentVersion` 幂等处理，原子发布当前版本索引。

业务入口显式使用全局 Outbox 作用范围。隔离验收同时使用专属 Redis 前缀、测试归属及非空 Outbox UUID 白名单。领取、对账和按租约写回在数据库端核对范围。隔离消费者在执行处理器前也核对 Job ID。空或无效白名单拒绝初始化。

## 影响

SSE、Outbox 和消费者已接入。离线验证覆盖同归属不同 Outbox ID 与无效白名单。Task 12.3 Phase 3.2 已通过真实 BullMQ 投递、消费、去重、退避及租约恢复验证，Phase 4 已通过默认 Worker 处理链的 Neon 索引发布和真实模型查询。两次真实验收均使用专属队列和 UUID 白名单。 [Phase 3.2](../daily/2026-12-09.md#task-123-phase-32-真实-bullmq-隔离集成验收) · [Phase 4](../daily/2026-12-09.md#task-123-phase-4-真实模型索引闭环验收)

[问答 API](../../docs/API.md#rag-问答-ssetask-11) · [事务与索引设计](../../docs/DATABASE.md#markdown-版本与索引发布) · [Outbox 投递设计](../../docs/DATABASE.md#outbox-投递与恢复)
