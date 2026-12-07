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
 * Requirements: FR-SYNC offline precaching, FR-API-010 pre-compression sidecar
 * exclusions, and FR-NOTICE-021 waiting/SKIP_WAITING + stale asset pruning in
 * `web/public/sw.js`.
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
  const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input.toString()
    if (url === '/sw-assets.json') {
      return new Response(JSON.stringify(options.manifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(`fetched:${url}`, { status: 200 })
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

  async function dispatch(type: string, extra: Record<string, unknown> = {}) {
    const waits: Promise<unknown>[] = []
    const event = {
      ...extra,
      waitUntil(promise: Promise<unknown>) {
        waits.push(promise)
      },
    }
    for (const handler of listeners.get(type) ?? []) {
      handler(event)
    }
    await Promise.all(waits)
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
        '/assets/planrs_bg-abc.wasm',
      ],
      optionalAssets: ['/assets/data-BF1r6TM-.json'],
    })
  })

  it('selects only compressible files at or above the minimum size for pre-compression', () => {
    expect(isPrecompressibleAsset('assets/App-1.js', PRECOMPRESS_MIN_BYTES)).toBe(
      true,
    )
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

    // Upgrade install must NOT skipWaiting and must NOT evict active v1 chunks yet.
    await sw.dispatch('install')
    expect(sw.skipWaiting).not.toHaveBeenCalled()
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/App-v1.js'),
    ).toBe(true)
    expect(
      existingShellCache.entries.has('https://planrs.test/assets/App-v2.js'),
    ).toBe(true)

    // Page requests SKIP_WAITING when the member clicks Update.
    await sw.dispatch('message', { data: { type: 'SKIP_WAITING' } })
    expect(sw.skipWaiting).toHaveBeenCalledOnce()

    // On activate, legacy caches and stale v1 /assets/* entries are pruned,
    // while shell, current v2 assets, and current-build optional emoji data stay.
    await sw.dispatch('activate')
    expect(sw.caches.delete).toHaveBeenCalledWith('planrs-shell-v1')
    expect(sw.claim).toHaveBeenCalledOnce()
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
})
