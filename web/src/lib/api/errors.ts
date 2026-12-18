export interface PlanrsApiErrorPayload {
  code: string
  message: string
}

export function parsePlanrsErrorObject(
  value: unknown,
): PlanrsApiErrorPayload | null {
  if (!value || typeof value !== 'object') return null
  const record = value as {
    planrs_error?: unknown
    code?: unknown
    error?: unknown
  }
  if (record.planrs_error !== true || typeof record.code !== 'string') {
    return null
  }
  const code = record.code.trim()
  if (!code) return null
  const message =
    typeof record.error === 'string' && record.error.trim() !== ''
      ? record.error.trim()
      : code
  return { code, message }
}

export function parsePlanrsErrorBody(
  text: string,
): PlanrsApiErrorPayload | null {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{')) return null
  try {
    return parsePlanrsErrorObject(JSON.parse(trimmed))
  } catch {
    return null
  }
}

export function isHtmlErrorResponse(response: Response, text: string): boolean {
  const trimmed = text.trim()
  const contentType = response.headers?.get('content-type')?.toLowerCase() ?? ''
  const lower = trimmed.toLowerCase()
  return (
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml') ||
    lower.startsWith('<!doctype html') ||
    lower.startsWith('<html') ||
    lower.startsWith('<head') ||
    lower.startsWith('<body')
  )
}

export class ApiError extends Error {
  readonly status: number

  readonly code: string | undefined

  readonly problems:
    | ReadonlyArray<{ field: string; message: string }>
    | undefined

  readonly acknowledged: boolean

  readonly fromHtml: boolean

  constructor(
    status: number,
    message: string,
    code?: string,
    problems?: ReadonlyArray<{ field: string; message: string }>,
    acknowledged = false,
    fromHtml = false,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.problems = problems
    this.acknowledged = acknowledged
    this.fromHtml = fromHtml
  }
}

export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('No connection to the server', { cause })
    this.name = 'NetworkError'
  }
}

export class UnexpectedResponseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnexpectedResponseError'
  }
}

export function httpErrorMessage(response: Response, text: string): string {
  const trimmed = text.trim()
  if (isHtmlErrorResponse(response, text)) {
    if (
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504
    ) {
      return `Could not reach the server (HTTP ${response.status}).`
    }
    return response.statusText
      ? `Request failed (${response.status} ${response.statusText}).`
      : `Request failed (HTTP ${response.status}).`
  }
  return trimmed || response.statusText || `HTTP ${response.status}`
}

export function graphqlErrorStatus(
  code: string | undefined,
  message: string,
  httpStatus: number,
): number {
  if (httpStatus >= 400) return httpStatus
  switch (code) {
    case 'BAD_REQUEST':
      return 400
    case 'SESSION_EXPIRED':
    case 'UNAUTHENTICATED':
    case 'INVALID_CREDENTIALS':
      return 401
    case 'FORBIDDEN':
      return message === 'Unauthorized' ? 401 : 403
    case 'NOT_FOUND':
    case 'PLUGINS_OFF':
      return 404
    case 'CONFLICT':
      return 409
    case 'UNPROCESSABLE_ENTITY':
      return 422
    case 'INTERNAL':
      return 500
    default:
      return httpStatus
  }
}
