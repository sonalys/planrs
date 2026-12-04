const CACHE_NAME = 'planrs-shell-v2'
const SHELL = ['/', '/index.html', '/favicon.svg', '/icons.svg']
const ASSET_MANIFEST = '/sw-assets.json'

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      await Promise.allSettled(SHELL.map((url) => cache.add(url)))
      try {
        const response = await fetch(ASSET_MANIFEST, { cache: 'no-store' })
        if (response.ok) {
          const manifest = await response.json()
          const assets = Array.isArray(manifest.assets) ? manifest.assets : []
          await Promise.allSettled(
            assets
              .filter((url) => typeof url === 'string')
              .map((url) => cache.add(url)),
          )
        }
      } catch {
        // Development builds do not emit a manifest. Runtime caching below
        // still makes every visited route available offline.
      }
      await self.skipWaiting()
    })(),
  )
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
      await self.clients.claim()
    })(),
  )
})

/**
 * Store a copy without holding the response back: `cache.put` settles only
 * once the whole body is stored, and the page reads a large download (the
 * WASM core, FR-LOADING-003) as it arrives.
 */
function storeCopy(event, cache, request, response) {
  if (!response.ok) return
  event.waitUntil(cache.put(request, response.clone()).catch(() => {}))
}

async function networkFirst(event, cache, request, fallbackUrl) {
  try {
    const response = await fetch(request)
    storeCopy(event, cache, request, response)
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

async function cacheFirst(event, cache, request) {
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  storeCopy(event, cache, request, response)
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
        return networkFirst(event, cache, request, '/index.html')
      }
      // Vite fingerprints production assets, so they can be immutable.
      if (url.pathname.startsWith('/assets/')) {
        return cacheFirst(event, cache, request)
      }
      // Dev modules, wasm, icons and the HTML shell stay network-first so a
      // running Vite server never serves stale code after an edit.
      return networkFirst(event, cache, request)
    })(),
  )
})
