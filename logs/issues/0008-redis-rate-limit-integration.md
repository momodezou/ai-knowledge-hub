# Issue 0008 登录限流尚待开发 Redis 真库验收

状态 `Open`

## 现象与影响

普通 API 测试使用 Redis 替身。PostgreSQL + HTTP 鉴权脚本也替换了 Redis 执行，因此这些结果尚未验证真实 Redis 的 Lua、原子性或 TLS 握手。

## 处理记录与待办

- Task 5.2R 新增独立 `test:redis`。当时的目标守卫使用 `--development`、`REDIS_TEST_ALLOWED_HOST` 和匹配的 TLS 测试 URL。验收涵盖 PING、Lua 阈值、并发计数、释放、epoch、TTL 与连接释放。
- 已执行离线安全守卫和脚本类型检查。等待单独授权，并核对隔离的开发 Redis 目标后再执行真实连接。 [执行约定](../../docs/DEPLOYMENT.md#开发-redis-真库验收)
- Task 5.2R-Fix 将目标批准移到仓库内的独立清单，核对 TLS 主机和显式端口，写入前预检权限并登记精确归属。仓库没有可确认的开发端点，清单保持为空。待维护者填写并审核，再获得独立执行授权后验证实际 Lua、ACL、TLS 和残留检查。
- Task 5.2R-Fix-2 修复生产计数器的部分写入。新计数器通过具备有效 TTL 的临时键发布，写入失败时删除或限制该临时键的寿命。删除与补设 TTL 同时失败时，临时残留与正式配额隔离。另准备独立 `test:redis:faults` 入口，覆盖两类计数器及双重补偿失败。Open，等待已审核目标上验证 Lua ACL 支持、TTL 转移和真实清理。
