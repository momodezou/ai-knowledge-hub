# ADR 0006 SSE 与 Transactional Outbox

状态 `Accepted`

## 背景

问答需要实时输出和断线恢复。文档保存后的索引任务需要在队列暂时不可用时保持可恢复，并防止旧版本结果覆盖最新文档。

## 决策

API 通过 Fetch POST 对应的 SSE 路由流式发送问答，消息及引用提交后才发 `message.done`。停止或断开连接时取消上游生成，前端恢复后先查询持久状态再由用户决定是否重试。文档内容、版本、索引状态、任务和 Outbox 事件在同一 PostgreSQL 事务提交。Dispatcher 在事务外向 BullMQ 投递，Worker 按 `documentId` 和 `contentVersion` 幂等处理，原子发布当前版本索引。

## 影响

需要持久化问答终态、实现 Outbox 重试和对账，并验证重复投递、取消和过时索引。当前工作区采用上述设计，SSE、Outbox 和消费者的功能实现仍待接入。

[问答 API](../../docs/API.md#rag-问答-sse) · [事务与索引设计](../../docs/DATABASE.md#markdown-版本与索引发布) · [Outbox 投递设计](../../docs/DATABASE.md#outbox-投递与恢复)
