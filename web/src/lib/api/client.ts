import { tryDocumentId, userId } from '@/lib/models/ids'
import type { DocumentId, UserId } from '@/lib/models/ids'
import { linkPreviewFromAnswer, type LinkPreview } from '@/lib/models/page/link'
import type {
  AuthMethods,
  CreatedInvitation,
  GroupSummary,
  InvitationDetails,
  InvitationSummary,
  UserSummary,
} from '@/lib/models/types'
import { MEMBER_GROUP, sortGroups } from '@/lib/models/workspace/users'
import {
  ApiError,
  graphqlErrorStatus,
  httpErrorMessage,
  isHtmlErrorResponse,
  NetworkError,
  parsePlanrsErrorBody,
  UnexpectedResponseError,
} from './errors'
import { graphqlRequest } from './graphql'

export { ApiError, NetworkError, UnexpectedResponseError }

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
    throw await failure(response)
  }
  const text = await response.text()
  return (text ? JSON.parse(text) : null) as T
}

async function graphqlOp<T>(
  query: string,
  variables: Record<string, unknown> = {},
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  try {
    return await graphqlRequest<T>(query, variables, undefined, options)
  } catch (error) {
    if (error instanceof ApiError) {
      const status = graphqlErrorStatus(error.code, error.message, error.status)
      if (status !== error.status) {
        throw new ApiError(
          status,
          error.message,
          error.code,
          error.problems,
          error.acknowledged,
          error.fromHtml,
        )
      }
    }
    throw error
  }
}

function parseGroups(value: unknown): string[] {
  if (!Array.isArray(value)) return [MEMBER_GROUP]
  const valid = sortGroups(
    value.filter((entry): entry is string => typeof entry === 'string'),
  )
  return valid.length > 0 ? valid : [MEMBER_GROUP]
}

function parseUserSummary(
  value: Omit<UserSummary, 'id' | 'groups'> & { id: string; groups?: string[] },
): UserSummary {
  return {
    ...value,
    id: userId(value.id),
    groups: parseGroups(value.groups),
  }
}

interface GraphqlUser {
  id: string
  username: string
  groups: string[]
  firstName?: string | null
  lastName?: string | null
  avatarUrl?: string | null
}

function parseGraphqlUser(value: GraphqlUser): UserSummary {
  return {
    id: userId(value.id),
    username: value.username,
    groups: parseGroups(value.groups),
    first_name: value.firstName ?? null,
    last_name: value.lastName ?? null,
    avatar_url: value.avatarUrl ?? null,
  }
}

interface GraphqlInvitation {
  id: string
  groups: string[]
  username: string | null
  usernamePinned: boolean
  createdBy: string
  createdAt: string
  expiresAt: string
  usedAt: string | null
  usedBy: string | null
  revokedAt: string | null
  archivedAt: string | null
}

const INVITATION_FIELDS = `
  id
  groups
  username
  usernamePinned
  createdBy
  createdAt
  expiresAt
  usedAt
  usedBy
  revokedAt
  archivedAt
`

function parseGraphqlInvitation(value: GraphqlInvitation): InvitationSummary {
  return {
    id: value.id,
    groups: parseGroups(value.groups),
    username: value.username,
    username_pinned: value.usernamePinned,
    created_by: userId(value.createdBy),
    created_at: value.createdAt,
    expires_at: value.expiresAt,
    used_at: value.usedAt,
    used_by: value.usedBy ? userId(value.usedBy) : null,
    revoked_at: value.revokedAt,
    archived_at: value.archivedAt,
  }
}

type GroupPayload = Omit<GroupSummary, 'builtin'> & { builtin?: boolean }

function parseGroup(value: GroupPayload): GroupSummary {
  return {
    name: value.name,
    builtin:
      typeof value.builtin === 'boolean'
        ? value.builtin
        : value.name === 'admin' || value.name === 'member',
  }
}

export interface UploadedBlob {
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string | null

  created: boolean
}

type FetchPriority = 'high' | 'low' | 'auto'
type PriorityRequestInit = RequestInit & { priority?: FetchPriority }

async function failure(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '')
  const acknowledged = parsePlanrsErrorBody(text)
  if (acknowledged) {
    return new ApiError(
      response.status,
      acknowledged.message,
      acknowledged.code,
      undefined,
      true,
      false,
    )
  }
  return new ApiError(
    response.status,
    httpErrorMessage(response, text),
    undefined,
    undefined,
    false,
    isHtmlErrorResponse(response, text),
  )
}

