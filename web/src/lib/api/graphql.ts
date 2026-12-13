import { ApiError, httpErrorMessage, UnexpectedResponseError } from './errors'
import { userId } from '@/lib/models/ids'
import type { MemberProfile, WhoAmI } from '@/lib/models/types'

/** Thin client for the single server GraphQL endpoint. The WS remains the
 * real-time transport; everything transactional goes through here. */
interface GraphqlError {
  message: string
  /** DR-0051: `code` tells a refusal from a server that failed to store. */
  extensions?: {
    code?: unknown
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
  let text = ''
  let body: GraphqlResponse<T> | null = null
  if (typeof response.text === 'function') {
    text = await response.text().catch(() => '')
    if (text.trim() !== '') {
      try {
        body = JSON.parse(text) as GraphqlResponse<T>
      } catch {
        body = null
      }
    }
  } else {
    body = (await response.json().catch(() => null)) as
      | GraphqlResponse<T>
      | null
  }
  if (!response.ok || (body?.errors && body.errors.length > 0)) {
    // A failure to store anything is the answer that matters: the request
    // may be sent again (FR-SYNC-038).
    const codes = (body?.errors ?? []).map((error) => error.extensions?.code)
    const code = codes.includes('INTERNAL') ? 'INTERNAL' : codes[0]
    const problems = extractProblems(body?.errors)
    throw new ApiError(
      response.status,
      body?.errors?.map((error) => error.message).join('; ') ||
        httpErrorMessage(response, text),
      typeof code === 'string' ? code : undefined,
      problems,
    )
  }
  if (!body || typeof body !== 'object' || body.data == null) {
    throw new UnexpectedResponseError('Expected JSON response from server.')
  }
  return body.data
}

/** A member's name and picture as GraphQL returns them (FR-OIDC-052). */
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

export async function graphqlMe(): Promise<WhoAmI | null> {
  const data = await graphqlRequest<{
    me: ({ id: string; username: string; groups: string[] } & GraphqlProfile) | null
  }>(`query Me { me { id username groups ${PROFILE_FIELDS} } }`)
  return data.me
    ? {
        user_id: userId(data.me.id),
        username: data.me.username,
        groups: data.me.groups,
        ...memberProfile(data.me),
      }
    : null
}
