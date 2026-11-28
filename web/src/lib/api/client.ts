import { userId } from '../models/ids'
import type { UserId } from '../models/ids'
import type {
  CreatedInvitation,
  InvitationDetails,
  InvitationSummary,
  RoleSummary,
  UserSummary,
} from '../models/types'

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

async function jsonRequest<T>(
  path: string,
  init: RequestInit = {},
): Promise<T> {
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
function parseUserSummary(
  value: Omit<UserSummary, 'id'> & { id: string },
): UserSummary {
  return { ...value, id: userId(value.id) }
}

function parseCreatedInvitation(value: {
  invitation: Omit<InvitationSummary, 'created_by' | 'used_by'> & {
    created_by: string
    used_by: string | null
  }
  code: string
}): CreatedInvitation {
  return {
    code: value.code,
    invitation: {
      ...value.invitation,
      created_by: userId(value.invitation.created_by),
      used_by: value.invitation.used_by
        ? userId(value.invitation.used_by)
        : null,
    },
  }
}

function parseInvitation(
  value: {
    id: string
    created_by: string
    used_by: string | null
  } & Omit<InvitationSummary, 'id' | 'created_by' | 'used_by'>,
): InvitationSummary {
  return {
    ...value,
    id: value.id,
    created_by: userId(value.created_by),
    used_by: value.used_by ? userId(value.used_by) : null,
  }
}

export const api = {
  async setupStatus(): Promise<{ required: boolean }> {
    return jsonRequest<{ required: boolean }>('/api/setup')
  },

  /** Creates the first administrator; the server responds with a session. */
  async completeSetup(
    username: string,
    password: string,
  ): Promise<UserSummary> {
    const user = await jsonRequest<Omit<UserSummary, 'id'> & { id: string }>(
      '/api/setup',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
    )
    return parseUserSummary(user)
  },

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
    const users =
      await jsonRequest<Array<Omit<UserSummary, 'id'> & { id: string }>>(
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

  async deleteUser(id: import('../models/ids').UserId): Promise<void> {
    const response = await fetch(`/api/users/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },

  async listInvitations(): Promise<InvitationSummary[]> {
    const invitations =
      await jsonRequest<
        Array<
          { id: string; created_by: string; used_by: string | null } & Omit<
            InvitationSummary,
            'id' | 'created_by' | 'used_by'
          >
        >
      >('/api/invitations')
    return invitations.map(parseInvitation)
  },

  async createInvitation(
    role: string,
    username: string | null = null,
    pinUsername = false,
  ): Promise<CreatedInvitation> {
    const created = await jsonRequest<{
      invitation: Omit<InvitationSummary, 'created_by' | 'used_by'> & {
        created_by: string
        used_by: string | null
      }
      code: string
    }>('/api/invitations', {
      method: 'POST',
      body: JSON.stringify({
        role,
        username: username?.trim() || null,
        pin_username: pinUsername,
      }),
    })
    return parseCreatedInvitation(created)
  },

  async revokeInvitation(id: string): Promise<void> {
    const response = await fetch(`/api/invitations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },

  async archiveInvitation(id: string): Promise<void> {
    const response = await fetch(
      `/api/invitations/${encodeURIComponent(id)}/archive`,
      {
        method: 'POST',
        credentials: 'include',
      },
    )
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },

  async getInvitation(code: string): Promise<InvitationDetails> {
    return jsonRequest<InvitationDetails>(
      `/api/invitations/code/${encodeURIComponent(code)}`,
    )
  },

  async acceptInvitation(
    code: string,
    username: string,
    password: string,
  ): Promise<UserSummary> {
    const user = await jsonRequest<Omit<UserSummary, 'id'> & { id: string }>(
      `/api/invitations/code/${encodeURIComponent(code)}/accept`,
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      },
    )
    return parseUserSummary(user)
  },
}
