# ADR 0001 工作区与技术栈

状态 `Accepted`

## 背景

首版包含 Vue 浏览器应用、MidwayJS 后端和供两个应用复用的类型。项目需要在同一仓库管理依赖、接口契约和构建入口。

## 决策

使用 pnpm workspace，划分 `apps/web`、`apps/api` 和 `packages/shared`。Web 基线为 Vue 3、TypeScript、Vite、Element Plus、Pinia、Vue Router、Axios 和 ECharts。后端基线为 Node.js 24、MidwayJS 4 和 TypeScript，使用 Prisma 7 访问 PostgreSQL。项目技术设计选用 BullMQ、Upstash Redis 和阿里云 OSS 处理队列与文件存储。

## 影响

工作区使用同一锁文件，Web 和 API 保有各自的构建、测试入口，共享包只承载可跨应用复用的浏览器安全内容。Web 和 API 已接入，`packages/shared` 目前为预留目录，队列与对象存储仍待实施。

[工作区配置](../../pnpm-workspace.yaml) · [工程规范](../../AGENTS.md#2-技术栈) · [技术设计](../../docs/TDD.md)
