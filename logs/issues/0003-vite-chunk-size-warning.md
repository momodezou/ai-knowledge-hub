# Issue 0003 Vite 生产构建包体积警告

状态 `Deferred`

## 现象与影响

Task 4.1 的 Web 生产构建成功。Vite 报告主 JavaScript chunk 为 `1,017.58 kB`，gzip 后 `328.76 kB`，超过默认 `500 kB` 提示阈值。依赖贡献及实际加载影响尚未测量。

## 处理记录

当次保留构建结果和警告。前端构建优化时再分析依赖分布、分包机会和加载影响。

2026-12-08 Task 12.2 构建通过。主 JS 为 317.10 kB，gzip 后 116.45 kB。独立按路由加载的统计页含 ECharts，为 539.50 kB，gzip 后 183.97 kB，触发 500 kB 提示。保留既有阈值，实际浏览器加载耗时待测。

[构建验证](../daily/day-02.md) · [Vite 配置](../../apps/web/vite.config.ts)
