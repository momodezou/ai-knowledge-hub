# ADR 0005 Cookie Session 认证

状态 `Accepted`

## 背景

浏览器认证需要支持服务端过期、退出撤销和账号停用，并保护通过 Cookie 发起的状态变更。

## 决策

使用 `HttpOnly`、`SameSite=Lax`、主机限定的 Cookie 保存不透明随机 Session 标识，生产使用 `Secure`。服务端只持久化 SHA-256 摘要，验证绝对过期、撤销与账号状态。状态变更检查 `Origin`，已认证的写请求同时检查绑定当前 Session 的 CSRF 值。浏览器使用同源 API，登录按账号与可信来源 IP 限流。

## 影响

应用需要实现 Session 轮换、撤销、限流及前端 CSRF 生命周期。`User` 和 `Session` 的 Prisma 模型和初始迁移草案已具备，认证接口、中间件及端到端验收仍待实施。

[认证契约](../../docs/API.md#cookie-session-与-csrf) · [技术设计](../../docs/TDD.md#session-认证) · [Prisma Schema](../../apps/api/prisma/schema.prisma)

Task 5.2 已实现后端登录、Cookie Session、CSRF、当前用户和退出。Session 默认 `604800` 秒绝对过期。独立开发库脚本等待对登录和 Session 的真实写入授权。 [登录限流决策](0007-login-rate-limiter.md)
