const CACHE_NAME = 'planrs-shell-v1'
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
  if (
    url.pathname.startsWith('/ws') ||
    url.pathname.startsWith('/documents') ||
    url.pathname.startsWith('/accounts') ||
    url.pathname.startsWith('/access') ||
    url.pathname === '/whoami' ||
    url.pathname === '/login'
  ) {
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
      // Dev modules, wasm, icons and the HTML shell stay network-first so a
      // running Vite server never serves stale code after an edit.
      return networkFirst(cache, request)
    })(),
  )
})
