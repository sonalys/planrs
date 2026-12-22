import { afterEach, describe, expect, it, vi } from 'vitest'
import { documentId, userId } from '@/lib/models/ids'
import {
  ApiError,
  api,
  NetworkError,
  requestLinkPreview,
  UnexpectedResponseError,
} from './client'
import { graphqlErrorStatus } from './errors'
import { graphqlMe, graphqlRequest } from './graphql'
import { isNetworkError } from './offline'
import { isSessionEndedError } from './sessionEnd'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('logout', () => {
  it('asks the server to forget the device only when told to', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }))
    vi.stubGlobal('fetch', fetchMock)

    await api.logout({ forgetDevice: true })
    await api.logout()

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      '/api/logout?forget_device=true',
      { method: 'POST', credentials: 'include' },
    )
    expect(fetchMock).toHaveBeenNthCalledWith(2, '/api/logout', {
      method: 'POST',
      credentials: 'include',
    })
  })
  it('rejects when the server does not confirm', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 500 })),
    )
    await expect(api.logout({ forgetDevice: true })).rejects.toBeInstanceOf(
      ApiError,
    )
  })
})

describe('an ended session', () => {
  it('turns an acknowledged GraphQL HTTP 401 into a session-ended ApiError while treating proxy 401 as offline', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              planrs_error: true,
              code: 'SESSION_EXPIRED',
              error: 'Session expired',
            }),
            {
              status: 401,
              headers: { 'Content-Type': 'application/json' },
            },
          ),
      ),
    )
    const error = await graphqlMe().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(401)
    expect((error as ApiError).acknowledged).toBe(true)
    expect(isSessionEndedError(error)).toBe(true)
    expect(isNetworkError(error)).toBe(false)

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<!doctype html><html><body>Proxy Auth</body></html>', {
            status: 401,
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
    )
    const proxyError = await graphqlMe().catch((reason: unknown) => reason)
    expect(proxyError).toBeInstanceOf(ApiError)
    expect((proxyError as ApiError).status).toBe(401)
    expect((proxyError as ApiError).acknowledged).toBe(false)
    expect(isSessionEndedError(proxyError)).toBe(false)
    expect(isNetworkError(proxyError)).toBe(true)
  })

  it('treats server 5xx, INTERNAL, NetworkError, and unacknowledged 403 identically to offline', () => {
    expect(isNetworkError(new NetworkError(new Error('dropped')))).toBe(true)
    expect(isNetworkError(new UnexpectedResponseError('bad json'))).toBe(true)
    expect(isNetworkError(new ApiError(500, 'Internal error'))).toBe(true)
    expect(
      isNetworkError(
        new ApiError(200, 'Internal error', 'INTERNAL', undefined, true),
      ),
    ).toBe(true)
    expect(isNetworkError(new ApiError(403, 'Proxy blocked'))).toBe(true)
    expect(
      isNetworkError(
        new ApiError(403, 'Forbidden', 'FORBIDDEN', undefined, true),
      ),
    ).toBe(false)
    expect(
      isNetworkError(
        new ApiError(
          401,
          'Invalid credentials',
          'INVALID_CREDENTIALS',
          undefined,
          true,
        ),
      ),
    ).toBe(false)
  })
})

describe('HTML gateway error sanitization', () => {
  it('replaces reverse-proxy HTML 502/503/504 pages with a plain reachability message', async () => {
    const html =
      '<!doctype html> <html lang="en" class="dark"><head><title>NetBird Service</title></head><body>502</body></html>'
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(html, {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          }),
      ),
    )
    const error = await api.setupStatus().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(502)
    expect((error as ApiError).message).toBe(
      'Could not reach the server (HTTP 502).',
    )
    expect((error as ApiError).message).not.toContain('<html')

    const gqlError = await api
      .createGroup('engineering')
      .catch((reason: unknown) => reason)
    expect(gqlError).toBeInstanceOf(ApiError)
    expect((gqlError as ApiError).status).toBe(502)
    expect((gqlError as ApiError).message).toBe(
      'Could not reach the server (HTTP 502).',
    )
  })
  it('suppresses raw HTML on non-gateway HTTP errors even without text/html Content-Type', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<!doctype html><html><body>Error</body></html>', {
            status: 500,
            statusText: 'Internal Server Error',
          }),
      ),
    )
    const error = await api.setupStatus().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).message).toBe(
      'Request failed (500 Internal Server Error).',
    )
  })
})

