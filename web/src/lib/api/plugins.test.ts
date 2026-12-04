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
      { field: 'alias', message: 'is taken' },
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
    vi.stubGlobal('fetch', vi.fn(async () => answer(400, { error: 'the signature does not verify' })))
    const error = await pluginsApi.addIndex('https://x.test/index.json', 'key').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ApiError)
    expect(error).not.toBeInstanceOf(PluginProblemsError)
    expect((error as ApiError).message).toBe('the signature does not verify')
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

  it('sends a patch as JSON, a cleared secret as null', async () => {
    const fetch = vi.fn(async (_path: string, _init?: RequestInit) => answer(200, { id: 'i' }))
    vi.stubGlobal('fetch', fetch)
    await pluginsApi.update('i', { secrets: { api_key: null }, enabled: false })
    const [path, init] = fetch.mock.calls[0]
    expect(path).toBe('/api/admin/plugins/i')
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(String(init?.body))).toEqual({ secrets: { api_key: null }, enabled: false })
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json')
  })

  it('reads the index list as an array or under indexes', async () => {
    const index = { id: 'x', url: 'https://x.test/index.json' }
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, [index])))
    expect(await pluginsApi.indexes()).toEqual([index])
    vi.stubGlobal('fetch', vi.fn(async () => answer(200, { indexes: [index] })))
    expect(await pluginsApi.indexes()).toEqual([index])
  })
})
