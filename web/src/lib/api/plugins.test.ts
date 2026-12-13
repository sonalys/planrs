import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, NetworkError } from './client'
import { PluginProblemsError, PluginsOffError, pluginsApi } from './plugins'

/*
 * Requirements (src/controller/plugins.spec.md, FR-GRAPHQL-064, DR-0111): the
 * client calls each GraphQL operation on `/api/graphql` with its shape, and
 * maps the server's answers to typed errors: `extensions.problems` names each
 * field (FR-PLUGIN-015), `PLUGINS_OFF` means plugins are off (FR-PLUGIN-001),
 * no answer is a network error.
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

describe('plugins API client', () => {
  // FR-PLUGIN-015, FR-GRAPHQL-064
  it('maps GraphQL field problems to PluginProblemsError, field by field', async () => {
    const problems = [
      { field: 'settings.units', message: 'not one of its choices' },
      { field: 'name', message: 'cannot be empty' },
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        gqlErr('not one of its choices; cannot be empty', 'UNPROCESSABLE_ENTITY', problems),
      ),
    )
    const error = await pluginsApi
      .update('inst-1', { settings: { units: 'kelvin' } })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PluginProblemsError)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as PluginProblemsError).problems).toEqual(problems)
    expect((error as PluginProblemsError).status).toBe(422)
  })

  // FR-PLUGIN-001, FR-GRAPHQL-064
  it('maps PLUGINS_OFF to PluginsOffError', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => gqlErr('Plugins are turned off on this server.', 'PLUGINS_OFF')),
    )
    await expect(pluginsApi.installations()).rejects.toBeInstanceOf(PluginsOffError)
  })

  it('keeps the server message and mapped HTTP status of other GraphQL failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => gqlErr('the index cannot be read', 'BAD_REQUEST')),
    )
    const error = await pluginsApi.addIndex('https://x.test/index.json').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).not.toBeInstanceOf(PluginProblemsError)
    expect((error as ApiError).message).toBe('the index cannot be read')
    expect((error as ApiError).status).toBe(400)
  })

  it('maps no answer to NetworkError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    await expect(pluginsApi.installations()).rejects.toBeInstanceOf(NetworkError)
  })

  // FR-PLUGIN-064, FR-GRAPHQL-064
  it('asks for log lines with after, before, level, and limit over GraphQL', async () => {
    const fetch = vi.fn(async () => gqlOk({ adminPluginLogs: JSON.stringify({ lines: [] }) }))
    vi.stubGlobal('fetch', fetch)
    await pluginsApi.logs('a/b', { after: 41, level: 'warn', limit: 200 })
    await pluginsApi.logs('a/b', { before: 7 })
    const first = parseCall(fetch.mock.calls[0])
    const second = parseCall(fetch.mock.calls[1])
    expect(first.path).toBe('/api/graphql')
    expect(first.query).toContain('adminPluginLogs')
    expect(first.variables).toEqual({
      id: 'a/b',
      after: '41',
      before: null,
      level: 'warn',
      limit: 200,
    })
    expect(second.variables).toEqual({
      id: 'a/b',
      after: null,
      before: '7',
      level: null,
      limit: null,
    })
  })

  // FR-PLUGIN-102, FR-GRAPHQL-064
  it('sends a patch via updatePlugin, including display name renames and cleared secrets as null', async () => {
    const fetch = vi.fn(async () => gqlOk({ updatePlugin: JSON.stringify({ id: 'i' }) }))
    vi.stubGlobal('fetch', fetch)
    await pluginsApi.update('i', {
      name: 'Office Weather',
      secrets: { api_key: null },
      enabled: false,
    })
    const call = parseCall(fetch.mock.calls[0])
    expect(call.path).toBe('/api/graphql')
    expect(call.query).toContain('updatePlugin')
    expect(call.variables.id).toBe('i')
    expect(JSON.parse(String(call.variables.patchJson))).toEqual({
      name: 'Office Weather',
      secrets: { api_key: null },
      enabled: false,
    })
  })

  it('reads the index list as an array or under indexes', async () => {
    const index = { id: 'x', url: 'https://x.test/index.json' }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => gqlOk({ adminPluginIndexes: JSON.stringify([index]) })),
    )
    expect(await pluginsApi.indexes()).toEqual([index])
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => gqlOk({ adminPluginIndexes: JSON.stringify({ indexes: [index] }) })),
    )
    expect(await pluginsApi.indexes()).toEqual([index])
  })

  // FR-PLUGIN-002, FR-PLUGIN-082, FR-PLUGIN-083, FR-PLUGIN-084, FR-GRAPHQL-064
  it('posts URL-only indexes, reads store updates, and calls inspectUpdate and upgrade', async () => {
    const fetch = vi.fn(async (_path: string, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      if (query.includes('addPluginIndex')) {
        return gqlOk({
          addPluginIndex: JSON.stringify({ id: 'idx-1', url: 'https://s.test/index.json' }),
        })
      }
      if (query.includes('adminPluginStore')) {
        return gqlOk({
          adminPluginStore: JSON.stringify({
            indexes: [
              { id: 'idx-1', url: 'https://s.test/index.json', name: 'Store', error: null, plugins: [] },
            ],
            updates: [
              {
                installation_id: 'inst-1',
                name: 'Weather',
                plugin_id: 'acme.weather',
                current_version: '0.1.0',
                latest_version: '0.2.0',
                index_id: 'idx-1',
                index_name: 'Store',
                major_bump: false,
                host_changed: false,
                host_unsupported: false,
                key_mismatch: false,
              },
            ],
          }),
        })
      }
      if (query.includes('inspectPluginUpdate')) {
        return gqlOk({
          inspectPluginUpdate: JSON.stringify({
            sha256: 'abc',
            public_key: 'pub',
            public_key_fingerprint: '1122:3344:5566:7788',
            signature_verified: true,
            manifest: null,
            functions: [],
            capabilities: ['automations'],
            compatibility: { from_version: '0.1.0', to_version: '0.2.0', has_breaking: true, changes: [] },
            problems: [],
          }),
        })
      }
      return gqlOk({ upgradePlugin: JSON.stringify({ id: 'inst-1', version: '0.2.0' }) })
    })
    vi.stubGlobal('fetch', fetch)

    await pluginsApi.addIndex('https://s.test/index.json')
    expect(JSON.parse(String(parseCall(fetch.mock.calls[0]).variables.inputJson))).toEqual({
      url: 'https://s.test/index.json',
    })

    const store = await pluginsApi.store()
    expect(store.indexes).toHaveLength(1)
    expect(store.updates).toHaveLength(1)

    const preview = await pluginsApi.inspectUpdate('inst-1', 'idx-1', '0.2.0')
    expect(preview.signature_verified).toBe(true)
    expect(preview.compatibility?.has_breaking).toBe(true)

    await pluginsApi.upgrade('inst-1', {
      index_id: 'idx-1',
      version: '0.2.0',
      acknowledge_breaking: true,
    })
    const upgradeCall = parseCall(fetch.mock.calls[3])
    expect(upgradeCall.query).toContain('upgradePlugin')
    expect(upgradeCall.variables.id).toBe('inst-1')
    expect(JSON.parse(String(upgradeCall.variables.inputJson))).toEqual({
      index_id: 'idx-1',
      version: '0.2.0',
      acknowledge_breaking: true,
    })
  })

  // FR-PLUGIN-090, FR-PLUGIN-097, FR-GRAPHQL-064
  it('reads declared triggers on inspect and restarts background over GraphQL', async () => {
    const trigger = {
      name: 'health_changed',
      wit_name: 'health-changed',
      about: 'Fires on healthiness change',
      payload: { type: 'record', fields: { healthy: { type: 'boolean' } } },
    }
    const fetch = vi.fn(async (_path: string, init?: RequestInit) => {
      const { query } = JSON.parse(String(init?.body)) as { query: string }
      if (query.includes('inspectPlugin')) {
        return gqlOk({
          inspectPlugin: JSON.stringify({
            sha256: 'abc',
            public_key: 'pub',
            public_key_fingerprint: '1122:3344',
            signature_verified: true,
            manifest: null,
            functions: [],
            triggers: [trigger],
            capabilities: ['automations', 'background', 'triggers'],
            problems: [],
          }),
        })
      }
      return gqlOk({
        restartPluginBackground: JSON.stringify({
          id: 'inst-1',
          background: { status: 'stopped' },
        }),
      })
    })
    vi.stubGlobal('fetch', fetch)

    const inspected = await pluginsApi.inspect('idx-1', 'planrs-examples.healthcheck', '0.1.0')
    expect(inspected.triggers).toEqual([trigger])

    await pluginsApi.restartBackground('inst-1')
    const restartCall = parseCall(fetch.mock.calls[1])
    expect(restartCall.path).toBe('/api/graphql')
    expect(restartCall.query).toContain('restartPluginBackground')
    expect(restartCall.variables).toEqual({ id: 'inst-1' })
  })

  // FR-PLUGIN-105
  it('replaces reverse-proxy HTML 502 error pages with a plain message instead of raw markup', async () => {
    const proxyHtml =
      '<!doctype html> <html lang="en" class="dark"> <head><title>NetBird Service</title></head><body><script>window.__DATA__ = {"error":{"code":502}}</script></body></html>'
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(proxyHtml, {
            status: 502,
            statusText: 'Bad Gateway',
            headers: { 'Content-Type': 'text/html' },
          }),
      ),
    )
    const error = await pluginsApi.installations().catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as ApiError).status).toBe(502)
    expect((error as ApiError).message).toBe('Could not reach the server (HTTP 502).')
    expect((error as ApiError).message).not.toContain('<!doctype')
  })
})
