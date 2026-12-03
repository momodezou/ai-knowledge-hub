# Issue 0005 Prisma 初始迁移预览的数据库副作用

状态 `Resolved`（本次预览已完成）

## 现象与影响

已安装的 Prisma 7.10.1 CLI 在 `migrate dev --create-only` 流程中会先调用迁移应用阶段。Schema Engine 会先初始化迁移记录，即使没有待应用的本地迁移。Development 当时没有 `_prisma_migrations`，因此直接运行该命令可能创建系统记录表，与纯预览的边界不符。

## 处理记录

Task 4.2A 使用 Prisma `migrate diff` 对 development 进行只读差异检查，再从空 Schema 与本地 `schema.prisma` 离线生成初始 SQL。首次只读检查遇到 Windows Schannel TLS 错误 `P1011`，沙箱外重试通过，触发该环境错误的具体原因尚未确认。最终审核确认生成结果只补充了设计要求的 `vector` 扩展语句，development 的业务表和迁移记录表仍不存在。实际应用初始迁移等待人工批准。

[Task 4.2A 核验](../daily/2026-12-03.md) · [生成的迁移](../../apps/api/prisma/migrations/20261203081534_init/migration.sql) · [对应版本的迁移引擎代码](https://github.com/prisma/prisma-engines/blob/d1b3f377ca835d73fd50954a5e22128b9ebdd6b8/schema-engine/commands/src/commands/apply_migrations.rs)

## Task 4.2B-1 只读状态检查

沙箱内运行 `prisma migrate status` 返回未附具体诊断的 Schema Engine 错误。沙箱外使用 PostgreSQL 只读会话重试通过，确认仅初始迁移待应用。复查未发现迁移记录表或业务表，沙箱内错误的具体原因仍未确认。

[Task 4.2B-1 核验](../daily/2026-12-03.md#task-42b-1-迁移前置检查)

## Task 4.2B-2 正式应用结果

初始迁移已获授权并通过 `migrate deploy` 应用到 development。只读复查确认数据库中的迁移校验值与原审核文件一致，Prisma 状态显示迁移历史一致。见 [正式迁移记录](../daily/2026-12-03.md#task-42b-2-development-数据库正式迁移)。
