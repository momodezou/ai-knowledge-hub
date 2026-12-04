# Issue 0007 注册集成测试清理未按本轮用户 ID 限定

状态 `Resolved`

## 现象与影响

Task 5.1D 静态预检发现，注册脚本会生成两条随机邮箱，测试前确认这些邮箱未占用。`cleanFixtures` 在 `finally` 中按不区分大小写的邮箱重新查询用户，据此删除 Session，并直接用邮箱条件删除用户。用户删除和最后的用户残留查询均未使用本次注册实际写入的用户 ID，无法证明清理只覆盖本轮创建的记录，也无法按确切 ID 确认可重复的零残留结果。测试异常与 `finally` 中的清理异常也会汇入同一个失败输出，后者可能掩盖原始断言。

## 处理记录与待办

- 按 Task 5.1D 的预检要求停止，未连接 Neon，未写入或删除任何数据库记录。
- Task 5.1D Recovery 在测试应用的 Prisma 写入边界捕获本轮 `User.create` 成功返回的 ID，与真实注册 HTTP 链路一起执行。`finally` 等待正在执行的请求，事务仅按确切 ID 清理 Session 和用户。未确认归属的邮箱匹配项仅只读检查。注册断言、删除、残留验证、连接释放分别报告。
- 新增 5 项离线用例全部通过。授权范围内的 Neon development 实测按 2 个已确认 ID 清理，删除 2 个用户和 0 个 Session，复查用户、Session、疑似残留均为 0，Prisma 连接已释放。 [恢复验收记录](../daily/2026-12-04.md#task-51d-recovery-注册清理修复与真库验收)

[注册集成脚本](../../apps/api/scripts/test-registration-db.ts) · [Task 5.1D 记录](../daily/2026-12-04.md#task-51d-neon-development-注册集成预检)
