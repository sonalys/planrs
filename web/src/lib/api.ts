import type {
  AccessRelation,
  AccountSummary,
  DocumentActivity,
  DocumentAudit,
  DocumentSearchResult,
  DocumentSummary,
  HistoryEvent,
  Page,
  WhoAmI,
} from './types'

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

function pageQuery(cursor: string | null | undefined, limit: number): string {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('before', cursor)
  return params.toString()
}

function documentQuery(
  cursor: string | null | undefined,
  limit: number,
  properties: Record<string, string>,
  trashed: boolean,
): string {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('before', cursor)
  if (trashed) params.set('trash', 'true')
  for (const [key, value] of Object.entries(properties)) {
    params.set(key, value)
  }
  return params.toString()
}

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

  whoami(): Promise<WhoAmI> {
    return jsonRequest<WhoAmI>('/whoami')
  },

  getDocument(id: string): Promise<DocumentSummary> {
    return jsonRequest<DocumentSummary>(
      `/documents/${encodeURIComponent(id)}`,
    )
  },

  getDocumentActivity(id: string): Promise<DocumentActivity> {
    return jsonRequest<DocumentActivity>(
      `/documents/${encodeURIComponent(id)}/activity`,
    )
  },

  getDocumentAudit(id: string, actorId?: string): Promise<DocumentAudit> {
    const query = actorId
      ? `?actor_id=${encodeURIComponent(actorId)}`
      : ''
    return jsonRequest<DocumentAudit>(
      `/documents/${encodeURIComponent(id)}/audit${query}`,
    )
  },

  getDocumentAccess(
    id: string,
  ): Promise<{
    read: boolean
    write: boolean
    deleted_at: string | null
  }> {
    return jsonRequest<{
      read: boolean
      write: boolean
      deleted_at: string | null
    }>(`/documents/${encodeURIComponent(id)}/access`)
  },

  getMyAccessRelations(): Promise<AccessRelation[]> {
    return jsonRequest<AccessRelation[]>('/access/me')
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

  listAccessRelations(
    objectType: 'document' | 'folder',
    objectId: string,
  ): Promise<AccessRelation[]> {
    return jsonRequest<AccessRelation[]>(
      `/access/${objectType}/${encodeURIComponent(objectId)}`,
    )
  },

  async setAccessRelation(
    objectType: 'document' | 'folder',
    objectId: string,
    subjectId: string,
    relation: 'viewer' | 'editor' | 'blocked',
  ): Promise<void> {
    const response = await fetch(
      `/access/${objectType}/${encodeURIComponent(objectId)}/${encodeURIComponent(subjectId)}`,
      {
        method: 'PUT',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relation }),
      },
    )
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },

  async deleteAccessRelation(
    objectType: 'document' | 'folder',
    objectId: string,
    subjectId: string,
  ): Promise<void> {
    const response = await fetch(
      `/access/${objectType}/${encodeURIComponent(objectId)}/${encodeURIComponent(subjectId)}`,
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

  createDocument(
    properties: Record<string, unknown> = {},
  ): Promise<DocumentSummary> {
    return jsonRequest<DocumentSummary>('/documents', {
      method: 'POST',
      body: JSON.stringify({ properties }),
    })
  },

  listDocuments(
    cursor: string | null,
    limit = 10,
    properties: Record<string, string> = {},
    trashed = false,
  ): Promise<Page<DocumentSummary>> {    return jsonRequest<Page<DocumentSummary>>(
      `/documents?${documentQuery(cursor, limit, properties, trashed)}`,
    )
  },

  searchDocuments(
    query: string,
    limit = 20,
    trashed = false,
  ): Promise<Page<DocumentSearchResult>> {
    const params = new URLSearchParams({
      q: query,
      limit: String(limit),
    })
    if (trashed) params.set('trash', 'true')
    return jsonRequest<Page<DocumentSearchResult>>(
      `/documents/search?${params.toString()}`,
    )
  },

  updateDocumentProperties(
    id: string,
    properties: Record<string, unknown>,
  ): Promise<DocumentSummary> {
    return jsonRequest<DocumentSummary>(
      `/documents/${encodeURIComponent(id)}/properties`,
      {
        method: 'PATCH',
        body: JSON.stringify({ properties }),
      },
    )
  },

  async deleteDocument(id: string): Promise<void> {
    const response = await fetch(`/documents/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      credentials: 'include',
    })
    if (!response.ok) {
      const text = await response.text()
      throw new ApiError(response.status, text || response.statusText)
    }
  },

  restoreDocument(id: string): Promise<DocumentSummary> {
    return jsonRequest<DocumentSummary>(
      `/documents/${encodeURIComponent(id)}/restore`,
      { method: 'POST' },
    )
  },

  listEvents(
    documentId: string,
    cursor: string | null,
    limit = 10,
  ): Promise<Page<HistoryEvent>> {
    const id = encodeURIComponent(documentId)
    return jsonRequest<Page<HistoryEvent>>(
      `/documents/${id}/events?${pageQuery(cursor, limit)}`,
    )
  },
}
