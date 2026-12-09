# Issue 0006 Koa 请求体解析异常状态丢失

状态 `Resolved`

## 现象与影响

Task 5.1B-1 在本地测试应用中向未注册的 POST 路径发送合成请求，分别观测到畸形 JSON 的 `SyntaxError` 状态 `400` 和超大 JSON 的 `PayloadTooLargeError` 状态 `413`。两者均传入全局 `ApiErrorFilter`，对外得到 `500 INTERNAL_SERVER_ERROR`。当前 Midway Koa 默认 `jsonLimit`、`formLimit` 和 `textLimit` 均为 `1mb`，默认解析类型为 JSON 和表单。合成表单请求被解析，普通文本和 multipart 请求跳过解析并继续路由处理，未注册路径最终返回 `404`。

## 处理记录与待办

- 原生 Koa 解析异常不属于 `MidwayHttpError`。本阶段新增了显式业务错误映射，HTTP 测试已验证 `400`、`413` 和 `415` 的业务响应。全局解析器配置保持现状。
- 注册路由接入时，建议在内置 `bodyParser` 前仅为注册请求检查 Origin 和 JSON 媒体类型，然后使用路由专用解析与字节上限。将解析失败转为显式业务错误，验收 `400`、`413`、`415` 及分块传输超限。
- Task 5.1C 已接入注册专用解析。离线 HTTP 测试覆盖畸形 JSON `400`、无效媒体类型 `415`、按声明长度或分块实际读取超限 `413`，以及恰好 8 KiB 的成功请求。注册以外的通用解析行为仍待处理，因此本记录状态保持 `Open`。
- Task 8 回归时，Markdown 超限用例在 Windows 上偶发 `ECONNRESET`。声明长度测试只发送少量正文，分块测试发送到刚超过上限，以减少提前返回 `413` 后仍写入套接字的竞争。两条上限检查仍通过真实 HTTP 断言。
- Task 13 在真实 HTTP 路由 `POST /knowledge-bases` 复现畸形 JSON `500`。Koa 的原生解析异常缺少 `MidwayHttpError` 类型。全局解析钩子现将解析错误和超限分别映射为 `400 VALIDATION_ERROR` 和 `413 PAYLOAD_TOO_LARGE`，沿用公共错误消息和 `requestId`。知识库创建和编辑复用严格 UTF-8 JSON 解析，保留 1 MiB 上限。离线 HTTP 回归验证无效 UTF-8、畸形 JSON、超限及全局解析回退行为。 [Task 13](../daily/2026-12-09.md#task-13-联调与回归测试)

[API 注册契约](../../docs/API.md#用户注册) · [Task 5.1B-1](../daily/2026-12-04.md)
