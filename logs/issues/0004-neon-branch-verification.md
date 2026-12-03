# Issue 0004 Neon 分支归属需要人工核验

状态 `Resolved`

## 现象与影响

Task 4.1 验证了 pooled 与 direct 对应同一计算端点。Task 4.2A 起初只能从配置判断影子地址使用另一计算端点，缺少可将端点映射到开发与影子分支的独立依据，因此暂停迁移预览。

## 处理记录

通过 Neon Console 人工确认 `development` 和 `development-shadow` 各自的 Endpoint ID，再与本地配置比对。Pooled 与 direct 属于 development，shadow direct 属于独立影子分支。两端点已完成只读核验，归属阻塞解除。

[Task 4.2A 核验](../daily/2026-12-03.md) · [环境隔离决策](../decisions/0004-neon-environment-isolation.md)
