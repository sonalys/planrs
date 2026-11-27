import { userId } from './ids'
import type { UserId } from './ids'
import type { RoleSummary, UserSummary } from './types'

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function jsonRequest<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers)
  if (init.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json')
  }
  const response = await fetch(path, {
    ...init,
    credentials: 'include',
    headers,
  })
  if (!response.ok) {
    const text = await response.text()
    throw new ApiError(response.status, text || response.statusText)
  }
  const text = await response.text()
  return (text ? JSON.parse(text) : null) as T
}

/**
 * Remaining REST surface: login and user administration. All workspace
 * data, document mutations, activity, history, and relations use `/api/graphql`.
 */
function parseUserSummary(value: Omit<UserSummary, 'id'> & { id: string }): UserSummary {
  return { ...value, id: userId(value.id) }
}

export const api = {
  async login(username: string, password: string): Promise<string> {
    const response = await fetch('/api/login', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
    return response.text()
  },

  async listUsers(): Promise<UserSummary[]> {
    const users = await jsonRequest<Array<Omit<UserSummary, 'id'> & { id: string }>>(
      '/api/users',
    )
    return users.map(parseUserSummary)
  },

  async listRoles(): Promise<RoleSummary[]> {
    return jsonRequest<RoleSummary[]>('/api/roles')
  },

  async createUser(
    username: string,
    password: string,
    role: string = 'member',
  ): Promise<UserSummary> {
    const user = await jsonRequest<Omit<UserSummary, 'id'> & { id: string }>(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({ username, password, role }),
      },
    )
    return parseUserSummary(user)
  },

  async updateUser(
    id: UserId,
    updates: { username?: string; password?: string; role?: string },
  ): Promise<UserSummary> {
    const user = await jsonRequest<Omit<UserSummary, 'id'> & { id: string }>(
      `/api/users/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(updates),
      },
    )
    return parseUserSummary(user)
  },

  async deleteUser(id: import('./ids').UserId): Promise<void> {
    const response = await fetch(`/api/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },
}
