const CACHE_NAME = 'planrs-shell-v2'
const BUILD_VERSION = '__PLANRS_BUILD_VERSION__'
const IS_STAMPED_BUILD =
  BUILD_VERSION !== '' && !BUILD_VERSION.startsWith('__PLANRS_')
const STAGING_CACHE_NAME = `planrs-shell-staging-${BUILD_VERSION}`
const SHELL = ['/', '/index.html', '/favicon.svg']
const ASSET_MANIFEST = '/sw-assets.json'
const PRECACHE_CONCURRENCY = 6
const PRECACHE_ATTEMPTS = 2
const MATCH_OPTIONS = { ignoreVary: true }

function isHtmlResponse(response) {
  const contentType = response?.headers?.get('content-type') || ''
  return contentType.toLowerCase().includes('text/html')
}

function isValidAssetResponse(pathname, response) {
  if (!response?.ok) return false
  // Axum ServeDir falls back to index.html (200 text/html) for missing paths;
  // never cache HTML under a fingerprinted /assets/* key (FR-SYNC-047).
  if (pathname.startsWith('/assets/') && isHtmlResponse(response)) {
    return false
  }
  return true
}

function isValidNonNavigateResponse(pathname, response) {
  if (!isValidAssetResponse(pathname, response)) return false
  if (
    pathname !== '/' &&
    !pathname.endsWith('.html') &&
    isHtmlResponse(response)
  ) {
    return false
  }
  return true
}

function isMatchingManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return false
  if (!Array.isArray(manifest.assets)) return false
  if (IS_STAMPED_BUILD && manifest.version !== BUILD_VERSION) return false
  return true
}

async function cacheUrl(cache, url, options = {}) {
  const pathname = new URL(url, self.location.origin).pathname

  if (options.skipExisting) {
    const existing = await cache.match(url, MATCH_OPTIONS)
    if (existing && isValidNonNavigateResponse(pathname, existing)) {
      return true
    }
    if (existing) {
      await cache.delete(url, MATCH_OPTIONS)
    }
  }

  const fetchInit = options.cacheMode
    ? { cache: options.cacheMode }
    : undefined
  for (let attempt = 0; attempt < PRECACHE_ATTEMPTS; attempt += 1) {
    try {
      const response = fetchInit
        ? await fetch(url, fetchInit)
        : await fetch(url)
      if (isValidNonNavigateResponse(pathname, response)) {
        await cache.put(url, response)
        return true
      }
    } catch {
      // Retry transient network or throttling errors before failing install.
    }
  }
  return false
}

async function precacheUrls(cache, rawUrls, options = {}) {
  const urls = []
  const seen = new Set()
  for (const url of rawUrls) {
    if (typeof url === 'string' && !seen.has(url)) {
      seen.add(url)
      urls.push(url)
    }
  }
  if (urls.length === 0) return []

  const failed = []
  let index = 0
  const workers = Array.from(
    { length: Math.min(PRECACHE_CONCURRENCY, urls.length) },
    async () => {
      while (index < urls.length) {
        const current = urls[index]
        index += 1
        const ok = await cacheUrl(cache, current, options)
        if (!ok) failed.push(current)
      }
    },
  )
  await Promise.all(workers)
  return failed
}

async function readManifestFromNetwork(cache) {
  for (let attempt = 0; attempt < PRECACHE_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(ASSET_MANIFEST, { cache: 'no-store' })
      if (response?.ok && !isHtmlResponse(response)) {
        const manifest = await response.clone().json()
        if (isMatchingManifest(manifest)) {
          await cache.put(ASSET_MANIFEST, response)
          return manifest
        }
        // A newer deploy may already be live; do not store a mismatched manifest.
        return null
      }
    } catch {
      // Retry transient failures; unstamped dev builds may have no manifest.
    }
  }
  return null
}

async function readManifestFromCache(cache) {
  try {
    const cached = await cache.match(ASSET_MANIFEST, MATCH_OPTIONS)
    if (cached && !isHtmlResponse(cached)) return await cached.json()
  } catch {
    // Ignore unreadable cached manifest.
  }
  return null
}

async function promoteStagedShell(targetCache) {
  const keys = await caches.keys()
  if (!keys.includes(STAGING_CACHE_NAME)) return
  const staging = await caches.open(STAGING_CACHE_NAME)
  const stagedManifest = await readManifestFromCache(staging)
  if (IS_STAMPED_BUILD && !isMatchingManifest(stagedManifest)) {
    return
  }
  const requests = await staging.keys()
  await Promise.all(
    requests.map(async (request) => {
      const response = await staging.match(request, MATCH_OPTIONS)
      if (response) await targetCache.put(request, response)
    }),
  )
}

