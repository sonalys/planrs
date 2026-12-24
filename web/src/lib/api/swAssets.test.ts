import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import {
  buildOfflineAssetManifest,
  isPrecompressibleAsset,
  PRECOMPRESS_MIN_BYTES,
  stampServiceWorkerVersion,
  SW_VERSION_PLACEHOLDER,
} from './swAssets'

const SW_SOURCE = readFileSync(resolve(process.cwd(), 'public/sw.js'), 'utf8')

interface FakeCache {
  entries: Map<string, Response>
  add: ReturnType<typeof vi.fn>
  put: ReturnType<typeof vi.fn>
  match: ReturnType<typeof vi.fn>
  keys: ReturnType<typeof vi.fn>
  delete: ReturnType<typeof vi.fn>
}

function createFakeCache(initial: Record<string, Response> = {}): FakeCache {
  const entries = new Map<string, Response>()
  for (const [path, response] of Object.entries(initial)) {
    entries.set(`https://planrs.test${path}`, response)
  }
  const normalize = (req: RequestInfo | URL): string => {
    const raw =
      typeof req === 'string' ? req : req instanceof URL ? req.href : req.url
    return new URL(raw, 'https://planrs.test').href
  }
  const cache: FakeCache = {
    entries,
    add: vi.fn(async (url: string) => {
      entries.set(normalize(url), new Response(`body:${url}`, { status: 200 }))
    }),
    put: vi.fn(async (req: RequestInfo | URL, res: Response) => {
      entries.set(normalize(req), res)
    }),
    match: vi.fn(async (req: RequestInfo | URL) => {
      return entries.get(normalize(req))
    }),
    keys: vi.fn(async () =>
      [...entries.keys()].map((url) => ({ url }) as Request),
    ),
    delete: vi.fn(async (req: RequestInfo | URL) =>
      entries.delete(normalize(req)),
    ),
  }
  return cache
}

function bootServiceWorker(options: {
  version: string
  activeWorker: boolean
  initialCaches?: Record<string, FakeCache>
  manifest: { version: string; assets: string[]; optionalAssets?: string[] }
  clientsList?: Array<{
    url: string
    focused?: boolean
    visibilityState?: string
    focus?: ReturnType<typeof vi.fn>
    postMessage?: ReturnType<typeof vi.fn>
  }>
  navigatorOnline?: boolean
  fetchOverride?: (
    url: string,
    init?: RequestInit,
  ) => Promise<Response | undefined> | Response | undefined
}) {
  const listeners = new Map<string, Array<(event: unknown) => void>>()
  const cacheMap = new Map<string, FakeCache>(
    Object.entries(options.initialCaches ?? {}),
  )
  const caches = {
    open: vi.fn(async (name: string) => {
      let cache = cacheMap.get(name)
      if (!cache) {
        cache = createFakeCache()
        cacheMap.set(name, cache)
      }
      return cache
    }),
    keys: vi.fn(async () => [...cacheMap.keys()]),
    delete: vi.fn(async (name: string) => cacheMap.delete(name)),
  }
  const fetchFn = vi.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : input.url
      const override = await options.fetchOverride?.(url, init)
      if (override) return override
      if (
        url === '/sw-assets.json' ||
        url === 'https://planrs.test/sw-assets.json'
      ) {
        return new Response(JSON.stringify(options.manifest), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(`fetched:${url}`, {
        status: 200,
        headers: {
          'Content-Type':
            url === '/' || url.endsWith('.html')
              ? 'text/html; charset=utf-8'
              : 'application/javascript',
        },
      })
    },
  )
  const skipWaiting = vi.fn(async () => {})
  const claim = vi.fn(async () => {})
  const showNotification = vi.fn(async () => {})
  const syncRegister = vi.fn(async () => {})
  const openWindow = vi.fn(async () => null)
  const matchAll = vi.fn(async () => options.clientsList ?? [])
  const selfObj = {
    location: { origin: 'https://planrs.test' },
    navigator: { onLine: options.navigatorOnline ?? true },
    registration: {
      active: options.activeWorker ? {} : null,
      showNotification,
      sync: { register: syncRegister },
    },
    clients: { claim, matchAll, openWindow },
    skipWaiting,
    addEventListener(type: string, handler: (event: unknown) => void) {
      const list = listeners.get(type) ?? []
      list.push(handler)
      listeners.set(type, list)
    },
  }

  const stamped = stampServiceWorkerVersion(SW_SOURCE, options.version)
  const run = new Function('self', 'caches', 'fetch', stamped)
  run(selfObj, caches, fetchFn)

  async function dispatch(
    type: string,
    extra: Record<string, unknown> = {},
  ): Promise<Response | undefined> {
    const waits: Promise<unknown>[] = []
    let responded: Promise<Response> | undefined
    const event = {
      ...extra,
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise)
      },
      respondWith(promise: Promise<Response>) {
        responded = promise
      },
    }
    for (const handler of listeners.get(type) ?? []) {
      handler(event)
    }
    await Promise.all(waits)
    return responded ? await responded : undefined
  }

  return {
    cacheMap,
    caches,
    fetchFn,
    skipWaiting,
    claim,
    showNotification,
    syncRegister,
    openWindow,
    matchAll,
    dispatch,
  }
}

