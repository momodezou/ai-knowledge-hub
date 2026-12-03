# Issue 0002 pg 的 SSL 模式兼容提示

状态 `Deferred`

## 现象与影响

Neon 检查时，`pg-connection-string` 提示当前将 `prefer`、`require` 和 `verify-ca` 视为 `verify-full`，未来大版本会按 libpq 语义处理这些模式。读查询和连接释放均通过。该提示来自驱动的版本兼容检查。

## 处理记录

沿用当前锁定依赖和 Neon 控制台提供的连接设置。待升级 PostgreSQL 驱动时，重新核对 TLS 模式及证书校验行为。

Task 4.2B-2 迁移前后的只读探测均复现该提示。Development 迁移及数据库对象核验通过，状态保持 `Deferred`。见 [正式迁移记录](../daily/2026-12-03.md#task-42b-2-development-数据库正式迁移)。

[Neon 验证](../daily/day-02.md) · [API 依赖](../../apps/api/package.json)
