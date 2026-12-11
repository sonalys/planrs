import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, NetworkError } from './client'
import { PluginProblemsError, PluginsOffError, pluginsApi } from './plugins'

/*
 * Requirements (src/controller/plugins.spec.md, implementation notes): the
 * client calls each endpoint with its shape, and maps the server's answers
 * to typed errors: 422 `{ problems }` names each field (FR-PLUGIN-015), a
 * bare 404 means plugins are off (FR-PLUGIN-001), no answer is a network
 * error.
 */

function answer(status: number, body: unknown): Response {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return new Response(text, { status, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('plugins API client', () => {
  // FR-PLUGIN-015
  it('maps a 422 with problems to PluginProblemsError, field by field', async () => {
    const problems = [
      { field: 'settings.units', message: 'not one of its choices' },
      { field: 'name', message: 'cannot be empty' },
    ]
    vi.stubGlobal('fetch', vi.fn(async () => answer(422, { problems })))
    const error = await pluginsApi
      .update('inst-1', { settings: { units: 'kelvin' } })
      .catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(PluginProblemsError)
    expect(error).toBeInstanceOf(ApiError)
    expect((error as PluginProblemsError).problems).toEqual(problems)
    expect((error as PluginProblemsError).status).toBe(422)
  })

  // FR-PLUGIN-001
  it('maps a bare 404 to PluginsOffError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 404 })))
    await expect(pluginsApi.installations()).rejects.toBeInstanceOf(PluginsOffError)
  })

  it('keeps the server message of other failures', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => answer(400, { error: 'the index cannot be read' })))
    const error = await pluginsApi.addIndex('https://x.test/index.json').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).not.toBeInstanceOf(PluginProblemsError)
    expect((error as ApiError).message).toBe('the index cannot be read')
    expect((error as ApiError).status).toBe(400)
  })

  it('maps no answer to NetworkError', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))))
    await expect(pluginsApi.catalog()).rejects.toBeInstanceOf(NetworkError)
  })

  // FR-PLUGIN-064
  it('asks for log lines with after, before, level, and limit', async () => {
    const fetch = vi.fn(async (_path: string, _init?: RequestInit) => answer(200, { lines: [] }))
    vi.stubGlobal('fetch', fetch)
    await pluginsApi.logs('a/b', { after: 41, level: 'warn', limit: 200 })
    await pluginsApi.logs('a/b', { before: 7 })
    expect(fetch.mock.calls[0][0]).toBe('/api/admin/plugins/a%2Fb/logs?after=41&level=warn&limit=200')
    expect(fetch.mock.calls[1][0]).toBe('/api/admin/plugins/a%2Fb/logs?before=7')
  })

  // FR-PLUGIN-102
  it('sends a patch as JSON, including display name renames and cleared secrets as null', async () => {
    const fetch = vi.fn(async (_path: string, _init?: RequestInit) => answer(200, { id: 'i' }))
    vi.stubGlobal('fetch', fetch)
    await pluginsApi.update('i', { name: 'Office Weather', secrets: { api_key: null }, enabled: false })
    const [path, init] = fetch.mock.calls[0]
    expect(path).toBe('/api/admin/plugins/i')
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(String(init?.body))).toEqual({
      name: 'Office Weather',
      secrets: { api_key: null },
      enabled: false,
    })
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json')
  })

  it('reads the index list as an array or under indexes', async () => {
    const index = { id: 'x', url: 'https://x.test/index.json' }
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, [index])))
    expect(await pluginsApi.indexes()).toEqual([index])
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, { indexes: [index] })))
    expect(await pluginsApi.indexes()).toEqual([index])
  })

  // FR-PLUGIN-002, FR-PLUGIN-082, FR-PLUGIN-083, FR-PLUGIN-084
  it('posts URL-only indexes, reads store updates, and calls inspect-update and upgrade', async () => {
    const fetch = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path.endsWith('/indexes')) return answer(201, { id: 'idx-1', url: 'https://s.test/index.json' })
      if (path.endsWith('/store')) {
        return answer(200, {
          indexes: [{ id: 'idx-1', url: 'https://s.test/index.json', name: 'Store', error: null, plugins: [] }],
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
        })
      }
      if (path.endsWith('/inspect-update')) {
        return answer(200, {
          sha256: 'abc',
          public_key: 'pub',
          public_key_fingerprint: '1122:3344:5566:7788',
          signature_verified: true,
          manifest: null,
          functions: [],
          capabilities: ['automations'],
          compatibility: { from_version: '0.1.0', to_version: '0.2.0', has_breaking: true, changes: [] },
          problems: [],
        })
      }
      return answer(200, { id: 'inst-1', version: '0.2.0' })
    })
    vi.stubGlobal('fetch', fetch)

    await pluginsApi.addIndex('https://s.test/index.json')
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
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
    expect(fetch.mock.calls[3][0]).toBe('/api/admin/plugins/inst-1/upgrade')
    expect(JSON.parse(String(fetch.mock.calls[3][1]?.body))).toEqual({
      index_id: 'idx-1',
      version: '0.2.0',
      acknowledge_breaking: true,
    })
  })

  // FR-PLUGIN-090, FR-PLUGIN-097
  it('reads declared triggers on inspect and posts background restart', async () => {
    const trigger = {
      name: 'health_changed',
      wit_name: 'health-changed',
      about: 'Fires on healthiness change',
      payload: { type: 'record', fields: { healthy: { type: 'boolean' } } },
    }
    const fetch = vi.fn(async (path: string, _init?: RequestInit) => {
      if (path.endsWith('/inspect')) {
        return answer(200, {
          sha256: 'abc',
          public_key: 'pub',
          public_key_fingerprint: '1122:3344',
          signature_verified: true,
          manifest: null,
          functions: [],
          triggers: [trigger],
          capabilities: ['automations', 'background', 'triggers'],
          problems: [],
        })
      }
      return answer(200, { id: 'inst-1', background: { status: 'stopped' } })
    })
    vi.stubGlobal('fetch', fetch)

    const inspected = await pluginsApi.inspect('idx-1', 'planrs-examples.healthcheck', '0.1.0')
    expect(inspected.triggers).toEqual([trigger])

    await pluginsApi.restartBackground('inst-1')
    expect(fetch.mock.calls[1][0]).toBe('/api/admin/plugins/inst-1/background/restart')
    expect(fetch.mock.calls[1][1]?.method).toBe('POST')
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
