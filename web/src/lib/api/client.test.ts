import { afterEach, describe, expect, it, vi } from 'vitest'
import { documentId, userId } from '@/lib/models/ids'
import { ApiError, api, requestLinkPreview, UnexpectedResponseError } from './client'
import { graphqlErrorStatus } from './errors'
import { graphqlMe, graphqlRequest } from './graphql'
import { isSessionEndedError } from './sessionEnd'

/*
 * Requirements: signing out asks the server to clear the site's data only on
 * request, and a refusal because the session ended surfaces as a `401` from
 * HTTP and GraphQL alike (FR-AUTH-016, FR-SESSION-004).
 */

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('logout', () => {
  // FR-SESSION-004, FR-AUTH-018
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

  // FR-SESSION-005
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
  // FR-AUTH-016, FR-SESSION-010
  it('turns a GraphQL HTTP 401 into an ApiError with status 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ errors: [{ message: 'ended' }] }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          }),
      ),
    )
    const error = await graphqlMe().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(401)
    expect(isSessionEndedError(error)).toBe(true)
  })
})

describe('HTML gateway error sanitization', () => {
  // FR-PLUGIN-105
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

    const gqlError = await api.createGroup('engineering').catch((reason: unknown) => reason)
    expect(gqlError).toBeInstanceOf(ApiError)
    expect((gqlError as ApiError).status).toBe(502)
    expect((gqlError as ApiError).message).toBe(
      'Could not reach the server (HTTP 502).',
    )
  })

  // FR-PLUGIN-105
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
  // FR-AUTH-016, FR-SESSION-010, FR-SESSION-011
  it('treats HTTP 200 GraphQL FORBIDDEN/"Unauthorized" as 401 session-ended while keeping real 403 distinct', () => {
    expect(graphqlErrorStatus('FORBIDDEN', 'Unauthorized', 200)).toBe(401)
    expect(graphqlErrorStatus('FORBIDDEN', 'Forbidden', 200)).toBe(403)
    expect(graphqlErrorStatus('UNPROCESSABLE_ENTITY', 'bad', 200)).toBe(422)
    expect(graphqlErrorStatus('PLUGINS_OFF', 'off', 200)).toBe(404)
    expect(graphqlErrorStatus('FORBIDDEN', 'Unauthorized', 502)).toBe(502)

    expect(
      isSessionEndedError(new ApiError(200, 'Unauthorized', 'FORBIDDEN')),
    ).toBe(true)
    expect(
      isSessionEndedError(
        new ApiError(200, 'You do not have access to this data.', 'FORBIDDEN'),
      ),
    ).toBe(false)
  })

  // FR-GRAPHQL-061, FR-GRAPHQL-062, FR-GRAPHQL-063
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

  // FR-GRAPHQL-061, FR-GRAPHQL-062, FR-GRAPHQL-063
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
      if (query.includes('revokeInvitation')) return gqlOk({ revokeInvitation: true })
      if (query.includes('archiveInvitation')) return gqlOk({ archiveInvitation: true })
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
    expect(created).toMatchObject({ id: u1, username: 'ada', first_name: 'Ada' })
    const updated = await api.updateUser(u1, { username: 'augusta', groups: ['admin'] })
    expect(updated).toMatchObject({ id: u1, username: 'augusta', groups: ['admin'] })
    await api.deleteUser(u1)
    await api.deleteGroup('design')
    const invite = await api.createInvitation(['member'], 'bob', true)
    expect(invite.code).toBe('INV123')
    expect(invite.invitation.username_pinned).toBe(true)
    const invites = await api.listInvitations()
    expect(invites).toHaveLength(1)
    await api.revokeInvitation('inv-1')
    await api.archiveInvitation('inv-1')
    const preview = await requestLinkPreview('https://example.com/a', { document: doc })
    expect(preview).toMatchObject({
      title: 'Example',
      description: 'Desc',
      site: 'example.com',
      image: { blob },
    })
  })
})