describe('GraphQL error status mapping and ported API operations (DR-0111)', () => {
  it('treats HTTP 200 GraphQL FORBIDDEN/"Unauthorized" as 401 session-ended while keeping real 403 distinct', () => {
    expect(graphqlErrorStatus('FORBIDDEN', 'Unauthorized', 200)).toBe(401)
    expect(graphqlErrorStatus('FORBIDDEN', 'Forbidden', 200)).toBe(403)
    expect(graphqlErrorStatus('UNPROCESSABLE_ENTITY', 'bad', 200)).toBe(422)
    expect(graphqlErrorStatus('PLUGINS_OFF', 'off', 200)).toBe(404)
    expect(graphqlErrorStatus('FORBIDDEN', 'Unauthorized', 502)).toBe(502)

    expect(
      isSessionEndedError(
        new ApiError(200, 'Unauthorized', 'FORBIDDEN', undefined, true),
      ),
    ).toBe(true)
    expect(
      isSessionEndedError(new ApiError(200, 'Unauthorized', 'FORBIDDEN')),
    ).toBe(false)
    expect(
      isSessionEndedError(
        new ApiError(
          200,
          'You do not have access to this data.',
          'FORBIDDEN',
          undefined,
          true,
        ),
      ),
    ).toBe(false)
  })
  it('throws UnexpectedResponseError on non-JSON or missing-data HTTP 200 GraphQL responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<html>portal</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
    )
    await expect(graphqlRequest('{ me { id } }')).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    )

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ data: null, errors: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )
    await expect(graphqlRequest('{ me { id } }')).rejects.toBeInstanceOf(
      UnexpectedResponseError,
    )
  })
  it('executes users, groups, invitations, and link preview operations over /api/graphql', async () => {
    const u1 = userId('0190a000-0000-7000-8000-000000000701')
    const doc = documentId('0190a000-0000-7000-8000-000000000702')
    const blob = documentId('0190a000-0000-7000-8000-000000000703')
    const gqlOk = (data: Record<string, unknown>) =>
      new Response(JSON.stringify({ data, errors: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      if (query.includes('createUser')) {
        return gqlOk({
          createUser: {
            id: u1,
            username: 'ada',
            groups: ['member'],
            firstName: 'Ada',
            lastName: null,
            avatarUrl: null,
          },
        })
      }
      if (query.includes('updateUser')) {
        return gqlOk({
          updateUser: {
            id: u1,
            username: 'augusta',
            groups: ['admin'],
            firstName: 'Ada',
            lastName: null,
            avatarUrl: null,
          },
        })
      }
      if (query.includes('deleteUser')) return gqlOk({ deleteUser: true })
      if (query.includes('deleteGroup')) return gqlOk({ deleteGroup: true })
      if (query.includes('createInvitation')) {
        return gqlOk({
          createInvitation: {
            code: 'INV123',
            invitation: {
              id: 'inv-1',
              groups: ['member'],
              username: 'bob',
              usernamePinned: true,
              createdBy: u1,
              createdAt: '2026-12-13T00:00:00Z',
              expiresAt: '2026-12-20T00:00:00Z',
              usedAt: null,
              usedBy: null,
              revokedAt: null,
              archivedAt: null,
            },
          },
        })
      }
      if (query.includes('invitations')) {
        return gqlOk({
          invitations: [
            {
              id: 'inv-1',
              groups: ['member'],
              username: 'bob',
              usernamePinned: true,
              createdBy: u1,
              createdAt: '2026-12-13T00:00:00Z',
              expiresAt: '2026-12-20T00:00:00Z',
              usedAt: null,
              usedBy: null,
              revokedAt: null,
              archivedAt: null,
            },
          ],
        })
      }
      if (query.includes('revokeInvitation'))
        return gqlOk({ revokeInvitation: true })
      if (query.includes('archiveInvitation'))
        return gqlOk({ archiveInvitation: true })
      if (query.includes('previewLink')) {
        return gqlOk({
          previewLink: {
            url: 'https://example.com/a',
            title: 'Example',
            description: 'Desc',
            site: 'example.com',
            image: { id: blob, mediaType: 'image/png', size: 123 },
          },
        })
      }
      throw new Error(`unexpected query: ${query}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    const created = await api.createUser('ada', 'secret', ['member'])
    expect(created).toMatchObject({
      id: u1,
      username: 'ada',
      first_name: 'Ada',
    })
    const updated = await api.updateUser(u1, {
      username: 'augusta',
      groups: ['admin'],
    })
    expect(updated).toMatchObject({
      id: u1,
      username: 'augusta',
      groups: ['admin'],
    })
    await api.deleteUser(u1)
    await api.deleteGroup('design')
    const invite = await api.createInvitation(['member'], 'bob', true)
    expect(invite.code).toBe('INV123')
    expect(invite.invitation.username_pinned).toBe(true)
    const invites = await api.listInvitations()
    expect(invites).toHaveLength(1)
    await api.revokeInvitation('inv-1')
    await api.archiveInvitation('inv-1')
    const preview = await requestLinkPreview('https://example.com/a', {
      document: doc,
    })
    expect(preview).toMatchObject({
      title: 'Example',
      description: 'Desc',
      site: 'example.com',
      image: { blob },
    })
  })

  it('sends profile fields on updateUser and supports avatar upload and removal', async () => {
    const u1 = userId('0190a000-0000-7000-8000-000000000099')
    const uploadedUrl = `/api/avatars/${'b'.repeat(64)}.png`
    const calls: Array<{ path: string; method: string; body: unknown }> = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (path: string, init?: RequestInit) => {
        const method = init?.method ?? 'GET'
        if (path === '/api/graphql') {
          const parsed = JSON.parse(String(init?.body)) as {
            query: string
            variables: Record<string, unknown>
          }
          calls.push({ path, method, body: parsed.variables })
          return new Response(
            JSON.stringify({
              data: {
                updateUser: {
                  id: u1,
                  username: 'alice',
                  groups: ['member'],
                  firstName: 'Ada',
                  lastName: null,
                  avatarUrl: 'https://example.com/ada.png',
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        calls.push({ path, method, body: init?.body })
        if (path === '/api/me/avatar' && method === 'POST') {
          return new Response(
            JSON.stringify({
              id: u1,
              username: 'alice',
              groups: ['member'],
              first_name: 'Ada',
              last_name: null,
              avatar_url: uploadedUrl,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (path === '/api/me/avatar' && method === 'DELETE') {
          return new Response(
            JSON.stringify({
              id: u1,
              username: 'alice',
              groups: ['member'],
              first_name: 'Ada',
              last_name: null,
              avatar_url: null,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        throw new Error(`unexpected request: ${method} ${path}`)
      }),
    )

    const updated = await api.updateUser(u1, {
      first_name: 'Ada',
      last_name: null,
      avatar_url: 'https://example.com/ada.png',
    })
    expect(updated).toMatchObject({
      id: u1,
      first_name: 'Ada',
      last_name: null,
      avatar_url: 'https://example.com/ada.png',
    })
    expect(calls[0]?.body).toEqual({
      id: u1,
      username: null,
      password: null,
      groups: null,
      firstName: 'Ada',
      lastName: '',
      avatarUrl: 'https://example.com/ada.png',
    })

    const uploaded = await api.uploadAvatar(
      new File(['png'], 'avatar.png', { type: 'image/png' }),
    )
    expect(uploaded.avatar_url).toBe(uploadedUrl)

    const removed = await api.removeAvatar()
    expect(removed.avatar_url).toBeNull()
  })
})
