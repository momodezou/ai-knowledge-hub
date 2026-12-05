# Issue 0008 登录限流开发 Redis 真库验收

状态 `Resolved`

## 现象与影响

普通 API 测试使用 Redis 替身。PostgreSQL + HTTP 鉴权脚本也替换了 Redis 执行，因此这些结果尚未验证真实 Redis 的 Lua、原子性或 TLS 握手。

## 处理记录与待办

- Task 5.2R 新增独立 `test:redis`。当时的目标守卫使用 `--development`、`REDIS_TEST_ALLOWED_HOST` 和匹配的 TLS 测试 URL。验收涵盖 PING、Lua 阈值、并发计数、释放、epoch、TTL 与连接释放。
- 已执行离线安全守卫和脚本类型检查。等待单独授权，并核对隔离的开发 Redis 目标后再执行真实连接。 [执行约定](../../docs/DEPLOYMENT.md#开发-redis-真库验收)
- Task 5.2R-Fix 将目标批准移到仓库内的独立清单，核对 TLS 主机和显式端口，写入前预检权限并登记精确归属。仓库没有可确认的开发端点，清单保持为空。待维护者填写并审核，再获得独立执行授权后验证实际 Lua、ACL、TLS 和残留检查。
- Task 5.2R-Fix-2 修复生产计数器的部分写入。新计数器通过具备有效 TTL 的临时键发布，写入失败时删除或限制该临时键的寿命。删除与补设 TTL 同时失败时，临时残留与正式配额隔离。另准备独立 `test:redis:faults` 入口，覆盖两类计数器及双重补偿失败。Open，等待已审核目标上验证 Lua ACL 支持、TTL 转移和真实清理。
- Task 5.4D-R1 的已授权只读探针确认开发 Redis 的 TLS、PING 和基础 EVAL 成功，Lua 的 `redis.acl_check_cmd` 为 `nil`。Task 5.4D-R2 已兼容该情况并通过离线验证。新计数创建时带 TTL，发布失败后的临时键最多保留一个窗口。真实开发实例仍需验证 `SET` 选项、TTL 转移、计数顺序、重复释放和归属清理。开发目标清单待独立审核。 [兼容方案](../decisions/0009-upstash-lua-counter-compatibility.md)
- Task 5.4D-R2-FIX 修复 Lua ACL 错误归因和命令调试输出，补齐账号目标权限和故障注入命中测试。已明确停止登录、排空、换版和回滚的检查顺序。状态保持 `Open`，等待第二轮复审、发布流程演练和独立真库验收。 [部署约定](../../docs/DEPLOYMENT.md#登录限流格式切换与回滚)
- Task 5.4D-R2-FIX2 处理第二轮复审发现的误报。`SET NX PX` 确认成功后 `PTTL` 仍可能无法证明有效 TTL。`DEL` 失败时复查并按需尝试 `PEXPIRE`，最终无法证明有界时拒绝发布并记录 `staging_ttl_unverified`。状态保持 `Open`，等待第三轮审核和独立真库验收。 [TTL 处理决策](../decisions/0009-upstash-lua-counter-compatibility.md)
- Task 5.4D-R3-1 在 FIX2 通过第三轮审核后进行了离线预检。根 `.env`、API 本地模式与 R1 人工确认的开发端点一致，仓库清单已登记该端点。两项脚本加入显式 AUTH、TTL 实测、补偿命中和连接释放检查。状态保持 `Open`，待人工审核及独立写入授权后执行 R3-2。待验证实际命令权限、TTL、并发、故障分支和零残留。 [执行约定](../../docs/DEPLOYMENT.md#开发-redis-真库验收)
- Task 5.4D-R3 获独立写入授权后，两项开发 Redis 验收均以退出码 0 完成。正常入口验证真实限流、并发、释放、epoch 和固定 TTL。故障入口使用真实 Redis 和合成故障验证部分写入及 TTL 补偿。两个入口各自验证本轮精确键残留为 0，连接均已释放。生产代理和发布演练留待部署阶段。 [开发日志](../daily/2026-12-05.md#task-54d-r3-redis-集成验收与认证收尾)
