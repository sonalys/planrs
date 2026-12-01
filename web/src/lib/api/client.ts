import { userId } from '@/lib/models/ids'
import type { UserId } from '@/lib/models/ids'
import type {
  AuthMethods,
  CreatedInvitation,
  InvitationDetails,
  InvitationSummary,
  RoleSummary,
  UserSummary,
} from '@/lib/models/types'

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

function parseInvitation(value: {
  id: string
  created_by: string
  used_by: string | null
} & Omit<InvitationSummary, 'id' | 'created_by' | 'used_by'>): InvitationSummary {
  return {
    ...value,
    id: value.id,
    created_by: userId(value.created_by),
    used_by: value.used_by ? userId(value.used_by) : null,
  }
}

type RolePayload = Omit<RoleSummary, 'builtin'> & { builtin?: boolean }

/** A server role; an older server omits `builtin`, so infer it from the name. */
function parseRole(value: RolePayload): RoleSummary {
  return {
    name: value.name,
    is_admin: value.is_admin === true,
    builtin:
      typeof value.builtin === 'boolean'
        ? value.builtin
        : value.name === 'admin' || value.name === 'member',
  }
}

function rolePath(name: string): string {
  return `/api/roles/${encodeURIComponent(name)}`
}

export const api = {
  async setupStatus(): Promise<{ required: boolean }> {
    return jsonRequest<{ required: boolean }>('/api/setup')
  },

  /** What the signed-out screens may offer (FR-OIDC-040, FR-OIDC-063). */
  async authMethods(): Promise<AuthMethods> {
    const methods = await jsonRequest<Partial<AuthMethods> | null>(
      '/api/auth/methods',
    )
    const oidc = methods?.oidc
    return {
      password: methods?.password !== false,
      oidc:
        oidc && typeof oidc.name === 'string'
          ? { name: oidc.name, auto_redirect: oidc.auto_redirect === true }
          : null,
    }
  },

  /** Creates the first administrator; the server responds with a session. */
  async completeSetup(username: string, password: string): Promise<UserSummary> {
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

  /**
   * Ends the session on the server (FR-AUTH-012). With `forgetDevice`, the
   * server also asks the browser to clear the site's storage and cache
   * (FR-AUTH-018, FR-SESSION-004).
   */
  async logout(options: { forgetDevice?: boolean } = {}): Promise<void> {
    const path = options.forgetDevice
      ? '/api/logout?forget_device=true'
      : '/api/logout'
    const response = await fetch(path, {
      method: 'POST',
      credentials: 'include',
    })
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },

  async listUsers(): Promise<UserSummary[]> {
    const users = await jsonRequest<Array<Omit<UserSummary, 'id'> & { id: string }>>(
      '/api/users',
    )
    return users.map(parseUserSummary)
  },

  async listRoles(): Promise<RoleSummary[]> {
    const roles = await jsonRequest<RolePayload[]>('/api/roles')
    return roles.map(parseRole)
  },

  /** Creates a role at level `admin` or `member` (FR-MEMBER-008). */
  async createRole(name: string, isAdmin: boolean): Promise<RoleSummary> {
    const role = await jsonRequest<RolePayload>('/api/roles', {
      method: 'POST',
      body: JSON.stringify({ name, is_admin: isAdmin }),
    })
    return parseRole(role)
  },

  /** Changes the level of a role that is not built in (FR-MEMBER-009). */
  async updateRole(name: string, isAdmin: boolean): Promise<RoleSummary> {
    const role = await jsonRequest<RolePayload>(rolePath(name), {
      method: 'PATCH',
      body: JSON.stringify({ is_admin: isAdmin }),
    })
    return parseRole(role)
  },

  /** Deletes a role nobody holds (FR-MEMBER-010). */
  async deleteRole(name: string): Promise<void> {
    await jsonRequest<null>(rolePath(name), { method: 'DELETE' })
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

  async deleteUser(id: import('@/lib/models/ids').UserId): Promise<void> {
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
    const invitations = await jsonRequest<
      Array<{ id: string; created_by: string; used_by: string | null } & Omit<
        InvitationSummary,
        'id' | 'created_by' | 'used_by'
      >>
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
    const response = await fetch(
      `/api/invitations/${encodeURIComponent(id)}`,
      {
        method: 'DELETE',
        credentials: 'include',
      },
    )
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
