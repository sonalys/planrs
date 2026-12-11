import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, api } from './client'
import { graphqlMe } from './graphql'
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
    const error = await api.listUsers().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(502)
    expect((error as ApiError).message).toBe(
      'Could not reach the server (HTTP 502).',
    )
    expect((error as ApiError).message).not.toContain('<html')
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
    const error = await api.listUsers().catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).message).toBe(
      'Request failed (500 Internal Server Error).',
    )
  })
})
