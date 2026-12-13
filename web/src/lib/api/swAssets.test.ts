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

/*
 * Requirements: FR-SYNC-003 / FR-SYNC-047 offline precaching, FR-API-010
 * pre-compression sidecar exclusions, and FR-NOTICE-021 waiting/SKIP_WAITING +
 * stale asset pruning in `web/public/sw.js`.
 */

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
      typeof req === 'string'
        ? req
        : req instanceof URL
          ? req.href
          : req.url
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
  const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url
    const override = await options.fetchOverride?.(url, init)
    if (override) return override
    if (url === '/sw-assets.json' || url === 'https://planrs.test/sw-assets.json') {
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
  })
  const skipWaiting = vi.fn(async () => {})
  const claim = vi.fn(async () => {})
  const selfObj = {
    location: { origin: 'https://planrs.test' },
    registration: { active: options.activeWorker ? {} : null },
    clients: { claim },
    skipWaiting,
    addEventListener(type: string, handler: (event: unknown) => void) {
      const list = listeners.get(type) ?? []
      list.push(handler)
      listeners.set(type, list)
    },
  }

  const stamped = stampServiceWorkerVersion(SW_SOURCE, options.version)
  // Evaluate the real production service worker script in a sandboxed closure.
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

  return { cacheMap, caches, fetchFn, skipWaiting, claim, dispatch }
}

describe('swAssets build helpers', () => {
  it('excludes .br/.gz sidecars, sw-assets.json, and separates emoji data-*.json into optionalAssets', () => {
    const manifest = buildOfflineAssetManifest(
      [
        'index.html',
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
        '/assets/icon.svg',
        '/assets/index-css.css',
        '/assets/maplibre-gl-worker-abc.mjs',
        '/assets/planrs_bg-abc.wasm',
      ],
      optionalAssets: ['/assets/data-BF1r6TM-.json'],
    })
  })

  it('selects only compressible files at or above the minimum size for pre-compression', () => {
    expect(isPrecompressibleAsset('assets/App-1.js', PRECOMPRESS_MIN_BYTES)).toBe(
      true,
    )
    expect(
      isPrecompressibleAsset('assets/maplibre-gl-worker-1.mjs', 50_000),
    ).toBe(true)
    expect(isPrecompressibleAsset('assets/planrs_bg-1.wasm', 50_000)).toBe(true)
    expect(isPrecompressibleAsset('index.html', 1200)).toBe(true)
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
  // FR-NOTICE-021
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
    expect(cache?.entries.has('https://planrs.test/assets/App-v1.js')).toBe(true)
    expect(
      cache?.entries.has('https://planrs.test/assets/planrs_bg-v1.wasm'),
    ).toBe(true)
    expect(cache?.entries.has('https://planrs.test/assets/data-v1.json')).toBe(
      false,
    )
  })

  // FR-NOTICE-021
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

    // Upgrade install must NOT skipWaiting, must NOT clobber the active build's
    // shell/manifest in planrs-shell-v2, and must NOT evict active v1 chunks yet
    // (FR-NOTICE-021, FR-SYNC-047).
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

    // Page requests SKIP_WAITING when the member clicks Update.
    await sw.dispatch('message', { data: { type: 'SKIP_WAITING' } })
    expect(sw.skipWaiting).toHaveBeenCalledOnce()

    // On activate, staged shell/manifest are promoted, legacy and staging caches
    // and stale v1 /assets/* entries are pruned, while current v2 assets and
    // current-build optional emoji data stay.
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
    expect(existingShellCache.entries.has('https://planrs.test/index.html')).toBe(
      true,
    )
  })

  // FR-SYNC-047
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

    // Persistent failure on an upgrade rejects install and cleans up staging
    // without touching the active build's shell.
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

  // FR-SYNC-047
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

    // cacheFirst passes ignoreVary, evicts a poisoned HTML entry, and fetches the real chunk.
    const req = new Request('https://planrs.test/assets/SettingsPage-v1.js')
    const repaired = await sw.dispatch('fetch', { request: req })
    expect(cache.match).toHaveBeenCalledWith(req, { ignoreVary: true })
    expect(await repaired?.text()).toBe(
      'fetched:https://planrs.test/assets/SettingsPage-v1.js',
    )

    // cacheFirst never stores an HTML SPA fallback under an /assets/* key.
    const missingReq = new Request(
      'https://planrs.test/assets/MissingChunk-v1.js',
    )
    await sw.dispatch('fetch', { request: missingReq })
    expect(
      cache.entries.has('https://planrs.test/assets/MissingChunk-v1.js'),
    ).toBe(false)

    // ENSURE_CACHED fills in any missing manifest asset without clobbering existing ones.
    expect(
      cache.entries.has('https://planrs.test/assets/UserProfile-v1.js'),
    ).toBe(false)
    await sw.dispatch('message', { data: { type: 'ENSURE_CACHED' } })
    expect(
      cache.entries.has('https://planrs.test/assets/UserProfile-v1.js'),
    ).toBe(true)
  })

  // FR-SYNC-047, FR-NOTICE-021
  it('rejects stamped installs on manifest failure or version mismatch, bypasses /sw-assets.json in fetch, isolates versioned staging caches, and caps precache concurrency', async () => {
    // 1. HTML fallback on /sw-assets.json rejects stamped install instead of succeeding with zero assets.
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

    // 2. Version-mismatched manifest (e.g. v3 deployed mid-install of v2) rejects install cleanly.
    const mismatchSw = bootServiceWorker({
      version: 'v2',
      activeWorker: true,
      manifest: { version: 'v3', assets: ['/assets/App-v3.js'] },
    })
    await expect(mismatchSw.dispatch('install')).rejects.toThrow(
      'Failed to precache asset manifest',
    )

    // 3. Versioned staging caches stay isolated: a failing v3 install leaves waiting v2 staging intact,
    //    and fetch('/sw-assets.json') bypasses SW so active planrs-shell-v2 manifest is never clobbered.
    const v1Cache = createFakeCache({
      '/': new Response('v1-shell', { headers: { 'Content-Type': 'text/html' } }),
      '/index.html': new Response('v1-html', {
        headers: { 'Content-Type': 'text/html' },
      }),
      '/sw-assets.json': new Response(
        JSON.stringify({ version: 'v1', assets: ['/assets/App-v1.js'] }),
        { headers: { 'Content-Type': 'application/json' } },
      ),
    })
    const v2Staged = createFakeCache({
      '/': new Response('v2-shell', { headers: { 'Content-Type': 'text/html' } }),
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

    // Client poll of /sw-assets.json is bypassed (no respondWith, active cache untouched).
    const manifestFetch = await failingV3.dispatch('fetch', {
      request: new Request('https://planrs.test/sw-assets.json'),
    })
    expect(manifestFetch).toBeUndefined()
    expect(
      await v1Cache.entries.get('https://planrs.test/sw-assets.json')?.json(),
    ).toEqual({ version: 'v1', assets: ['/assets/App-v1.js'] })

    // 4. Bounded concurrency: precaching 14 assets never exceeds 6 concurrent fetches.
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
})
