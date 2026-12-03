# Issue 0001 NVM 信任检查拦截 pnpm

状态 `Open`

## 现象与影响

Task 4.1 和 Task 4.2A 执行 `pnpm --version` 时，Windows 上的 NVM 信任检查拦截了 Corepack 委派的 pnpm 命令，返回 `NVM4306`。检查明确指出委派模块未受信任，模块为何进入该状态尚未确认。

## 处理记录

验证时直接使用项目已安装的 Prisma、TypeScript、Mocha、Vitest 和 Vite 入口。相关测试与构建通过，pnpm 入口本身尚未恢复，机器的信任配置未改动。

Task 4.2B-1 再次确认 `NVM4306`，本轮验证继续使用项目已安装的工具，问题状态保持 `Open`。

[Task 4.1 验证](../daily/day-02.md) · [Task 4.2A 验证](../daily/2026-12-03.md)
