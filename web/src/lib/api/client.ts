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
  NetworkError,
  UnexpectedResponseError,
} from './errors'
import { graphqlRequest } from './graphql'

export { ApiError, NetworkError, UnexpectedResponseError }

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
    throw await failure(response)
  }
  const text = await response.text()
  return (text ? JSON.parse(text) : null) as T
}

/**
 * Maps HTTP 200 GraphQL error codes onto HTTP-equivalent statuses so callers
 * checking `error.status` (e.g. `handleUnauthorized`, conflict notices) work
 * identically across auth REST and GraphQL operations (DR-0111).
 */
async function graphqlOp<T>(
  query: string,
  variables: Record<string, unknown> = {},
  options: { signal?: AbortSignal } = {},
): Promise<T> {
  try {
    return await graphqlRequest<T>(query, variables, undefined, options)
  } catch (error) {
    if (error instanceof ApiError) {
      const status = graphqlErrorStatus(
        error.code,
        error.message,
        error.status,
      )
      if (status !== error.status) {
        throw new ApiError(status, error.message, error.code, error.problems)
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

/** A stored blob as the upload answers it (FR-BLOB-001). */
export interface UploadedBlob {
  id: DocumentId
  name: string | null
  media_type: string
  size: number
  sha256: string | null
  /** True on `201 Created`, false on `200 OK` idempotent replay (FR-BLOB-018). */
  created: boolean
}

type FetchPriority = 'high' | 'low' | 'auto'
type PriorityRequestInit = RequestInit & { priority?: FetchPriority }

async function failure(response: Response): Promise<ApiError> {
  const text = await response.text().catch(() => '')
  return new ApiError(response.status, httpErrorMessage(response, text))
}

/** `fetch`, with a request that got no answer as a `NetworkError`. */
async function send(input: string, init: PriorityRequestInit): Promise<Response> {
  try {
    return await fetch(input, init)
  } catch (error) {
    throw new NetworkError(error)
  }
}

const BLOB_NAME_LIMIT = 255

/**
 * A file name the server records as it is (FR-BLOB-006): no control or
 * format characters (such as bidirectional overrides) and at most 255
 * characters, so a long or odd name does not refuse the whole upload.
 */
export function blobName(name: string): string {
  const clean = name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  return Array.from(clean).slice(0, BLOB_NAME_LIMIT).join('').trim()
}

/** Where a blob's bytes are read from (FR-BLOB-010). */
export function blobUrl(id: string): string {
  return `/api/blobs/${encodeURIComponent(id)}`
}

/**
 * Upload a file as a blob for the document `document`, which the member must
 * be able to write; the document's readers can then read it (FR-BLOB). The
 * body is the raw file and its media type the `Content-Type` header, so this
 * does not go through GraphQL. `id` names the blob document, for an image
 * queued on this device: its pending document is filled, and a replay changes
 * nothing (FR-BLOB-018). `name` replaces the file's own name.
 */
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

/** How long the app waits for a preview, in milliseconds. */
const LINK_PREVIEW_TIMEOUT_MS = 20_000

/**
 * Ask the server over GraphQL (`Mutation.previewLink`, FR-GRAPHQL-063) for the
 * preview of `href`, with `document` as the document the link is added to; its
 * thumbnail becomes a blob that document refers to (FR-UNFURL-001). Answers
 * `null` for every failure: no connection, previews turned off, a link the
 * server will not fetch, or a page without a preview. A failed preview is
 * never an error to show (FR-LINK-004, FR-PROP-068).
 */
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
        // The server answers within ten seconds (NFR-UNFURL-001); a request
        // that hangs longer ends, so a loading state never sticks.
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

/**
 * Auth bootstrap routes stay on REST (HTTP cookie / Clear-Site-Data /
 * works_signed_out). All user, group, and invitation administration operations
 * go through `/api/graphql` (FR-GRAPHQL-061, FR-GRAPHQL-062, DR-0111).
 */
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
      throw await failure(response)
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
      throw await failure(response)
    }
  },

  /** Creates a custom group (`FR-GRAPHQL-061`, `FR-MEMBER-008`). */
  async createGroup(name: string): Promise<GroupSummary> {
    const data = await graphqlOp<{ createGroup: GroupPayload }>(
      `mutation CreateGroup($name: String!) {
        createGroup(name: $name) { name builtin }
      }`,
      { name },
    )
    return parseGroup(data.createGroup)
  },

  /** Deletes a custom group nobody holds (`FR-GRAPHQL-061`, `FR-MEMBER-010`). */
  async deleteGroup(name: string): Promise<void> {
    await graphqlOp<{ deleteGroup: boolean }>(
      `mutation DeleteGroup($name: String!) { deleteGroup(name: $name) }`,
      { name },
    )
  },

  /** Creates a workspace user (`FR-GRAPHQL-061`). */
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

  /** Updates a user's username, password, or groups (`FR-GRAPHQL-061`). */
  async updateUser(
    id: UserId,
    updates: { username?: string; password?: string; groups?: string[] },
  ): Promise<UserSummary> {
    const data = await graphqlOp<{ updateUser: GraphqlUser }>(
      `mutation UpdateUser($id: String!, $username: String, $password: String, $groups: [String!]) {
        updateUser(id: $id, username: $username, password: $password, groups: $groups) {
          id username groups firstName lastName avatarUrl
        }
      }`,
      {
        id,
        username: updates.username ?? null,
        password: updates.password ?? null,
        groups: updates.groups ?? null,
      },
    )
    return parseGraphqlUser(data.updateUser)
  },

  /** Soft-deletes a workspace user (`FR-GRAPHQL-061`). */
  async deleteUser(id: UserId): Promise<void> {
    await graphqlOp<{ deleteUser: boolean }>(
      `mutation DeleteUser($id: String!) { deleteUser(id: $id) }`,
      { id },
    )
  },

  /** Lists active/archived workspace invitations (`FR-GRAPHQL-062`). */
  async listInvitations(): Promise<InvitationSummary[]> {
    const data = await graphqlOp<{ invitations: GraphqlInvitation[] }>(
      `query Invitations { invitations { ${INVITATION_FIELDS} } }`,
    )
    return data.invitations.map(parseGraphqlInvitation)
  },

  /** Creates a single-use invitation link (`FR-GRAPHQL-062`). */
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

  /** Revokes an active invitation (`FR-GRAPHQL-062`). */
  async revokeInvitation(id: string): Promise<void> {
    await graphqlOp<{ revokeInvitation: boolean }>(
      `mutation RevokeInvitation($id: String!) { revokeInvitation(id: $id) }`,
      { id },
    )
  },

  /** Archives an invitation (`FR-GRAPHQL-062`). */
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