describe('swAssets build helpers', () => {
  it('excludes .br/.gz sidecars, sw.js, and sw-assets.json while precaching emoji data-*.json for offline use', () => {
    const manifest = buildOfflineAssetManifest(
      [
        'index.html',
        'sw.js',
        '/sw.js',
        'sw-assets.json',
        'assets/App-123.js',
        'assets/App-123.js.br',
        'assets/App-123.js.gz',
        'assets/maplibre-gl-worker-abc.mjs',
        'assets/maplibre-gl-worker-abc.mjs.br',
        'assets/planrs_bg-abc.wasm',
        'assets/planrs_bg-abc.wasm.br',
        'assets/index-css.css',
        'assets/data-BF1r6TM-.json',
        'assets/data-BF1r6TM-.json.br',
        'assets/icon.svg',
      ],
      'v-42',
    )

    expect(manifest).toEqual({
      version: 'v-42',
      assets: [
        '/assets/App-123.js',
        '/assets/data-BF1r6TM-.json',
        '/assets/icon.svg',
        '/assets/index-css.css',
        '/assets/maplibre-gl-worker-abc.mjs',
        '/assets/planrs_bg-abc.wasm',
      ],
      optionalAssets: [],
    })
  })

  it('selects only compressible files at or above the minimum size for pre-compression', () => {
    expect(
      isPrecompressibleAsset('assets/App-1.js', PRECOMPRESS_MIN_BYTES),
    ).toBe(true)
    expect(
      isPrecompressibleAsset('assets/maplibre-gl-worker-1.mjs', 50_000),
    ).toBe(true)
    expect(isPrecompressibleAsset('assets/planrs_bg-1.wasm', 50_000)).toBe(true)
    expect(isPrecompressibleAsset('index.html', 1200)).toBe(true)
    expect(isPrecompressibleAsset('manifest.webmanifest', 1200)).toBe(true)
    expect(
      isPrecompressibleAsset('assets/tiny.js', PRECOMPRESS_MIN_BYTES - 1),
    ).toBe(false)
    expect(isPrecompressibleAsset('assets/App-1.js.br', 5_000)).toBe(false)
    expect(isPrecompressibleAsset('assets/App-1.js.gz', 5_000)).toBe(false)
    expect(isPrecompressibleAsset('assets/photo.png', 50_000)).toBe(false)
  })

  it('stamps the build version into sw.js', () => {
    expect(SW_SOURCE).toContain(SW_VERSION_PLACEHOLDER)
    const stamped = stampServiceWorkerVersion(SW_SOURCE, 'build-99')
    expect(stamped).toContain("const BUILD_VERSION = 'build-99'")
    expect(stamped).not.toContain(SW_VERSION_PLACEHOLDER)
  })
})