async function send(
  input: string,
  init: PriorityRequestInit,
): Promise<Response> {
  try {
    return await fetch(input, init)
  } catch (error) {
    throw new NetworkError(error)
  }
}

const BLOB_NAME_LIMIT = 255

export function blobName(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  return Array.from(clean).slice(0, BLOB_NAME_LIMIT).join('').trim()
}

export function blobUrl(id: string): string {
  return `/api/blobs/${encodeURIComponent(id)}`
}

export async function uploadBlob(
  file: Blob & { name?: string },
  options: {
    document: DocumentId
    id?: DocumentId
    name?: string
    priority?: FetchPriority
  },
): Promise<UploadedBlob> {
  const query = new URLSearchParams({ document: options.document })
  const name = blobName(options.name ?? file.name ?? '')
  if (name !== '') query.set('name', name)
  if (options.id) query.set('id', options.id)
  const response = await send(`/api/blobs?${query}`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': file.type || 'application/octet-stream' },
    body: file,
    ...(options.priority ? { priority: options.priority } : {}),
  })
  if (!response.ok) throw await failure(response)
  let value: Record<string, unknown> | null
  try {
    value = (await response.json()) as Record<string, unknown> | null
  } catch {
    throw new UnexpectedResponseError('The server did not answer with the blob')
  }
  const id = tryDocumentId(value?.id)
  if (!id) throw new UnexpectedResponseError('The server did not name the blob')
  return {
    id,
    name: typeof value?.name === 'string' ? value.name : null,
    media_type:
      typeof value?.media_type === 'string'
        ? value.media_type
        : file.type || 'application/octet-stream',
    size: typeof value?.size === 'number' ? value.size : file.size,
    sha256: typeof value?.sha256 === 'string' ? value.sha256 : null,
    created: response.status === 201,
  }
}

const LINK_PREVIEW_TIMEOUT_MS = 20_000

export async function requestLinkPreview(
  href: string,
  options: { document: DocumentId; signal?: AbortSignal },
): Promise<LinkPreview | null> {
  try {
    const data = await graphqlRequest<{
      previewLink: {
        url: string
        title: string
        description: string | null
        site: string
        image: { id: string; mediaType: string; size: number } | null
      }
    }>(
      `mutation PreviewLink($documentId: String!, $url: String!) {
        previewLink(documentId: $documentId, url: $url) {
          url
          title
          description
          site
          image { id mediaType size }
        }
      }`,
      { documentId: options.document, url: href },
      undefined,
      {
        signal: options.signal ?? AbortSignal.timeout(LINK_PREVIEW_TIMEOUT_MS),
      },
    )
    const raw = data.previewLink
    return linkPreviewFromAnswer({
      url: raw.url,
      title: raw.title,
      description: raw.description,
      site: raw.site,
      image: raw.image
        ? {
            id: raw.image.id,
            media_type: raw.image.mediaType,
            size: raw.image.size,
          }
        : null,
    })
  } catch {
    return null
  }
}