async function pruneStaleAssets(cache, manifest) {
  if (!isMatchingManifest(manifest)) return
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

async function ensureCurrentBuildCached() {
  try {
    const cache = await caches.open(CACHE_NAME)
    await precacheUrls(cache, SHELL, {
      skipExisting: true,
      cacheMode: 'reload',
    })
    let manifest = await readManifestFromCache(cache)
    if (!isMatchingManifest(manifest)) {
      manifest = await readManifestFromNetwork(cache)
    }
    if (isMatchingManifest(manifest)) {
      await precacheUrls(cache, manifest.assets, { skipExisting: true })
    }
  } catch {
    // Best-effort offline cache repair when the network is available.
  }
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      const isUpgrade = Boolean(self.registration.active)
      // FR-SYNC-047: during a replacement build, stage SHELL and /sw-assets.json
      // in a version-scoped staging cache so the active build keeps serving its
      // matching HTML shell and manifest until activation (FR-NOTICE-021).
      const shellCache = isUpgrade
        ? await caches.open(STAGING_CACHE_NAME)
        : cache
      try {
        const failedShell = await precacheUrls(shellCache, SHELL, {
          skipExisting: false,
          cacheMode: 'reload',
        })
        if (failedShell.length > 0) {
          throw new Error(`Failed to precache shell: ${failedShell.join(', ')}`)
        }
        const manifest = await readManifestFromNetwork(shellCache)
        if (IS_STAMPED_BUILD && !isMatchingManifest(manifest)) {
          throw new Error(
            `Failed to precache asset manifest for build ${BUILD_VERSION}`,
          )
        }
        if (manifest && Array.isArray(manifest.assets)) {
          const failedAssets = await precacheUrls(cache, manifest.assets, {
            skipExisting: true,
          })
          if (failedAssets.length > 0) {
            throw new Error(
              `Failed to precache build assets: ${failedAssets.join(', ')}`,
            )
          }
        }
        // First install activates immediately; replacement builds wait until the
        // open tab asks to apply the update (FR-NOTICE-021) so lazy chunks on
        // the active build keep working mid-session.
        if (!isUpgrade) {
          await pruneStaleAssets(cache, manifest)
          await self.skipWaiting()
        }
      } catch (error) {
        if (isUpgrade) {
          await caches.delete(STAGING_CACHE_NAME)
        }
        throw error
      }
    })(),
  )
})

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting())
  } else if (event.data?.type === 'ENSURE_CACHED') {
    event.waitUntil(ensureCurrentBuildCached())
  }
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      await promoteStagedShell(cache)
      const keys = await caches.keys()
      await Promise.all(
        keys
          .filter(
            (key) => key.startsWith('planrs-shell-') && key !== CACHE_NAME,
          )
          .map((key) => caches.delete(key)),
      )
      let manifest = await readManifestFromCache(cache)
      if (!isMatchingManifest(manifest)) {
        manifest = await readManifestFromNetwork(cache)
      }
      if (isMatchingManifest(manifest)) {
        await pruneStaleAssets(cache, manifest)
      }
      await self.clients.claim()
    })(),
  )
})

async function networkFirst(cache, request, fallbackUrl) {
  const pathname = new URL(request.url).pathname
  const isNavigate = request.mode === 'navigate'
  try {
    const response = await fetch(request)
    if (
      response.ok &&
      (isNavigate || isValidNonNavigateResponse(pathname, response))
    ) {
      await cache.put(request, response.clone())
    }
    return response
  } catch (error) {
    const cached = await cache.match(request, MATCH_OPTIONS)
    if (
      cached &&
      (isNavigate || isValidNonNavigateResponse(pathname, cached))
    ) {
      return cached
    }
    if (fallbackUrl) {
      const fallback = await cache.match(fallbackUrl, MATCH_OPTIONS)
      if (fallback) return fallback
    }
    throw error
  }
}

async function cacheFirst(cache, request) {
  const pathname = new URL(request.url).pathname
  const cached = await cache.match(request, MATCH_OPTIONS)
  if (cached) {
    if (isValidAssetResponse(pathname, cached)) return cached
    await cache.delete(request, MATCH_OPTIONS)
  }
  const response = await fetch(request)
  if (isValidAssetResponse(pathname, response)) {
    await cache.put(request, response.clone())
  }
  return response
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/') || url.pathname === ASSET_MANIFEST) {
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
      // Dev modules, wasm, icons, and the HTML shell stay network-first so a
      // running server or fresh deploy is never masked.
      return networkFirst(cache, request)
    })(),
  )
})
