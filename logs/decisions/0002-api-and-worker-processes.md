# ADR 0002 API 与 Worker 进程分离

状态 `Accepted`

## 背景

HTTP 请求和流式问答需要保持响应及时。文档解析、向量化和总结需要独立消费、重试和排空。

## 决策

保留一个后端代码库，由 API 和 Worker 使用独立启动入口并复用数据访问与业务服务。API 处理 HTTP 和 SSE，Worker 承担 Outbox Dispatcher 与 BullMQ 消费。关停时先停止领取和消费，排空在途工作后释放队列及数据库资源。

## 影响

API 与 Worker 可独立启动、构建和部署。独立入口、信号处理、逆序清理和 Prisma 生命周期已有实现与测试。Task 12.3 Phase 3.2 在开发环境验证了隔离 Dispatcher 的真实领取、BullMQ 消费、排空与零残留清理。Phase 4 使用同一默认 Worker 处理链和真实模型完成隔离索引发布。 [Phase 3.2](../daily/2026-12-09.md#task-123-phase-32-真实-bullmq-隔离集成验收) · [Phase 4](../daily/2026-12-09.md#task-123-phase-4-真实模型索引闭环验收)

[进程设计](../../docs/TDD.md) · [Worker 入口](../../apps/api/src/worker/main.ts) · [生命周期测试](../../apps/api/test/worker/runtime.test.ts)
