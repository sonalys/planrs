import { ApiError } from './client'
import { userId } from '@/lib/models/ids'
import type { UserDirectoryEntry, UserSummary, WhoAmI } from '@/lib/models/types'

/** Thin client for the single server GraphQL endpoint. The WS remains the
 * real-time transport; everything transactional goes through here. */
interface GraphqlError {
  message: string
}

interface GraphqlResponse<T> {
  data?: T
  errors?: GraphqlError[]
}

export async function graphqlRequest<T>(
  query: string,
  variables: Record<string, unknown> = {},
  operationName?: string,
): Promise<T> {
  const response = await fetch('/api/graphql', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables, operationName }),
  })
  const body = (await response.json().catch(() => null)) as
    | GraphqlResponse<T>
    | null
  if (!response.ok || (body?.errors && body.errors.length > 0)) {
    throw new ApiError(
      response.status,
      body?.errors?.map((error) => error.message).join('; ') ||
        response.statusText,
    )
  }
  return body?.data as T
}

export async function graphqlMe(): Promise<WhoAmI | null> {
  const data = await graphqlRequest<{
    me: { id: string; username: string; role: string } | null
  }>(`query Me { me { id username role } }`)
  return data.me
    ? {
        user_id: userId(data.me.id),
        username: data.me.username,
        role: data.me.role,
      }
    : null
}

export async function graphqlUsers(): Promise<UserDirectoryEntry[]> {
  const data = await graphqlRequest<{
    users: Array<{ id: string; username: string }>
  }>(`query Users { users { id username } }`)
  return data.users.map((user) => ({
    id: userId(user.id),
    username: user.username,
  }))
}

/**
 * Workspace members for the share dialog. Unlike the admin-only REST user
 * list, this is available to any signed-in user, so document owners can add
 * people without workspace administration rights.
 */
export async function graphqlShareUsers(): Promise<UserSummary[]> {
  const data = await graphqlRequest<{
    users: Array<{ id: string; username: string; role: string }>
  }>(`query ShareUsers { users { id username role } }`)
  return data.users.map((user) => ({
    id: userId(user.id),
    username: user.username,
    role: user.role,
  }))
}
