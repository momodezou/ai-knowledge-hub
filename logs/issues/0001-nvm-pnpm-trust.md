# Issue 0001 NVM 信任检查拦截 pnpm

状态 `Open`

## 现象与影响

Task 4.1 和 Task 4.2A 执行 `pnpm --version` 时，Windows 上的 NVM 信任检查拦截了 Corepack 委派的 pnpm 命令，返回 `NVM4306`。检查明确指出委派模块未受信任，模块为何进入该状态尚未确认。

## 处理记录

验证时直接使用项目已安装的 Prisma、TypeScript、Mocha、Vitest 和 Vite 入口。相关测试与构建通过，pnpm 入口本身尚未恢复，机器的信任配置未改动。

Task 4.2B-1 再次确认 `NVM4306`，本轮验证继续使用项目已安装的工具，问题状态保持 `Open`。

Task 5.1B-1 在 Node.js `24.23.0` 环境再次观察到 `NVM4306`。验证改用工作区已安装的 Prisma、TypeScript 和 Mocha 入口，问题状态保持 `Open`。 [Task 5.1B-1 验证](../daily/2026-12-04.md)

Task 5.1D Recovery 再次核实 `pnpm --version` 返回 `NVM4306`。使用工作区已安装的 Prisma、cross-env 和 ts-node 等效执行注册集成脚本，保留 `--development` 参数，未改动 NVM 信任配置。 [恢复验收记录](../daily/2026-12-04.md#task-51d-recovery-注册清理修复与真库验收)

Task 5.2 验证 `pnpm`、`corepack` 和 `npm` 的 NVM 启动入口仍返回 `NVM4306`。通过已批准的 npm 官方注册表下载工作区锁定的独立 pnpm `12.17.0`，按提交的锁文件校验 Windows 构件后安装 `ioredis`。工作区之外的 NVM 信任配置未改动。

[Task 4.1 验证](../daily/day-02.md) · [Task 4.2A 验证](../daily/2026-12-03.md)

2026-12-07 Task 9 执行系统 `pnpm --version` 仍收到 `NVM4306`。本轮使用此前已验证的独立 pnpm 12.17.0。原缓存缺少锁定依赖，恢复后冻结安装和工作区检查通过。问题状态保持 `Open`。 [本轮验证](../daily/2026-12-07.md)

2026-12-09 Task 12.3 Phase 2 执行系统 `pnpm --version` 再次收到 `NVM4306`。使用工作区现有的独立 pnpm 12.17.0 执行 API 和 Web 的 `dev` 脚本，HTTP 存活、就绪、首页及代理验证均通过。机器的 NVM 信任配置未改动，问题保持 `Open`。 [本轮验证](../daily/2026-12-09.md#task-123-phase-2-恢复本地开发服务)
