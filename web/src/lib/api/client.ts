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

export class ApiError extends Error {
  readonly status: number
  /**
   * The GraphQL error's `extensions.code` (`INTERNAL`, `BAD_REQUEST`,
   * `FORBIDDEN`, `NOT_FOUND`), when the server named one.
   */
  readonly code: string | undefined

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/**
 * Formats a non-2xx HTTP response body into a human-readable error message
 * (`FR-PLUGIN-105`), suppressing raw HTML error pages from reverse proxies
 * (such as HTTP 502/503/504 gateway pages).
 */
export function httpErrorMessage(response: Response, text: string): string {
  const trimmed = text.trim()
  const contentType = response.headers?.get('content-type')?.toLowerCase() ?? ''
  const lower = trimmed.toLowerCase()
  const isHtml =
    contentType.includes('text/html') ||
    contentType.includes('application/xhtml') ||
    lower.startsWith('<!doctype html') ||
    lower.startsWith('<html') ||
    lower.startsWith('<head') ||
    lower.startsWith('<body')
  if (isHtml) {
    if (
      response.status === 502 ||
      response.status === 503 ||
      response.status === 504
    ) {
      return `Could not reach the server (HTTP ${response.status}).`
    }
    return response.statusText
      ? `Request failed (${response.status} ${response.statusText}).`
      : `Request failed (HTTP ${response.status}).`
  }
  return trimmed || response.statusText || `HTTP ${response.status}`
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
    throw await failure(response)
  }
  const text = await response.text()
  return (text ? JSON.parse(text) : null) as T
}

/**
 * Remaining REST surface: login and user administration. All workspace
 * data, document mutations, activity, history, and relations use `/api/graphql`.
 */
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

function parseCreatedInvitation(value: {
  invitation: Omit<InvitationSummary, 'created_by' | 'used_by' | 'groups'> & {
    created_by: string
    used_by: string | null
    groups?: string[]
  }
  code: string
}): CreatedInvitation {
  return {
    code: value.code,
    invitation: {
      ...value.invitation,
      groups: parseGroups(value.invitation.groups),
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
    groups?: string[]
  } & Omit<InvitationSummary, 'id' | 'created_by' | 'used_by' | 'groups'>,
): InvitationSummary {
  return {
    ...value,
    id: value.id,
    groups: parseGroups(value.groups),
    created_by: userId(value.created_by),
    used_by: value.used_by ? userId(value.used_by) : null,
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

function groupPath(name: string): string {
  return `/api/groups/${encodeURIComponent(name)}`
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

/** The request got no answer: no connection, or the server is unreachable. */
export class NetworkError extends Error {
  constructor(cause: unknown) {
    super('No connection to the server', { cause })
    this.name = 'NetworkError'
  }
}

/** The server accepted the request but answered with something unexpected. */
export class UnexpectedResponseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnexpectedResponseError'
  }
}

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
 * does not go through `jsonRequest`. `id` names the blob document, for an
 * image queued on this device: its pending document is filled, and a replay
 * changes nothing (FR-BLOB-018). `name` replaces the file's own name.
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

/**
 * Let the readers of `document` read the blob `blob` too, for an image block
 * pasted or duplicated into it (FR-BLOB).
 */
export async function addBlobReference(
  blob: DocumentId,
  document: DocumentId,
  options: { priority?: FetchPriority } = {},
): Promise<void> {
  const response = await send(
    `${blobUrl(blob)}/references/${encodeURIComponent(document)}`,
    {
      method: 'PUT',
      credentials: 'include',
      ...(options.priority ? { priority: options.priority } : {}),
    },
  )
  if (!response.ok) throw await failure(response)
}

/** How long the app waits for a preview, in milliseconds. */
const LINK_PREVIEW_TIMEOUT_MS = 20_000

/**
 * Ask the server for the preview of `href`, with `document` as the document
 * the link is added to; its thumbnail becomes a blob that document refers to
 * (FR-UNFURL-001). Answers `null` for every failure: no connection, previews
 * turned off, a link the server will not fetch, or a page without a preview.
 * A failed preview is never an error to show (FR-LINK-004, FR-PROP-068).
 */
export async function requestLinkPreview(
  href: string,
  options: { document: DocumentId; signal?: AbortSignal },
): Promise<LinkPreview | null> {
  const query = new URLSearchParams({ document: options.document })
  try {
    const response = await fetch(`/api/link-previews?${query}`, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: href }),
      // The server answers within ten seconds (NFR-UNFURL-001); a request
      // that hangs longer ends, so a loading state never sticks.
      signal: options.signal ?? AbortSignal.timeout(LINK_PREVIEW_TIMEOUT_MS),
    })
    if (response.status !== 200) return null
    return linkPreviewFromAnswer(await response.json())
  } catch {
    return null
  }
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

  async listUsers(): Promise<UserSummary[]> {
    const users = await jsonRequest<Array<Omit<UserSummary, 'id'> & { id: string }>>(
      '/api/users',
    )
    return users.map(parseUserSummary)
  },

  async listGroups(): Promise<GroupSummary[]> {
    const groups = await jsonRequest<GroupPayload[]>('/api/groups')
    return groups.map(parseGroup)
  },

  /** Creates a custom group (FR-MEMBER-008). */
  async createGroup(name: string): Promise<GroupSummary> {
    const group = await jsonRequest<GroupPayload>('/api/groups', {
      method: 'POST',
      body: JSON.stringify({ name }),
    })
    return parseGroup(group)
  },

  /** Deletes a custom group nobody holds (FR-MEMBER-010). */
  async deleteGroup(name: string): Promise<void> {
    await jsonRequest<null>(groupPath(name), { method: 'DELETE' })
  },

  async createUser(
    username: string,
    password: string,
    groups: string[] = [MEMBER_GROUP],
  ): Promise<UserSummary> {
    const user = await jsonRequest<Omit<UserSummary, 'id'> & { id: string }>(
      '/api/users',
      {
        method: 'POST',
        body: JSON.stringify({ username, password, groups }),
      },
    )
    return parseUserSummary(user)
  },

  async updateUser(
    id: UserId,
    updates: { username?: string; password?: string; groups?: string[] },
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
      throw await failure(response)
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
    groups: string[],
    username: string | null = null,
    pinUsername = false,
  ): Promise<CreatedInvitation> {
    const created = await jsonRequest<{
      invitation: Omit<InvitationSummary, 'created_by' | 'used_by' | 'groups'> & {
        created_by: string
        used_by: string | null
        groups?: string[]
      }
      code: string
    }>('/api/invitations', {
      method: 'POST',
      body: JSON.stringify({
        groups,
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
      throw await failure(response)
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
      throw await failure(response)
    }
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
