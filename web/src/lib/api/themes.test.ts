import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, NetworkError, UnexpectedResponseError } from './client'
import { ThemeProblemsError, themesApi } from './themes'

/*
 * Requirements (src/controller/themes.spec.md, FR-GRAPHQL-065, DR-0111): the
 * theme admin client routes all 11 operations over `/api/graphql`, maps
 * `extensions.problems` to `ThemeProblemsError`, throws
 * `UnexpectedResponseError` on non-JSON / empty HTTP 200 responses, maps
 * network failures to `NetworkError`, and sanitizes proxy HTML 502 responses.
 */

function gqlOk(data: Record<string, unknown>): Response {
  return new Response(JSON.stringify({ data, errors: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  })
}

function gqlErr(
  message: string,
  code: string,
  problems?: Array<{ field: string; message: string }>,
): Response {
  return new Response(
    JSON.stringify({
      data: null,
      errors: [
        {
          message,
          extensions: problems ? { code, problems } : { code },
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  )
}

function parseCall(call: unknown[]): {
  path: string
  query: string
  variables: Record<string, unknown>
} {
  const path = String(call[0])
  const init = call[1] as RequestInit | undefined
  const body = JSON.parse(String(init?.body)) as {
    query: string
    variables: Record<string, unknown>
  }
  return { path, query: body.query, variables: body.variables }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('themes API client', () => {
  // FR-THEME-011..016, FR-GRAPHQL-065
  it('routes all admin theme queries and mutations over /api/graphql', async () => {
    const fetchMock = vi.fn(async (_path: string, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      if (query.includes('adminThemes')) {
        return gqlOk({ adminThemes: JSON.stringify({ installations: [{ id: 'th-1' }] }) })
      }
      if (query.includes('adminThemeIndexes')) {
        return gqlOk({
          adminThemeIndexes: JSON.stringify([{ id: 'idx-1', url: 'https://t.test/index.json' }]),
        })
      }
      if (query.includes('addThemeIndex')) {
        return gqlOk({
          addThemeIndex: JSON.stringify({ id: 'idx-1', url: 'https://t.test/index.json' }),
        })
      }
      if (query.includes('removeThemeIndex')) return gqlOk({ removeThemeIndex: true })
      if (query.includes('adminThemeStore')) {
        return gqlOk({ adminThemeStore: JSON.stringify({ indexes: [], updates: [] }) })
      }
      if (query.includes('inspectThemeUpdate')) {
        return gqlOk({
          inspectThemeUpdate: JSON.stringify({
            sha256: 'aa',
            public_key: 'pk',
            public_key_fingerprint: 'fp',
            signature_verified: true,
            manifest: null,
            compatibility: null,
            problems: [],
          }),
        })
      }
      if (query.includes('inspectTheme')) {
        return gqlOk({
          inspectTheme: JSON.stringify({
            sha256: 'aa',
            public_key: 'pk',
            public_key_fingerprint: 'fp',
            signature_verified: true,
            manifest: null,
            problems: [],
          }),
        })
      }
      if (query.includes('installTheme')) {
        return gqlOk({ installTheme: JSON.stringify({ id: 'th-1', name: 'Ocean' }) })
      }
      if (query.includes('updateTheme')) {
        return gqlOk({ updateTheme: JSON.stringify({ id: 'th-1', enabled: false }) })
      }
      if (query.includes('removeTheme')) return gqlOk({ removeTheme: true })
      if (query.includes('upgradeTheme')) {
        return gqlOk({ upgradeTheme: JSON.stringify({ id: 'th-1', version: '2.0.0' }) })
      }
      throw new Error(`unexpected query: ${query}`)
    })
    vi.stubGlobal('fetch', fetchMock)

    expect((await themesApi.installations()).installations).toHaveLength(1)
    expect(await themesApi.indexes()).toHaveLength(1)
    expect((await themesApi.addIndex('https://t.test/index.json')).id).toBe('idx-1')
    await themesApi.removeIndex('idx-1')
    expect(await themesApi.store()).toEqual({ indexes: [], updates: [] })
    expect(
      (
        await themesApi.inspect({
          index_id: 'idx-1',
          theme_id: 'acme.ocean',
          version: '1.0.0',
        })
      ).signature_verified,
    ).toBe(true)
    expect((await themesApi.install({ name: 'Ocean' })).id).toBe('th-1')
    expect((await themesApi.update('th-1', { enabled: false })).enabled).toBe(false)
    await themesApi.remove('th-1')
    expect(
      (
        await themesApi.inspectUpdate('th-1', {
          index_id: 'idx-1',
          version: '2.0.0',
        })
      ).signature_verified,
    ).toBe(true)
    expect(
      (
        await themesApi.upgrade('th-1', {
          index_id: 'idx-1',
          version: '2.0.0',
          acknowledge_breaking: true,
        })
      ).id,
    ).toBe('th-1')

    expect(fetchMock).toHaveBeenCalledTimes(11)
    for (const call of fetchMock.mock.calls) {
      expect(parseCall(call).path).toBe('/api/graphql')
    }
  })

  // FR-THEME-013, FR-GRAPHQL-065
  it('maps GraphQL extensions.problems to ThemeProblemsError with 422 status', async () => {
    const problems = [{ field: 'name', message: 'cannot be empty' }]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => gqlErr('cannot be empty', 'UNPROCESSABLE_ENTITY', problems)),
    )
    const error = await themesApi.install({ name: '' }).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ThemeProblemsError)
    expect((error as ThemeProblemsError).status).toBe(422)
    expect((error as ThemeProblemsError).problems).toEqual(problems)
  })

  // FR-GRAPHQL-065
  it('throws UnexpectedResponseError on non-JSON or malformed HTTP 200 responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<html>captive portal</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
    )
    await expect(themesApi.installations()).rejects.toBeInstanceOf(UnexpectedResponseError)

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => gqlOk({ adminThemes: '{not-json' })),
    )
    await expect(themesApi.installations()).rejects.toBeInstanceOf(UnexpectedResponseError)
  })

  // FR-PLUGIN-105, FR-GRAPHQL-065
  it('maps network errors to NetworkError with cause and sanitizes HTML 502 pages', async () => {
    const cause = new TypeError('Failed to fetch')
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(cause)))
    const netError = await themesApi.installations().catch((caught: unknown) => caught)
    expect(netError).toBeInstanceOf(NetworkError)
    expect((netError as NetworkError).cause).toBe(cause)

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('<!doctype html><html><body>502</body></html>', {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
    )
    const proxyError = await themesApi.installations().catch((caught: unknown) => caught)
    expect(proxyError).toBeInstanceOf(ApiError)
    expect((proxyError as ApiError).status).toBe(502)
    expect((proxyError as ApiError).message).toBe('Could not reach the server (HTTP 502).')
  })
})
