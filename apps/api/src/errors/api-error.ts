import { HttpStatus } from '@midwayjs/core';

const apiErrors = {
  VALIDATION_ERROR: { status: HttpStatus.BAD_REQUEST, message: '请检查请求参数' },
  INVALID_CREDENTIALS: { status: HttpStatus.UNAUTHORIZED, message: '邮箱或密码错误' },
  UNAUTHENTICATED: { status: HttpStatus.UNAUTHORIZED, message: '请先登录' },
  INVALID_ORIGIN: { status: HttpStatus.FORBIDDEN, message: '请求来源无效' },
  INVALID_CSRF_TOKEN: { status: HttpStatus.FORBIDDEN, message: '请求验证失败' },
  ADMIN_REQUIRED: { status: HttpStatus.FORBIDDEN, message: '需要管理员权限' },
  ADMIN_USER_NOT_FOUND: { status: HttpStatus.NOT_FOUND, message: '账号不存在' },
  ADMIN_SELF_DISABLE: { status: HttpStatus.CONFLICT, message: '不能停用自己的管理员账号' },
  LAST_ACTIVE_ADMIN: { status: HttpStatus.CONFLICT, message: '必须保留至少一个正常管理员账号' },
  PAYLOAD_TOO_LARGE: { status: HttpStatus.PAYLOAD_TOO_LARGE, message: '请求体过大' },
  UNSUPPORTED_MEDIA_TYPE: { status: HttpStatus.UNSUPPORTED_MEDIA_TYPE, message: '不支持的请求媒体类型' },
  EMAIL_ALREADY_REGISTERED: { status: HttpStatus.CONFLICT, message: '邮箱已被注册' },
  KNOWLEDGE_BASE_NOT_FOUND: { status: HttpStatus.NOT_FOUND, message: '知识库不存在' },
  KNOWLEDGE_BASE_ARCHIVED: { status: HttpStatus.CONFLICT, message: '已归档的知识库无法编辑' },
  DOCUMENT_NOT_FOUND: { status: HttpStatus.NOT_FOUND, message: '文档不存在' },
  DOCUMENT_CONTENT_UNAVAILABLE: { status: HttpStatus.CONFLICT, message: '当前文档没有可用的 Markdown 正文' },
  DOCUMENT_VERSION_CONFLICT: { status: HttpStatus.CONFLICT, message: '文档已有新版本，请先查看最新内容' },
  DOCUMENT_RETRY_NOT_ALLOWED: { status: HttpStatus.CONFLICT, message: '仅可重试当前版本索引失败的文档' },
  DOCUMENT_INDEX_UNAVAILABLE: { status: HttpStatus.SERVICE_UNAVAILABLE, message: '文档索引和语义搜索暂不可用，请检查模型、队列和数据库配置' },
  EMBEDDING_SEARCH_FAILED: { status: HttpStatus.BAD_GATEWAY, message: '语义搜索暂时无法获取查询向量，请稍后重试' },
  EMBEDDING_SEARCH_TIMEOUT: { status: HttpStatus.GATEWAY_TIMEOUT, message: '语义搜索超时，请重试' },
  CONVERSATION_NOT_FOUND: { status: HttpStatus.NOT_FOUND, message: '对话不存在' },
  CONVERSATION_BUSY: { status: HttpStatus.CONFLICT, message: '此对话已有问题正在生成' },
  MESSAGE_ALREADY_SUBMITTED: { status: HttpStatus.CONFLICT, message: '问题已提交，请查看对话历史' },
  RAG_UNAVAILABLE: { status: HttpStatus.SERVICE_UNAVAILABLE, message: '智能问答暂不可用，请检查检索及生成配置' },
  RAG_GENERATION_FAILED: { status: HttpStatus.BAD_GATEWAY, message: '无法生成完整回答，请重试' },
  RAG_INVALID_ANSWER: { status: HttpStatus.BAD_GATEWAY, message: '模型返回的回答或引用无法校验，请重试' },
  RAG_GENERATION_TIMEOUT: { status: HttpStatus.GATEWAY_TIMEOUT, message: '生成超时，请重试' },
  RAG_GENERATION_CANCELLED: { status: HttpStatus.CONFLICT, message: '生成已取消，可重新提问' },
  RAG_CONTEXT_CHANGED: { status: HttpStatus.CONFLICT, message: '回答依据已变更，请重新提问' },
  TASK_NOT_FOUND: { status: HttpStatus.NOT_FOUND, message: '文档任务不存在' },
  RATE_LIMITED: { status: HttpStatus.TOO_MANY_REQUESTS, message: '请稍后重试' },
  RATE_LIMITER_UNAVAILABLE: { status: HttpStatus.SERVICE_UNAVAILABLE, message: '登录暂不可用，请稍后重试' },
  INTERNAL_SERVER_ERROR: { status: HttpStatus.INTERNAL_SERVER_ERROR, message: 'Internal Server Error' },
} as const;

const detailFields = [
  'body', 'email', 'password', 'id', 'name', 'description', 'archive', 'query', 'search', 'status', 'cursor', 'limit',
  'title', 'content', 'expectedContentVersion', 'topK', 'clientMessageId', 'from', 'to', 'actorId', 'action',
] as const;
const detailReasons = [
  'required', 'invalid_type', 'invalid_format', 'too_short', 'too_long', 'local_part_too_long', 'unexpected_fields',
  'weak_password', 'unexpected_body',
] as const;

export interface ApiErrorDetail {
  field: typeof detailFields[number];
  reason: typeof detailReasons[number];
}

export class ApiError extends Error {
  readonly details: readonly ApiErrorDetail[];

  constructor(readonly code: keyof typeof apiErrors, details: readonly ApiErrorDetail[] = [], readonly retryAfterSeconds = 1) {
    super(apiErrors[code].message);
    this.name = 'ApiError';
    this.details = code === 'VALIDATION_ERROR'
      ? details.filter(({ field, reason }) => detailFields.includes(field) && detailReasons.includes(reason))
        .map(({ field, reason }) => ({ field, reason }))
      : [];
  }

  get status(): HttpStatus {
    return apiErrors[this.code].status;
  }

  get publicMessage(): string {
    return apiErrors[this.code].message;
  }
}
