import {
  ApiError,
  httpErrorMessage,
  isHtmlErrorResponse,
  parsePlanrsErrorBody,
  parsePlanrsErrorObject,
  UnexpectedResponseError,
} from './errors'
import { userId } from '@/lib/models/ids'
import type { MemberProfile, WhoAmI } from '@/lib/models/types'

interface GraphqlError {
  message: string

  extensions?: {
    code?: unknown
    planrs_error?: unknown
    problems?: unknown
  } | null
}

interface GraphqlResponse<T> {
  data?: T
  errors?: GraphqlError[]
}

type PriorityRequestInit = RequestInit & { priority?: 'high' | 'low' | 'auto' }

function extractProblems(
  errors: readonly GraphqlError[] | undefined,
): Array<{ field: string; message: string }> | undefined {
  if (!errors) return undefined
  const found: Array<{ field: string; message: string }> = []
  for (const error of errors) {
    const raw = error.extensions?.problems
    if (!Array.isArray(raw)) continue
    for (const item of raw) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as { field?: unknown }).field === 'string' &&
        typeof (item as { message?: unknown }).message === 'string'
      ) {
        found.push({
          field: (item as { field: string }).field,
          message: (item as { message: string }).message,
        })
      }
    }
  }
  return found.length > 0 ? found : undefined
}

export async function graphqlRequest<T>(
  query: string,
  variables: Record<string, unknown> = {},
  operationName?: string,
  options: { signal?: AbortSignal; priority?: 'high' | 'low' | 'auto' } = {},
): Promise<T> {
  const init: PriorityRequestInit = {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables, operationName }),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.priority ? { priority: options.priority } : {}),
  }
  const response = await fetch('/api/graphql', init)
  const rethrowIfAborted = (error?: unknown): void => {
    if (options.signal?.aborted) {
      throw (
        options.signal.reason ??
        new DOMException('The operation was aborted.', 'AbortError')
      )
    }
    if (
      error !== undefined &&
      typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'AbortError'
    ) {
      throw error
    }
  }
  let text = ''
  let body: GraphqlResponse<T> | null = null
  if (typeof response.text === 'function') {
    text = await response.text().catch((error) => {
      rethrowIfAborted(error)
      return ''
    })
    rethrowIfAborted()
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text) as GraphqlResponse<T>
      } catch {
        body = null
      }
    }
  } else {
    body = (await response.json().catch((error) => {
      rethrowIfAborted(error)
      return null
    })) as GraphqlResponse<T> | null
    rethrowIfAborted()
  }
  if (!response.ok || (body?.errors && body.errors.length > 0)) {
    if (body?.errors && body.errors.length > 0) {
      const codes = body.errors.map((error) => error.extensions?.code)
      const code = codes.includes('INTERNAL') ? 'INTERNAL' : codes[0]
      const problems = extractProblems(body.errors)
      const acknowledged = body.errors.some(
        (error) => error.extensions?.planrs_error === true,
      )
      throw new ApiError(
        response.status,
        body.errors.map((error) => error.message).join('; ') ||
          httpErrorMessage(response, text),
        typeof code === 'string' ? code : undefined,
        problems,
        acknowledged,
        false,
      )
    }
    const acknowledged =
      parsePlanrsErrorBody(text) ?? parsePlanrsErrorObject(body)
    if (acknowledged) {
      throw new ApiError(
        response.status,
        acknowledged.message,
        acknowledged.code,
        undefined,
        true,
        false,
      )
    }
    throw new ApiError(
      response.status,
      httpErrorMessage(response, text),
      undefined,
      undefined,
      false,
      isHtmlErrorResponse(response, text),
    )
  }
  if (!body || typeof body !== 'object' || body.data == null) {
    throw new UnexpectedResponseError('Expected JSON response from server.')
  }
  return body.data
}

interface GraphqlProfile {
  firstName?: string | null
  lastName?: string | null
  avatarUrl?: string | null
}

const PROFILE_FIELDS = 'firstName lastName avatarUrl'

function memberProfile(user: GraphqlProfile): MemberProfile {
  return {
    first_name: user.firstName ?? null,
    last_name: user.lastName ?? null,
    avatar_url: user.avatarUrl ?? null,
  }
}

export async function graphqlMe(
  options: { signal?: AbortSignal } = {},
): Promise<WhoAmI | null> {
  const data = await graphqlRequest<{
    me:
      | ({
          id: string
          username: string
          groups: string[]
          oidcManaged?: boolean
        } & GraphqlProfile)
      | null
  }>(
    `query Me { me { id username groups ${PROFILE_FIELDS} oidcManaged } }`,
    {},
    undefined,
    options,
  )
  return data.me
    ? {
        user_id: userId(data.me.id),
        username: data.me.username,
        groups: data.me.groups,
        ...memberProfile(data.me),
        oidc_managed: data.me.oidcManaged === true,
      }
    : null
}
