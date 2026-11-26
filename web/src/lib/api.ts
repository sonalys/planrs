import type { AccountSummary } from './types'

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
 * Remaining REST surface: login and account administration. All workspace
 * data, document mutations, activity, history, and relations use `/graphql`.
 */
export const api = {
  async login(username: string, password: string): Promise<string> {
    const response = await fetch('/login', {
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

  listAccounts(): Promise<AccountSummary[]> {
    return jsonRequest<AccountSummary[]>('/accounts')
  },

  createAccount(
    username: string,
    password: string,
    role: string = 'member',
  ): Promise<AccountSummary> {
    return jsonRequest<AccountSummary>('/accounts', {
      method: 'POST',
      body: JSON.stringify({ username, password, role }),
    })
  },

  updateAccount(
    id: string,
    updates: { username?: string; password?: string; role?: string },
  ): Promise<AccountSummary> {
    return jsonRequest<AccountSummary>(
      `/accounts/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(updates),
      },
    )
  },

  async deleteAccount(id: string): Promise<void> {
    const response = await fetch(`/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },
}