describe('public/sw.js lifecycle and cache pruning', () => {
  it('activates immediately on first install and precaches core assets', async () => {
    const sw = bootServiceWorker({
      version: 'v1',
      activeWorker: false,
      manifest: {
        version: 'v1',
        assets: ['/assets/App-v1.js', '/assets/planrs_bg-v1.wasm'],
        optionalAssets: ['/assets/data-v1.json'],
      },
    })

    await sw.dispatch('install')

    expect(sw.skipWaiting).toHaveBeenCalledOnce()
    const cache = sw.cacheMap.get('planrs-shell-v2')
    expect(
      cache?.entries.has('https://planrs.test/manifest.webmanifest'),
    ).toBe(true)
    expect(cache?.entries.has('https://planrs.test/icon-192.png')).toBe(true)
    expect(cache?.entries.has('https://planrs.test/icon-512.png')).toBe(true)
    expect(
      cache?.entries.has('https://planrs.test/icon-maskable-512.png'),
    ).toBe(true)
    expect(cache?.entries.has('https://planrs.test/apple-touch-icon.png')).toBe(
      true,
    )
    expect(cache?.entries.has('https://planrs.test/assets/App-v1.js')).toBe(
      true,
    )
    expect(
      cache?.entries.has('https://planrs.test/assets/planrs_bg-v1.wasm'),
    ).toBe(true)
    expect(cache?.entries.has('https://planrs.test/assets/data-v1.json')).toBe(
      false,
    )
  })
  it('serves cached /assets/* HEAD and GET requests offline for emoji dataset updates', async () => {
    const cachedJson = new Response('[{"unicode":"🚀"}]', {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        ETag: '"emoji-v1"',
      },
    })
    const shellCache = createFakeCache({
      '/assets/data-v1.json': cachedJson,
    })
    const sw = bootServiceWorker({
      version: 'v1',
      activeWorker: true,
      initialCaches: { 'planrs-shell-v2': shellCache },
      manifest: {
        version: 'v1',
        assets: ['/assets/App-v1.js', '/assets/data-v1.json'],
      },
      fetchOverride() {
        return Promise.reject(new TypeError('offline'))
      },
    })

    const headResponse = await sw.dispatch('fetch', {
      request: new Request('https://planrs.test/assets/data-v1.json', {
        method: 'HEAD',
      }),
    })
    expect(headResponse?.status).toBe(200)
    expect(headResponse?.headers.get('etag')).toBe('"emoji-v1"')
    expect(headResponse?.headers.get('content-type')).toBe('application/json')
    expect(await headResponse?.text()).toBe('')

    const getResponse = await sw.dispatch('fetch', {
      request: new Request('https://planrs.test/assets/data-v1.json', {
        method: 'GET',
      }),
    })
    expect(getResponse?.status).toBe(200)
    expect(await getResponse?.text()).toBe('[{"unicode":"🚀"}]')
    expect(sw.fetchFn).not.toHaveBeenCalled()
  })
  it('stays waiting during replacement install, responds to SKIP_WAITING, and prunes stale /assets/* on activate', async () => {
    const existingShellCache = createFakeCache({
      '/': new Response('old-shell'),
      '/index.html': new Response('old-html'),
      '/assets/App-v1.js': new Response('old-app'),
      '/assets/planrs_bg-v1.wasm': new Response('old-wasm'),
      '/assets/data-v1.json': new Response('old-emoji'),
      '/assets/data-v2.json': new Response('current-emoji'),
    })
    const legacyCache = createFakeCache({ '/': new Response('legacy') })

    const sw = bootServiceWorker({
      version: 'v2',
      activeWorker: true,
      initialCaches: {
        'planrs-shell-v1': legacyCache,
        'planrs-shell-v2': existingShellCache,
      },
      manifest: {
        version: 'v2',
        assets: ['/assets/App-v2.js', '/assets/planrs_bg-v2.wasm'],
        optionalAssets: ['/assets/data-v2.json'],
      },
    })
    await sw.dispatch('install')
    expect(sw.skipWaiting).not.toHaveBeenCalled()
    expect(
      await existingShellCache.entries.get('https://planrs.test/')?.text(),
    ).toBe('old-shell')
    expect(
      await existingShellCache.entries
        .get('https://planrs.test/index.html')
        ?.text(),
    ).toBe('old-html')
    expect(sw.cacheMap.has('planrs-shell-staging-v2')).toBe(true)
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/App-v1.js'),
    ).toBe(true)
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/App-v2.js'),
    ).toBe(true)
    await sw.dispatch('message', { data: { type: 'SKIP_WAITING' } })
    expect(sw.skipWaiting).toHaveBeenCalledOnce()
    await sw.dispatch('activate')
    expect(sw.caches.delete).toHaveBeenCalledWith('planrs-shell-v1')
    expect(sw.caches.delete).toHaveBeenCalledWith('planrs-shell-staging-v2')
    expect(sw.claim).toHaveBeenCalledOnce()
    expect(
      await existingShellCache.entries.get('https://planrs.test/')?.text(),
    ).toBe('fetched:/')
    expect(
      await existingShellCache.entries
        .get('https://planrs.test/index.html')
        ?.text(),
    ).toBe('fetched:/index.html')
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/App-v1.js'),
    ).toBe(false)
    expect(
      existingShellCache.entries.has(
        'https://planrs.test/assets/planrs_bg-v1.wasm',
      ),
    ).toBe(false)
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/data-v1.json'),
    ).toBe(false)
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/App-v2.js'),
    ).toBe(true)
    expect(
      existingShellCache.entries.has(
        'https://planrs.test/assets/planrs_bg-v2.wasm',
      ),
    ).toBe(true)
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/data-v2.json'),
    ).toBe(true)
    expect(existingShellCache.entries.has('https://planrs.test/')).toBe(true)
    expect(
      existingShellCache.entries.has('https://planrs.test/index.html'),
    ).toBe(true)
  })
  it('retries transient precache failures, rejects incomplete installs, and cleans up staging on failure', async () => {
    let settingsAttempts = 0
    const retrySw = bootServiceWorker({
      version: 'v1',
      activeWorker: false,
      manifest: {
        version: 'v1',
        assets: ['/assets/SettingsPage-v1.js', '/assets/UserProfile-v1.js'],
      },
      fetchOverride(url) {
        if (url === '/assets/SettingsPage-v1.js') {
          settingsAttempts += 1
          if (settingsAttempts === 1) {
            return Promise.reject(new TypeError('transient network error'))
          }
        }
        return undefined
      },
    })

    await retrySw.dispatch('install')
    expect(settingsAttempts).toBe(2)
    expect(
      retrySw.cacheMap
        .get('planrs-shell-v2')
        ?.entries.has('https://planrs.test/assets/SettingsPage-v1.js'),
    ).toBe(true)
    const existingShellCache = createFakeCache({
      '/': new Response('v1-shell', {
        headers: { 'Content-Type': 'text/html' },
      }),
      '/index.html': new Response('v1-html', {
        headers: { 'Content-Type': 'text/html' },
      }),
    })
    const failingSw = bootServiceWorker({
      version: 'v2',
      activeWorker: true,
      initialCaches: { 'planrs-shell-v2': existingShellCache },
      manifest: {
        version: 'v2',
        assets: ['/assets/SettingsPage-v2.js'],
      },
      fetchOverride(url) {
        if (url === '/assets/SettingsPage-v2.js') {
          return new Response('<!doctype html><html>fallback</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
        return undefined
      },
    })

    await expect(failingSw.dispatch('install')).rejects.toThrow(
      'Failed to precache build assets',
    )
    expect(failingSw.cacheMap.has('planrs-shell-staging-v2')).toBe(false)
    expect(
      existingShellCache.entries.has(
        'https://planrs.test/assets/SettingsPage-v2.js',
      ),
    ).toBe(false)
    expect(
      await existingShellCache.entries.get('https://planrs.test/')?.text(),
    ).toBe('v1-shell')
  })
  it('matches /assets/* with ignoreVary, refuses caching HTML fallbacks in cacheFirst, and repairs missing assets on ENSURE_CACHED', async () => {
    const poisoned = new Response('<!doctype html>fallback', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    })
    const cache = createFakeCache({
      '/': new Response('shell', { headers: { 'Content-Type': 'text/html' } }),
      '/index.html': new Response('html', {
        headers: { 'Content-Type': 'text/html' },
      }),
      '/favicon.svg': new Response('<svg/>', {
        headers: { 'Content-Type': 'image/svg+xml' },
      }),
      '/sw-assets.json': new Response(
        JSON.stringify({
          version: 'v1',
          assets: ['/assets/SettingsPage-v1.js', '/assets/UserProfile-v1.js'],
        }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
      '/assets/SettingsPage-v1.js': poisoned,
    })

    const sw = bootServiceWorker({
      version: 'v1',
      activeWorker: true,
      initialCaches: { 'planrs-shell-v2': cache },
      manifest: {
        version: 'v1',
        assets: ['/assets/SettingsPage-v1.js', '/assets/UserProfile-v1.js'],
      },
      fetchOverride(url) {
        if (url.endsWith('/assets/MissingChunk-v1.js')) {
          return new Response('<!doctype html>spa fallback', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          })
        }
        return undefined
      },
    })
    const req = new Request('https://planrs.test/assets/SettingsPage-v1.js')
    const repaired = await sw.dispatch('fetch', { request: req })
    expect(cache.match).toHaveBeenCalledWith(req, { ignoreVary: true })
    expect(await repaired?.text()).toBe(
      'fetched:https://planrs.test/assets/SettingsPage-v1.js',
    )
    const missingReq = new Request(
      'https://planrs.test/assets/MissingChunk-v1.js',
    )
    await sw.dispatch('fetch', { request: missingReq })
    expect(
      cache.entries.has('https://planrs.test/assets/MissingChunk-v1.js'),
    ).toBe(false)
    expect(
      cache.entries.has('https://planrs.test/assets/UserProfile-v1.js'),
    ).toBe(false)
    await sw.dispatch('message', { data: { type: 'ENSURE_CACHED' } })
    expect(
      cache.entries.has('https://planrs.test/assets/UserProfile-v1.js'),
    ).toBe(true)
  })
  it('rejects stamped installs on manifest failure or version mismatch, bypasses /sw-assets.json in fetch, isolates versioned staging caches, and caps precache concurrency', async () => {
    const htmlManifestSw = bootServiceWorker({
      version: 'v2',
      activeWorker: true,
      manifest: { version: 'v2', assets: ['/assets/App-v2.js'] },
      fetchOverride(url) {
        if (url === '/sw-assets.json') {
          return new Response('<!doctype html>fallback', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          })
        }
        return undefined
      },
    })
    await expect(htmlManifestSw.dispatch('install')).rejects.toThrow(
      'Failed to precache asset manifest',
    )
    expect(htmlManifestSw.cacheMap.has('planrs-shell-staging-v2')).toBe(false)
    const mismatchSw = bootServiceWorker({
      version: 'v2',
      activeWorker: true,
      manifest: { version: 'v3', assets: ['/assets/App-v3.js'] },
    })
    await expect(mismatchSw.dispatch('install')).rejects.toThrow(
      'Failed to precache asset manifest',
    )
    const v1Cache = createFakeCache({
      '/': new Response('v1-shell', {
        headers: { 'Content-Type': 'text/html' },
      }),
      '/index.html': new Response('v1-html', {
        headers: { 'Content-Type': 'text/html' },
      }),
      '/sw-assets.json': new Response(
        JSON.stringify({ version: 'v1', assets: ['/assets/App-v1.js'] }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    })
    const v2Staged = createFakeCache({
      '/': new Response('v2-shell', {
        headers: { 'Content-Type': 'text/html' },
      }),
      '/sw-assets.json': new Response(
        JSON.stringify({ version: 'v2', assets: ['/assets/App-v2.js'] }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    })
    const failingV3 = bootServiceWorker({
      version: 'v3',
      activeWorker: true,
      initialCaches: {
        'planrs-shell-v2': v1Cache,
        'planrs-shell-staging-v2': v2Staged,
      },
      manifest: { version: 'v3', assets: ['/assets/Broken-v3.js'] },
      fetchOverride(url) {
        if (url === '/assets/Broken-v3.js') {
          return Promise.reject(new TypeError('offline'))
        }
        return undefined
      },
    })
    await expect(failingV3.dispatch('install')).rejects.toThrow(
      'Failed to precache build assets',
    )
    expect(failingV3.cacheMap.has('planrs-shell-staging-v2')).toBe(true)
    expect(failingV3.cacheMap.has('planrs-shell-staging-v3')).toBe(false)
    const manifestFetch = await failingV3.dispatch('fetch', {
      request: new Request('https://planrs.test/sw-assets.json'),
    })
    expect(manifestFetch).toBeUndefined()
    expect(
      await v1Cache.entries.get('https://planrs.test/sw-assets.json')?.json(),
    ).toEqual({ version: 'v1', assets: ['/assets/App-v1.js'] })
    let activeFetches = 0
    let maxConcurrent = 0
    const assets = Array.from({ length: 14 }, (_, i) => `/assets/chunk-${i}.js`)
    const boundedSw = bootServiceWorker({
      version: 'v4',
      activeWorker: false,
      manifest: { version: 'v4', assets },
      async fetchOverride(url) {
        if (url.startsWith('/assets/')) {
          activeFetches += 1
          maxConcurrent = Math.max(maxConcurrent, activeFetches)
          await Promise.resolve()
          await Promise.resolve()
          activeFetches -= 1
          return new Response(`body:${url}`, {
            status: 200,
            headers: { 'Content-Type': 'application/javascript' },
          })
        }
        return undefined
      },
    })
    await boundedSw.dispatch('install')
    expect(maxConcurrent).toBeGreaterThan(1)
    expect(maxConcurrent).toBeLessThanOrEqual(6)
    expect(
      boundedSw.cacheMap
        .get('planrs-shell-v2')
        ?.entries.has('https://planrs.test/assets/chunk-13.js'),
    ).toBe(true)
  })

  it('handles push events, marks notifications read on click, and runs battery-friendly periodicsync due checks', async () => {
    const postMessage = vi.fn()
    const focus = vi.fn(async () => {})
    const bgSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      clientsList: [
        {
          url: 'https://planrs.test/#/notifications',
          focused: false,
          visibilityState: 'hidden',
          focus,
          postMessage,
        },
      ],
    })

    await bgSw.dispatch('push', {
      data: {
        json: () => ({
          id: 'notif-42',
          kind: 'recurring_task_due',
          title: 'Task due: Water plants',
          body: 'Water plants is due.',
          tag: 'recurring:doc-1:Task due: Water plants:count:1@1000',
          url: '/#/p/doc-1/b/task-1',
        }),
      },
    })
    expect(bgSw.showNotification).toHaveBeenCalledWith(
      'Task due: Water plants',
      expect.objectContaining({
        tag: 'recurring:doc-1:Task due: Water plants:count:1@1000',
      }),
    )
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'PUSH_RECEIVED' }),
    )

    const readCalls: Array<{ url: string; body: string }> = []
    const clickSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      clientsList: [
        {
          url: 'https://planrs.test/#/',
          focused: false,
          visibilityState: 'hidden',
          focus,
          postMessage,
        },
      ],
      fetchOverride(url, init) {
        if (url === '/api/push/read') {
          readCalls.push({ url, body: String(init?.body ?? '') })
          return new Response(null, { status: 204 })
        }
        return undefined
      },
    })

    const close = vi.fn()
    await clickSw.dispatch('notificationclick', {
      notification: {
        close,
        tag: 'recurring:doc-1:Task due: Water plants:count:1@1000',
        data: {
          id: 'notif-42',
          tag: 'recurring:doc-1:Task due: Water plants:count:1@1000',
          url: '/#/p/doc-1/b/task-1',
        },
      },
    })
    expect(close).toHaveBeenCalledOnce()
    expect(focus).toHaveBeenCalledOnce()
    expect(postMessage).toHaveBeenCalledWith({
      type: 'OPEN_NOTIFICATION',
      url: '/#/p/doc-1/b/task-1',
      id: 'notif-42',
      tag: 'recurring:doc-1:Task due: Water plants:count:1@1000',
    })
    expect(readCalls).toHaveLength(1)
    expect(JSON.parse(readCalls[0].body)).toEqual({
      id: 'notif-42',
      dedup_key: 'recurring:doc-1:Task due: Water plants:count:1@1000',
    })

    await clickSw.dispatch('notificationclick', {
      notification: {
        close: vi.fn(),
        title: 'Task due: Water plants',
        body: 'Water plants is due.',
        tag: 'recurring:doc-1:Task due: Water plants:count:2@2000',
        data: {
          id: null,
          tag: 'recurring:doc-1:Task due: Water plants:count:2@2000',
          kind: 'recurring_task_due',
          document_id: 'doc-1',
          block_id: 'task-1',
          created_at: '2026-12-16T10:00:00.000Z',
          url: '/#/p/doc-1/b/task-1',
        },
      },
    })
    expect(readCalls).toHaveLength(2)
    expect(JSON.parse(readCalls[1].body)).toEqual({
      id: null,
      dedup_key: 'recurring:doc-1:Task due: Water plants:count:2@2000',
      kind: 'recurring_task_due',
      title: 'Task due: Water plants',
      body: 'Water plants is due.',
      document_id: 'doc-1',
      block_id: 'task-1',
      created_at: '2026-12-16T10:00:00.000Z',
    })

    await clickSw.dispatch('notificationclick', {
      notification: {
        close: vi.fn(),
        title: 'planrs test notification',
        body: 'Push notifications are working on this device.',
        tag: 'test:0190a000-0000-7000-8000-000000000777',
        data: {
          id: null,
          tag: 'test:0190a000-0000-7000-8000-000000000777',
          kind: 'test',
          url: '/#/settings/user',
        },
      },
    })
    expect(readCalls).toHaveLength(2)
    expect(postMessage).toHaveBeenLastCalledWith({
      type: 'OPEN_NOTIFICATION',
      url: '/#/settings/user',
      id: null,
      tag: null,
    })

    const focusedSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      clientsList: [
        {
          url: 'https://planrs.test/#/',
          focused: true,
          visibilityState: 'visible',
          postMessage,
        },
      ],
    })
    await focusedSw.dispatch('push', {
      data: {
        json: () => ({
          id: 'notif-43',
          title: 'Mention',
          body: 'Hi',
          tag: 'mention:1',
          url: '/#/p/doc-1',
        }),
      },
    })
    expect(focusedSw.showNotification).not.toHaveBeenCalled()

    await focusedSw.dispatch('push', {
      data: {
        json: () => ({
          id: null,
          kind: 'test',
          force_show: true,
          title: 'planrs test notification',
          body: 'Push notifications are working on this device.',
          tag: 'test:1',
          url: '/#/settings/user',
        }),
      },
    })
    expect(focusedSw.showNotification).toHaveBeenCalledWith(
      'planrs test notification',
      expect.objectContaining({
        tag: 'test:1',
      }),
    )

    const {
      clearPushMetaDb,
      readRecurringSchedule,
      writeRecurringSchedule,
    } = await import('@/lib/app/core/pushMetaDb')
    await clearPushMetaDb()
    const futureMs = Date.now() + 2 * 60 * 60 * 1000
    await writeRecurringSchedule({
      userId: 'user-1',
      updatedAt: 1000,
      items: [
        {
          docId: 'doc-1',
          taskId: 'task-1',
          title: 'Take vitamins',
          dueAtMs: 1000,
          occurrenceKey: 'count:1@1000',
          dedupKey: 'recurring:doc-1:Task due: Take vitamins:count:1@1000',
          url: '/#/p/doc-1/b/task-1',
        },
        {
          docId: 'doc-1',
          taskId: 'task-future',
          title: 'Evening walk',
          dueAtMs: futureMs,
          occurrenceKey: 'count:1@future',
          dedupKey: 'recurring:doc-1:Task due: Evening walk:count:1@future',
          url: '/#/p/doc-1/b/task-future',
        },
      ],
    })

    let verifyCandidatesCount = 0
    const completedSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      fetchOverride(url, init) {
        if (url === '/api/push/verify-due') {
          const parsed = JSON.parse(String(init?.body ?? '{}')) as {
            candidates?: unknown[]
          }
          verifyCandidatesCount = parsed.candidates?.length ?? 0
          return new Response(
            JSON.stringify({
              checked_at_ms: Date.now(),
              results: [
                {
                  document_id: 'doc-1',
                  task_id: 'task-1',
                  due: false,
                  occurrence_key: 'count:2@9999999999999',
                  next_due_at_ms: 9_999_999_999_999,
                  dedup_key:
                    'recurring:doc-1:Task due: Take vitamins:count:2@9999999999999',
                  title: 'Task due: Take vitamins',
                  body: 'Take vitamins is due.',
                  url: '/#/p/doc-1/b/task-1',
                },
                {
                  document_id: 'doc-1',
                  task_id: 'task-future',
                  due: false,
                  occurrence_key: 'count:2@8888888888888',
                  next_due_at_ms: 8_888_888_888_888,
                  dedup_key:
                    'recurring:doc-1:Task due: Evening walk:count:2@8888888888888',
                  title: 'Task due: Evening walk',
                  body: 'Evening walk is due.',
                  url: '/#/p/doc-1/b/task-future',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return undefined
      },
    })
    await completedSw.dispatch('periodicsync', {
      tag: 'planrs-recurring-check',
    })
    expect(verifyCandidatesCount).toBe(2)
    expect(completedSw.showNotification).not.toHaveBeenCalled()
    const refreshed = await readRecurringSchedule()
    expect(
      refreshed?.items.find((item) => item.taskId === 'task-future')?.dueAtMs,
    ).toBe(8_888_888_888_888)

    await clearPushMetaDb()
    await writeRecurringSchedule({
      userId: 'user-1',
      updatedAt: 1000,
      items: [
        {
          docId: 'doc-2',
          taskId: 'task-2',
          title: 'Backup server',
          dueAtMs: 1000,
          occurrenceKey: 'count:1@1000',
          dedupKey: 'recurring:doc-2:Task due: Backup server:count:1@1000',
          url: '/#/p/doc-2/b/task-2',
        },
      ],
    })
    const offlineSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      navigatorOnline: false,
    })
    await offlineSw.dispatch('periodicsync', {
      tag: 'planrs-recurring-check',
    })
    expect(offlineSw.fetchFn).not.toHaveBeenCalled()
    expect(offlineSw.showNotification).toHaveBeenCalledWith(
      'Task Reminder',
      expect.objectContaining({
        body: 'Backup server task is due',
        tag: 'recurring:doc-2:Task due: Backup server:count:1@1000',
      }),
    )

    await clearPushMetaDb()
    const tagSyncSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      fetchOverride(url) {
        if (url === '/api/push/verify-due') {
          return new Response(
            JSON.stringify({
              checked_at_ms: Date.now(),
              results: [],
              unread_notifications: [
                {
                  id: 'notif-mention-1',
                  kind: 'mention',
                  title: 'Bob mentioned you in Roadmap',
                  body: 'Check this out',
                  tag: 'mention:roadmap:1',
                  url: '/#/p/doc-3/b/blk-1',
                  document_id: 'doc-3',
                  block_id: 'blk-1',
                  created_at: new Date().toISOString(),
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return undefined
      },
    })
    await tagSyncSw.dispatch('periodicsync', {
      tag: 'planrs-recurring-check',
    })
    expect(tagSyncSw.showNotification).toHaveBeenCalledWith(
      'Bob mentioned you in Roadmap',
      expect.objectContaining({
        tag: 'mention:roadmap:1',
      }),
    )
    await tagSyncSw.dispatch('periodicsync', {
      tag: 'planrs-recurring-check',
    })
    expect(tagSyncSw.showNotification).toHaveBeenCalledOnce()

    const focusReject = vi.fn(async () => {
      throw new Error('focus rejected')
    })
    const fallbackSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      clientsList: [
        {
          url: 'https://planrs.test/#/',
          focused: false,
          visibilityState: 'hidden',
          focus: focusReject,
          postMessage: vi.fn(),
        },
      ],
      fetchOverride(url) {
        if (url === '/api/push/read') {
          return new Response(null, { status: 204 })
        }
        return undefined
      },
    })
    await fallbackSw.dispatch('notificationclick', {
      notification: {
        close: vi.fn(),
        tag: 'mention:fallback',
        data: {
          id: 'notif-ff',
          tag: 'mention:fallback',
          url: '/#/notifications',
        },
      },
    })
    expect(focusReject).toHaveBeenCalledOnce()
    expect(fallbackSw.openWindow).toHaveBeenCalledWith('/#/notifications')

    const subCalls: Array<{ method: string; body: string }> = []
    const rotateSw = bootServiceWorker({
      version: 'v5',
      activeWorker: true,
      manifest: { version: 'v5', assets: [] },
      fetchOverride(url, init) {
        if (url === '/api/push/subscriptions') {
          subCalls.push({
            method: String(init?.method ?? 'GET'),
            body: String(init?.body ?? ''),
          })
          return new Response(null, { status: 204 })
        }
        return undefined
      },
    })
    await rotateSw.dispatch('pushsubscriptionchange', {
      oldSubscription: {
        endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/old',
      },
      newSubscription: {
        toJSON: () => ({
          endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/new',
          keys: { p256dh: 'p256-key', auth: 'auth-key' },
        }),
      },
    })
    expect(subCalls).toEqual([
      {
        method: 'DELETE',
        body: JSON.stringify({
          endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/old',
        }),
      },
      {
        method: 'POST',
        body: JSON.stringify({
          endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/new',
          p256dh: 'p256-key',
          auth: 'auth-key',
        }),
      },
    ])
    await clearPushMetaDb()
  })

  it('falls back to cached /manifest.webmanifest when a dynamic manifest request fails offline', async () => {
    const cachedManifest = JSON.stringify({
      name: 'planrs',
      theme_color: '#ffffff',
      background_color: '#ffffff',
    })
    const shellCache = createFakeCache({
      '/manifest.webmanifest': new Response(cachedManifest, {
        status: 200,
        headers: { 'Content-Type': 'application/manifest+json; charset=utf-8' },
      }),
    })
    const sw = bootServiceWorker({
      version: 'v6',
      activeWorker: true,
      initialCaches: { 'planrs-shell-v2': shellCache },
      manifest: { version: 'v6', assets: [] },
      fetchOverride(url) {
        if (url.includes('/manifest.webmanifest')) {
          return Promise.reject(new TypeError('offline'))
        }
        return undefined
      },
    })
    const res = await sw.dispatch('fetch', {
      request: new Request(
        'https://planrs.test/manifest.webmanifest?theme_color=%23252525&background_color=%23252525',
      ),
    })
    expect(res?.status).toBe(200)
    expect(await res?.json()).toEqual({
      name: 'planrs',
      theme_color: '#252525',
      background_color: '#252525',
    })
  })

  it('deduplicates concurrent recurring checks and suppresses periodicsync after web push delivery', async () => {
    const { clearPushMetaDb, writeRecurringSchedule } = await import(
      '@/lib/app/core/pushMetaDb'
    )
    await clearPushMetaDb()
    const tag = 'recurring:doc-9:Task due: Check smoke alarm:count:1@1000'
    await writeRecurringSchedule({
      userId: 'user-1',
      updatedAt: 1000,
      items: [
        {
          docId: 'doc-9',
          taskId: 'task-9',
          title: 'Check smoke alarm',
          dueAtMs: 1000,
          occurrenceKey: 'count:1@1000',
          dedupKey: tag,
          url: '/#/p/doc-9/b/task-9',
        },
      ],
    })
    const sw = bootServiceWorker({
      version: 'v7',
      activeWorker: true,
      manifest: { version: 'v7', assets: [] },
      fetchOverride(url) {
        if (url === '/api/push/verify-due') {
          return new Response(
            JSON.stringify({
              checked_at_ms: Date.now(),
              results: [
                {
                  document_id: 'doc-9',
                  task_id: 'task-9',
                  due: true,
                  occurrence_key: 'count:1@1000',
                  next_due_at_ms: 1000,
                  dedup_key: tag,
                  title: 'Task due: Check smoke alarm',
                  body: 'Check smoke alarm is due.',
                  url: '/#/p/doc-9/b/task-9',
                },
              ],
              unread_notifications: [
                {
                  id: 'notif-9',
                  kind: 'recurring_task_due',
                  title: 'Task due: Check smoke alarm',
                  body: 'Check smoke alarm is due.',
                  tag,
                  url: '/#/p/doc-9/b/task-9',
                  document_id: 'doc-9',
                  block_id: 'task-9',
                  created_at: new Date(1000).toISOString(),
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return undefined
      },
    })

    await Promise.all([
      sw.dispatch('periodicsync', { tag: 'planrs-recurring-check' }),
      sw.dispatch('periodicsync', { tag: 'planrs-recurring-check' }),
    ])
    expect(sw.showNotification).toHaveBeenCalledOnce()

    await clearPushMetaDb()
    const pushTag = 'recurring:doc-10:Task due: Replace filter:count:1@1000'
    await writeRecurringSchedule({
      userId: 'user-1',
      updatedAt: 1000,
      items: [
        {
          docId: 'doc-10',
          taskId: 'task-10',
          title: 'Replace filter',
          dueAtMs: 1000,
          occurrenceKey: 'count:1@1000',
          dedupKey: pushTag,
          url: '/#/p/doc-10/b/task-10',
        },
      ],
    })
    const pushFirstSw = bootServiceWorker({
      version: 'v7',
      activeWorker: true,
      manifest: { version: 'v7', assets: [] },
      fetchOverride(url) {
        if (url === '/api/push/verify-due') {
          return new Response(
            JSON.stringify({
              checked_at_ms: Date.now(),
              results: [
                {
                  document_id: 'doc-10',
                  task_id: 'task-10',
                  due: true,
                  occurrence_key: 'count:1@1000',
                  next_due_at_ms: 1000,
                  dedup_key: pushTag,
                  title: 'Task due: Replace filter',
                  body: 'Replace filter is due.',
                  url: '/#/p/doc-10/b/task-10',
                },
              ],
              unread_notifications: [],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        return undefined
      },
    })
    await pushFirstSw.dispatch('push', {
      data: {
        json: () => ({
          id: 'notif-10',
          kind: 'recurring_task_due',
          title: 'Task due: Replace filter',
          body: 'Replace filter is due.',
          tag: pushTag,
          url: '/#/p/doc-10/b/task-10',
        }),
      },
    })
    await pushFirstSw.dispatch('periodicsync', {
      tag: 'planrs-recurring-check',
    })
    expect(pushFirstSw.showNotification).toHaveBeenCalledOnce()
    await clearPushMetaDb()
  })

  it('serves cached shell immediately offline, falls back on server errors, and prevents stamped shell cache poisoning', async () => {
    const shellCache = createFakeCache({
      '/': new Response('<html>v1-root</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
      '/index.html': new Response('<html>v1-index</html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
    })

    const offlineSw = bootServiceWorker({
      version: 'v1',
      activeWorker: true,
      navigatorOnline: false,
      initialCaches: { 'planrs-shell-v2': shellCache },
      manifest: { version: 'v1', assets: [] },
    })
    const offlineRes = await offlineSw.dispatch('fetch', {
      request: {
        url: 'https://planrs.test/',
        method: 'GET',
        mode: 'navigate',
      },
    })
    expect(await offlineRes?.clone().text()).toBe('<html>v1-root</html>')
    expect(offlineSw.fetchFn).not.toHaveBeenCalled()

    const errorSw = bootServiceWorker({
      version: 'v1',
      activeWorker: true,
      navigatorOnline: true,
      initialCaches: { 'planrs-shell-v2': shellCache },
      manifest: { version: 'v1', assets: [] },
      fetchOverride() {
        return new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          headers: { 'Content-Type': 'text/html' },
        })
      },
    })
    const errorRes = await errorSw.dispatch('fetch', {
      request: {
        url: 'https://planrs.test/',
        method: 'GET',
        mode: 'navigate',
      },
    })
    expect(await errorRes?.clone().text()).toBe('<html>v1-root</html>')

    const upgradeSw = bootServiceWorker({
      version: 'v1',
      activeWorker: true,
      navigatorOnline: true,
      initialCaches: { 'planrs-shell-v2': shellCache },
      manifest: { version: 'v1', assets: [] },
      fetchOverride() {
        return new Response('<html>v2-new-build</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        })
      },
    })
    const upgradeRes = await upgradeSw.dispatch('fetch', {
      request: {
        url: 'https://planrs.test/',
        method: 'GET',
        mode: 'navigate',
      },
    })
    expect(await upgradeRes?.text()).toBe('<html>v2-new-build</html>')
    expect(
      await shellCache.entries.get('https://planrs.test/')?.text(),
    ).toBe('<html>v1-root</html>')
  })

  it('adds Complete and Dismiss quick actions to task reminders and executes them without opening a window', async () => {
    const {
      clearPushMetaDb,
      readPendingNotificationReads,
      readPendingTaskCompletions,
      readRecurringSchedule,
      writeRecurringSchedule,
    } = await import('@/lib/app/core/pushMetaDb')
    await clearPushMetaDb()

    const focus = vi.fn(async () => {})
    const postMessage = vi.fn()
    const tag = 'recurring:doc-1:task-1:count:1@1000'
    await writeRecurringSchedule({
      userId: 'user-1',
      updatedAt: 1000,
      items: [
        {
          docId: 'doc-1',
          taskId: 'task-1',
          title: 'Water plants',
          dueAtMs: 1000,
          occurrenceKey: 'count:1@1000',
          dedupKey: tag,
          url: '/#/p/doc-1/b/task-1',
        },
      ],
    })

    const completeCalls: Array<Record<string, unknown>> = []
    const readCalls: Array<Record<string, unknown>> = []
    const sw = bootServiceWorker({
      version: 'v8',
      activeWorker: true,
      manifest: { version: 'v8', assets: [] },
      clientsList: [
        {
          url: 'https://planrs.test/#/',
          focused: false,
          visibilityState: 'hidden',
          focus,
          postMessage,
        },
      ],
      fetchOverride(url, init) {
        if (url === '/api/push/complete-recurring') {
          completeCalls.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          )
          return new Response(
            JSON.stringify({
              completed: true,
              already_completed: false,
              assigned_to_user: true,
              document_id: 'doc-1',
              task_id: 'task-1',
              title: 'Water plants',
              status: 'done',
              occurrence_key: 'count:2@5000',
              next_due_at_ms: 5000,
              dedup_key: 'recurring:doc-1:task-1:count:2@5000',
              completed_count: 1,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url === '/api/push/read') {
          readCalls.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          )
          return new Response(null, { status: 204 })
        }
        return undefined
      },
    })

    await sw.dispatch('push', {
      data: {
        json: () => ({
          id: 'notif-task-1',
          kind: 'recurring_task_due',
          title: 'Task Reminder',
          body: 'Water plants task is due',
          tag,
          url: '/#/p/doc-1/b/task-1',
          document_id: 'doc-1',
          block_id: 'task-1',
          created_at: '2026-12-24T09:00:00.000Z',
        }),
      },
    })
    expect(sw.showNotification).toHaveBeenCalledWith(
      'Task Reminder',
      expect.objectContaining({
        tag,
        actions: [
          { action: 'complete', title: 'Complete' },
          { action: 'dismiss', title: 'Dismiss' },
        ],
        data: expect.objectContaining({
          document_id: 'doc-1',
          block_id: 'task-1',
          occurrence_key: 'count:1@1000',
        }),
      }),
    )

    await sw.dispatch('push', {
      data: {
        json: () => ({
          id: 'notif-mention-2',
          kind: 'mention',
          title: 'Alice mentioned you',
          body: 'Hello',
          tag: 'mention:2',
          url: '/#/p/doc-1',
          document_id: 'doc-1',
          block_id: 'blk-2',
        }),
      },
    })
    const mentionCall = (
      sw.showNotification.mock.calls[1] as unknown[] | undefined
    )?.[1] as { actions?: unknown } | undefined
    expect(mentionCall?.actions).toBeUndefined()

    const completeClose = vi.fn()
    await sw.dispatch('notificationclick', {
      action: 'complete',
      notification: {
        close: completeClose,
        tag,
        data: {
          id: 'notif-task-1',
          kind: 'recurring_task_due',
          tag,
          url: '/#/p/doc-1/b/task-1',
          document_id: 'doc-1',
          block_id: 'task-1',
          occurrence_key: 'count:1@1000',
        },
      },
    })
    expect(completeClose).toHaveBeenCalledOnce()
    expect(focus).not.toHaveBeenCalled()
    expect(sw.openWindow).not.toHaveBeenCalled()
    expect(completeCalls).toHaveLength(1)
    expect(completeCalls[0]).toEqual(
      expect.objectContaining({
        document_id: 'doc-1',
        task_id: 'task-1',
        occurrence_key: 'count:1@1000',
        completed_at_ms: expect.any(Number),
      }),
    )
    expect(postMessage).toHaveBeenCalledWith({
      type: 'NOTIFICATION_TASK_COMPLETED',
      documentId: 'doc-1',
      taskId: 'task-1',
      id: 'notif-task-1',
      tag,
    })
    const updatedSchedule = await readRecurringSchedule()
    expect(updatedSchedule?.items[0]?.dueAtMs).toBe(5000)
    expect(updatedSchedule?.items[0]?.occurrenceKey).toBe('count:2@5000')

    const dismissClose = vi.fn()
    await sw.dispatch('notificationclick', {
      action: 'dismiss',
      notification: {
        close: dismissClose,
        title: 'Task Reminder',
        body: 'Water plants task is due',
        tag,
        data: {
          id: 'notif-task-1',
          kind: 'recurring_task_due',
          tag,
          url: '/#/p/doc-1/b/task-1',
          document_id: 'doc-1',
          block_id: 'task-1',
          created_at: '2026-12-24T09:00:00.000Z',
        },
      },
    })
    expect(dismissClose).toHaveBeenCalledOnce()
    expect(focus).not.toHaveBeenCalled()
    expect(sw.openWindow).not.toHaveBeenCalled()
    expect(readCalls).toHaveLength(1)
    expect(readCalls[0]).toEqual(
      expect.objectContaining({
        id: 'notif-task-1',
        dedup_key: tag,
        kind: 'recurring_task_due',
        document_id: 'doc-1',
        block_id: 'task-1',
      }),
    )
    expect(postMessage).toHaveBeenCalledWith({
      type: 'NOTIFICATION_DISMISSED',
      id: 'notif-task-1',
      tag,
    })

    let failNetwork = true
    const offlineSw = bootServiceWorker({
      version: 'v8',
      activeWorker: true,
      manifest: { version: 'v8', assets: [] },
      fetchOverride(url, init) {
        if (failNetwork) {
          return Promise.reject(new TypeError('offline'))
        }
        if (url === '/api/push/complete-recurring') {
          completeCalls.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          )
          return new Response(
            JSON.stringify({
              completed: true,
              already_completed: false,
              assigned_to_user: false,
              document_id: 'doc-2',
              task_id: 'task-2',
              title: 'Feed cat',
              status: 'done',
              completed_count: 1,
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          )
        }
        if (url === '/api/push/read') {
          readCalls.push(
            JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>,
          )
          return new Response(null, { status: 204 })
        }
        return undefined
      },
    })

    await offlineSw.dispatch('notificationclick', {
      action: 'complete',
      notification: {
        close: vi.fn(),
        tag: 'recurring:doc-2:task-2:count:1@2000',
        data: {
          id: null,
          kind: 'recurring_task_due',
          tag: 'recurring:doc-2:task-2:count:1@2000',
          url: '/#/p/doc-2/b/task-2',
          document_id: 'doc-2',
          block_id: 'task-2',
        },
      },
    })
    await offlineSw.dispatch('notificationclick', {
      action: 'dismiss',
      notification: {
        close: vi.fn(),
        title: 'Task Reminder',
        body: 'Check mail task is due',
        tag: 'recurring:doc-3:task-3:count:1@3000',
        data: {
          id: 'notif-offline-3',
          kind: 'recurring_task_due',
          tag: 'recurring:doc-3:task-3:count:1@3000',
          url: '/#/p/doc-3/b/task-3',
          document_id: 'doc-3',
          block_id: 'task-3',
        },
      },
    })
    expect(offlineSw.syncRegister).toHaveBeenCalledWith('planrs-complete-recurring')
    expect(offlineSw.syncRegister).toHaveBeenCalledWith('planrs-notification-read')
    expect(await readPendingTaskCompletions()).toHaveLength(1)
    expect(await readPendingNotificationReads()).toHaveLength(1)

    failNetwork = false
    await offlineSw.dispatch('sync', { tag: 'planrs-complete-recurring' })
    await offlineSw.dispatch('sync', { tag: 'planrs-notification-read' })
    expect(await readPendingTaskCompletions()).toHaveLength(0)
    expect(await readPendingNotificationReads()).toHaveLength(0)
    expect(completeCalls).toHaveLength(2)
    expect(completeCalls[1]).toEqual(
      expect.objectContaining({
        document_id: 'doc-2',
        task_id: 'task-2',
        occurrence_key: 'count:1@2000',
      }),
    )
    expect(readCalls).toHaveLength(2)
    await clearPushMetaDb()
  })
})
