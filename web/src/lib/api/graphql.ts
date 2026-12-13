import { ApiError } from './client'
import { userId } from '@/lib/models/ids'
import type {
  MemberProfile,
  UserDirectoryEntry,
  UserSummary,
  WhoAmI,
} from '@/lib/models/types'

/** Thin client for the single server GraphQL endpoint. The WS remains the
 * real-time transport; everything transactional goes through here. */
interface GraphqlError {
  message: string
  /** DR-0051: `code` tells a refusal from a server that failed to store. */
  extensions?: { code?: unknown } | null
}

interface GraphqlResponse<T> {
  data?: T
  errors?: GraphqlError[]
}

type PriorityRequestInit = RequestInit & { priority?: 'high' | 'low' | 'auto' }

export async function graphqlRequest<T>(
  query: string,
  variables: Record<string, unknown> = {},
  operationName?: string,
  options?: { signal?: AbortSignal; priority?: 'high' | 'low' | 'auto' },
): Promise<T> {
  const init: PriorityRequestInit = {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables, operationName }),
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.priority ? { priority: options.priority } : {}),
  }
  const response = await fetch('/api/graphql', init)
  const body = (await response.json().catch(() => null)) as
    | GraphqlResponse<T>
    | null
  if (!response.ok || (body?.errors && body.errors.length > 0)) {
    // A failure to store anything is the answer that matters: the request
    // may be sent again (FR-SYNC-038).
    const codes = (body?.errors ?? []).map((error) => error.extensions?.code)
    const code = codes.includes('INTERNAL') ? 'INTERNAL' : codes[0]
    throw new ApiError(
      response.status,
      body?.errors?.map((error) => error.message).join('; ') ||
        response.statusText,
      typeof code === 'string' ? code : undefined,
    )
  }
  return body?.data as T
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

export async function graphqlUsers(): Promise<UserDirectoryEntry[]> {
  const data = await graphqlRequest<{
    users: Array<{ id: string; username: string } & GraphqlProfile>
  }>(`query Users { users { id username ${PROFILE_FIELDS} } }`)
  return data.users.map((user) => ({
    id: userId(user.id),
    username: user.username,
    ...memberProfile(user),
  }))
}

/**
 * Workspace members for the share dialog. Unlike the admin-only REST user
 * list, this is available to any signed-in user, so document owners can add
 * people without workspace administration rights.
 */
export async function graphqlShareUsers(): Promise<UserSummary[]> {
  const data = await graphqlRequest<{
    users: Array<
      { id: string; username: string; groups: string[] } & GraphqlProfile
    >
  }>(`query ShareUsers { users { id username groups ${PROFILE_FIELDS} } }`)
  return data.users.map((user) => ({
    id: userId(user.id),
    username: user.username,
    groups: user.groups,
    ...memberProfile(user),
  }))
}
