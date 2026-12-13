export class ApiError extends Error {
  readonly status: number
  /**
   * The GraphQL error's `extensions.code` (`INTERNAL`, `BAD_REQUEST`,
   * `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `UNPROCESSABLE_ENTITY`,
   * `PLUGINS_OFF`), when the server named one.
   */
  readonly code: string | undefined
  /**
   * Field-level validation problems from `extensions.problems` (e.g. plugin or
   * theme manifest validation over GraphQL, FR-PLUGIN-015, FR-THEME-023).
   */
  readonly problems:
    | ReadonlyArray<{ field: string; message: string }>
    | undefined

  constructor(
    status: number,
    message: string,
    code?: string,
    problems?: ReadonlyArray<{ field: string; message: string }>,
  ) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.problems = problems
  }
}

/** The request got no answer: no connection, or the server is unreachable. */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('No connection to the server', { cause })
    this.name = 'NetworkError'
  }
}

/** The server accepted the request but answered with something unexpected. */
export class UnexpectedResponseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnexpectedResponseError'
  }
}

/**
 * Formats a non-2xx HTTP response body into a human-readable error message
 * (`FR-PLUGIN-105`), suppressing raw HTML error pages from reverse proxies
 * (such as HTTP 502/503/504 gateway pages).
 */
export function httpErrorMessage(response: Response, text: string): string {
  const trimmed = text.trim()
  const contentType = response.headers?.get('content-type')?.toLowerCase() ?? ''
  const lower = trimmed.toLowerCase()
  const isHtml =
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml') ||
    lower.startsWith('<!doctype html') ||
    lower.startsWith('<html') ||
    lower.startsWith('<head') ||
    lower.startsWith('<body')
  if (isHtml) {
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

/**
 * Maps a GraphQL `extensions.code` returned over HTTP 200 to its HTTP-equivalent
 * status code while preserving non-2xx HTTP transport statuses (e.g. 401, 502).
 */
export function graphqlErrorStatus(
  code: string | undefined,
  message: string,
  httpStatus: number,
): number {
  if (httpStatus >= 400) return httpStatus
  switch (code) {
    case 'BAD_REQUEST':
      return 400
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
