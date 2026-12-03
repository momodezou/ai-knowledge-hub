# ADR 0004 Neon 开发和影子环境隔离

状态 `Accepted`

## 背景

Prisma 的影子数据库会在迁移重放过程中重置。Pooled 与 direct 主机名可以用于检查连接类型和计算端点，Neon Console 的分支映射用于确认环境用途。

## 决策

业务运行和开发迁移共同使用 `development`，分别连接其 pooled 和 direct 地址。影子库使用独立、可重置的 `development-shadow` 分支及其 direct 地址。变更目标配置后按 Neon Console 映射重新确认开发、影子和生产环境的边界。

## 影响

只有专用影子库用于获批的影子重置和重放。两个分支的计算端点已人工核验，direct 连接已只读验证。初始迁移等待批准应用，状态见 [Task 4.2A 记录](../daily/2026-12-03.md#task-42a)。

[数据库设计](../../docs/DATABASE.md#向量与迁移) · [部署说明](../../docs/DEPLOYMENT.md)