export const api = {
  async setupStatus(
    options: { signal?: AbortSignal } = {},
  ): Promise<{ required: boolean }> {
    return jsonRequest<{ required: boolean }>(
      '/api/setup',
      options.signal ? { signal: options.signal } : {},
    )
  },

  async authMethods(
    options: { signal?: AbortSignal } = {},
  ): Promise<AuthMethods> {
    const methods = await jsonRequest<Partial<AuthMethods> | null>(
      '/api/auth/methods',
      options.signal ? { signal: options.signal } : {},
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
      throw await failure(response)
    }
    return response.text()
  },

  async logout(options: { forgetDevice?: boolean } = {}): Promise<void> {
    const path = options.forgetDevice
      ? '/api/logout?forget_device=true'
      : '/api/logout'
    const response = await fetch(path, {
      method: 'POST',
      credentials: 'include',
    })
    if (!response.ok) {
      throw await failure(response)
    }
  },

  async createGroup(name: string): Promise<GroupSummary> {
    const data = await graphqlOp<{ createGroup: GroupPayload }>(
      `mutation CreateGroup($name: String!) {
        createGroup(name: $name) { name builtin }
      }`,
      { name },
    )
    return parseGroup(data.createGroup)
  },

  async deleteGroup(name: string): Promise<void> {
    await graphqlOp<{ deleteGroup: boolean }>(
      `mutation DeleteGroup($name: String!) { deleteGroup(name: $name) }`,
      { name },
    )
  },

  async createUser(
    username: string,
    password: string,
    groups: string[] = [MEMBER_GROUP],
  ): Promise<UserSummary> {
    const data = await graphqlOp<{ createUser: GraphqlUser }>(
      `mutation CreateUser($username: String!, $password: String!, $groups: [String!]) {
        createUser(username: $username, password: $password, groups: $groups) {
          id username groups firstName lastName avatarUrl
        }
      }`,
      { username, password, groups },
    )
    return parseGraphqlUser(data.createUser)
  },

  async updateUser(
    id: UserId,
    updates: {
      username?: string
      password?: string
      groups?: string[]
      first_name?: string | null
      last_name?: string | null
      avatar_url?: string | null
    },
  ): Promise<UserSummary> {
    const data = await graphqlOp<{ updateUser: GraphqlUser }>(
      `mutation UpdateUser(
        $id: String!,
        $username: String,
        $password: String,
        $groups: [String!],
        $firstName: String,
        $lastName: String,
        $avatarUrl: String
      ) {
        updateUser(
          id: $id,
          username: $username,
          password: $password,
          groups: $groups,
          firstName: $firstName,
          lastName: $lastName,
          avatarUrl: $avatarUrl
        ) {
          id username groups firstName lastName avatarUrl
        }
      }`,
      {
        id,
        username: updates.username ?? null,
        password: updates.password ?? null,
        groups: updates.groups ?? null,
        firstName:
          updates.first_name === undefined ? null : (updates.first_name ?? ''),
        lastName:
          updates.last_name === undefined ? null : (updates.last_name ?? ''),
        avatarUrl:
          updates.avatar_url === undefined ? null : (updates.avatar_url ?? ''),
      },
    )
    return parseGraphqlUser(data.updateUser)
  },

  async uploadAvatar(file: Blob): Promise<UserSummary> {
    const response = await send('/api/me/avatar', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    })
    if (!response.ok) throw await failure(response)
    const user = (await response.json()) as Omit<UserSummary, 'id' | 'groups'> & {
      id: string
      groups?: string[]
    }
    return parseUserSummary(user)
  },

  async removeAvatar(): Promise<UserSummary> {
    const response = await send('/api/me/avatar', {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!response.ok) throw await failure(response)
    const user = (await response.json()) as Omit<UserSummary, 'id' | 'groups'> & {
      id: string
      groups?: string[]
    }
    return parseUserSummary(user)
  },

  async deleteUser(id: UserId): Promise<void> {
    await graphqlOp<{ deleteUser: boolean }>(
      `mutation DeleteUser($id: String!) { deleteUser(id: $id) }`,
      { id },
    )
  },

  async listInvitations(): Promise<InvitationSummary[]> {
    const data = await graphqlOp<{ invitations: GraphqlInvitation[] }>(
      `query Invitations { invitations { ${INVITATION_FIELDS} } }`,
    )
    return data.invitations.map(parseGraphqlInvitation)
  },

  async createInvitation(
    groups: string[],
    username: string | null = null,
    pinUsername = false,
  ): Promise<CreatedInvitation> {
    const data = await graphqlOp<{
      createInvitation: { invitation: GraphqlInvitation; code: string }
    }>(
      `mutation CreateInvitation($groups: [String!], $username: String, $pinUsername: Boolean) {
        createInvitation(groups: $groups, username: $username, pinUsername: $pinUsername) {
          code
          invitation { ${INVITATION_FIELDS} }
        }
      }`,
      {
        groups,
        username: username?.trim() || null,
        pinUsername,
      },
    )
    return {
      code: data.createInvitation.code,
      invitation: parseGraphqlInvitation(data.createInvitation.invitation),
    }
  },

  async revokeInvitation(id: string): Promise<void> {
    await graphqlOp<{ revokeInvitation: boolean }>(
      `mutation RevokeInvitation($id: String!) { revokeInvitation(id: $id) }`,
      { id },
    )
  },

  async archiveInvitation(id: string): Promise<void> {
    await graphqlOp<{ archiveInvitation: boolean }>(
      `mutation ArchiveInvitation($id: String!) { archiveInvitation(id: $id) }`,
      { id },
    )
  },

  async getInvitation(code: string): Promise<InvitationDetails> {
    const details = await jsonRequest<
      Omit<InvitationDetails, 'groups'> & { groups?: string[] }
    >(`/api/invitations/code/${encodeURIComponent(code)}`)
    return {
      ...details,
      groups: parseGroups(details.groups),
    }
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
