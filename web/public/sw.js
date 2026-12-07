const CACHE_NAME = 'planrs-shell-v2'
const BUILD_VERSION = '__PLANRS_BUILD_VERSION__'
const SHELL = ['/', '/index.html', '/favicon.svg', '/icons.svg']
const ASSET_MANIFEST = '/sw-assets.json'

async function readManifestFromNetwork(cache) {
  try {
    const response = await fetch(ASSET_MANIFEST, { cache: 'no-store' })
    if (response.ok) {
      const manifest = await response.clone().json()
      await cache.put(ASSET_MANIFEST, response)
      return manifest
    }
  } catch {
    // Development builds do not emit a manifest; offline activates reuse cache.
  }
  return null
}

async function readManifestFromCache(cache) {
  try {
    const cached = await cache.match(ASSET_MANIFEST)
    if (cached) return await cached.json()
  } catch {
    // Ignore unreadable cached manifest.
  }
  return null
}

async function pruneStaleAssets(cache, manifest) {
  if (!manifest || !Array.isArray(manifest.assets)) return
  const keep = new Set()
  for (const url of manifest.assets) {
    if (typeof url === 'string') keep.add(url)
  }
  if (Array.isArray(manifest.optionalAssets)) {
    for (const url of manifest.optionalAssets) {
      if (typeof url === 'string') keep.add(url)
    }
  }
  const requests = await cache.keys()
  await Promise.all(
    requests
      .filter((request) => {
        const pathname = new URL(request.url).pathname
        return pathname.startsWith('/assets/') && !keep.has(pathname)
      })
      .map((request) => cache.delete(request)),
  )
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      await Promise.allSettled(SHELL.map((url) => cache.add(url)))
      const manifest = await readManifestFromNetwork(cache)
      if (manifest && Array.isArray(manifest.assets)) {
        await Promise.allSettled(
          manifest.assets
            .filter((url) => typeof url === 'string')
            .map((url) => cache.add(url)),
        )
      }
      // First install activates immediately; replacement builds wait until the
      // open tab asks to apply the update (FR-NOTICE-021) so lazy chunks on
      // the active build keep working mid-session.
      if (!self.registration.active) {
        await pruneStaleAssets(cache, manifest)
        await self.skipWaiting()
      }
    })(),
  )
})

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting())
  }
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter(
            (key) => key.startsWith('planrs-shell-') && key !== CACHE_NAME,
          )
          .map((key) => caches.delete(key)),
      )
      const cache = await caches.open(CACHE_NAME)
      let manifest = await readManifestFromCache(cache)
      if (!manifest || manifest.version !== BUILD_VERSION) {
        manifest = (await readManifestFromNetwork(cache)) ?? manifest
      }
      await pruneStaleAssets(cache, manifest)
      await self.clients.claim()
    })(),
  )
})

async function networkFirst(cache, request, fallbackUrl) {
  try {
    const response = await fetch(request)
    if (response.ok) await cache.put(request, response.clone())
    return response
  } catch (error) {
    const cached = await cache.match(request)
    if (cached) return cached
    if (fallbackUrl) {
      const fallback = await cache.match(fallbackUrl)
      if (fallback) return fallback
    }
    throw error
  }
}

async function cacheFirst(cache, request) {
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok) await cache.put(request, response.clone())
  return response
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) {
    return
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      if (request.mode === 'navigate') {
        return networkFirst(cache, request, '/index.html')
      }
      // Vite fingerprints production assets, so they can be immutable.
      if (url.pathname.startsWith('/assets/')) {
        return cacheFirst(cache, request)
      }
      // Dev modules, wasm, icons, the manifest and the HTML shell stay
      // network-first so a running server or fresh deploy is never masked.
      return networkFirst(cache, request)
    })(),
  )
})
