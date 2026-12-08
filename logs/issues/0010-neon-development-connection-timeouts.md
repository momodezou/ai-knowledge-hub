# Issue 0010 Neon Development 直连偶发超时

状态 `Open`

## 现象与影响

2026-12-07 Task 9 的首次迁移历史读取中断，重新预检后成功核对三条历史迁移、pooled 与 direct 目标以及 pgvector。进入迁移阶段重新打开直连时又出现超时，尚未确认具体网络原因。

## 处理记录

- 独立验收入口复用同一阶段的 direct 连接，设置 20 秒连接超时。只读的目标、历史及状态检查在可识别的瞬时连接错误后最多再试一次。
- `migrate deploy` 使用已批准的 Development direct 目标，仅执行本轮迁移。单独提供 `--verify-migration` 复核已应用的迁移与分块表结构。
- 首次 `migrate status` 返回退出码 1，具体原因未确认。只读复核随后通过四条迁移校验值、分块表结构和 CLI 状态，隔离索引及清理顺利完成。验收脚本现已把业务快照复核放在 CLI 状态检查之前。
- Task 12.2 集中验收时，Node PostgreSQL 客户端先确认 Development pooled/direct 归属及历史迁移校验值。Prisma CLI 曾返回 `P1001`。进程级连接超时设为 25 秒并直接调用项目安装的 Prisma CLI 后，迁移前复查、唯一迁移部署和迁移后状态检查通过。根配置保持原值。
- 继续观察真实验收及应用就绪探针的连接稳定性。 [Task 9 集中验收](../daily/2026-12-07.md#task-9-集中验收)
