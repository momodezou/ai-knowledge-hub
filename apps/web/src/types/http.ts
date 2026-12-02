export interface ApiResponse<T> {
  data: T
  requestId: string
}

export interface ApiErrorResponse {
  error: {
    code: string
    message: string
    details?: unknown
  }
  requestId: string
}
