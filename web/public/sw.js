const CACHE_NAME = 'planrs-shell-v2'
const BUILD_VERSION = '__PLANRS_BUILD_VERSION__'
const IS_STAMPED_BUILD =
  BUILD_VERSION !== '' && !BUILD_VERSION.startsWith('__PLANRS_')
const STAGING_CACHE_NAME = `planrs-shell-staging-${BUILD_VERSION}`
const SHELL = [
  '/',
  '/index.html',
  '/favicon.svg',
  '/manifest.webmanifest',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png',
]
const ASSET_MANIFEST = '/sw-assets.json'
const PUSH_META_DB = 'planrs-push-meta'
const PUSH_META_STORE = 'kv'
const SCHEDULE_KEY = 'recurring-schedule'
const NOTIFIED_TAGS_KEY = 'notified-tags'
const PENDING_READS_KEY = 'pending-read-refs'
const PENDING_COMPLETIONS_KEY = 'pending-task-completions'
const LAST_SYNC_KEY = 'last-verify-sync-at'
const VAPID_KEY = 'vapid-public-key'
const PERIODIC_SYNC_TAG = 'planrs-recurring-check'
const COMPLETE_SYNC_TAG = 'planrs-complete-recurring'
const READ_SYNC_TAG = 'planrs-notification-read'
const VERIFY_DUE_URL = '/api/push/verify-due'
const MARK_READ_URL = '/api/push/read'
const COMPLETE_RECURRING_URL = '/api/push/complete-recurring'
const VERIFY_TIMEOUT_MS = 5000
const ACTION_TIMEOUT_MS = 8000
const NAVIGATE_NETWORK_TIMEOUT_MS = 2500
const MIN_PERIODIC_REFRESH_MS = 3 * 60 * 60 * 1000
const MAX_VERIFY_CANDIDATES = 64
const MAX_NOTIFIED_TAGS = 200
const MAX_PENDING_COMPLETIONS = 64
const NOTIFIED_TAG_TTL_MS = 30 * 24 * 60 * 60 * 1000
const PRECACHE_CONCURRENCY = 6
const PRECACHE_ATTEMPTS = 2
const MATCH_OPTIONS = { ignoreVary: true }
const RECURRING_REMINDER_TITLE = 'Task Reminder'
const RECURRING_TASK_DUE_KIND = 'recurring_task_due'
const ACTION_COMPLETE = 'complete'
const ACTION_DISMISS = 'dismiss'

function formatRecurringDueBody(taskTitle) {
  const trimmed = typeof taskTitle === 'string' ? taskTitle.trim() : ''
  if (trimmed === '') return 'Recurring task is due'
  const lower = trimmed.toLowerCase()
  if (
    lower === 'task' ||
    lower.endsWith(' task') ||
    lower.endsWith('-task') ||
    lower.endsWith('_task')
  ) {
    return `${trimmed} is due`
  }
  return `${trimmed} task is due`
}

function isHtmlResponse(response) {
  const contentType = response?.headers?.get('content-type') || ''
  return contentType.toLowerCase().includes('text/html')
}

function isValidAssetResponse(pathname, response) {
  if (!response?.ok) return false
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

  const fetchInit = options.cacheMode ? { cache: options.cacheMode } : undefined
  for (let attempt = 0; attempt < PRECACHE_ATTEMPTS; attempt += 1) {
    try {
      const response = fetchInit
        ? await fetch(url, fetchInit)
        : await fetch(url)
      if (isValidNonNavigateResponse(pathname, response)) {
        await cache.put(url, response)
        return true
      }
    } catch {}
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
        return null
      }
    } catch {}
  }
  return null
}

async function readManifestFromCache(cache) {
  try {
    const cached = await cache.match(ASSET_MANIFEST, MATCH_OPTIONS)
    if (cached && !isHtmlResponse(cached)) return await cached.json()
  } catch {}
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
  } catch {}
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      const isUpgrade = Boolean(self.registration.active)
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
  } else if (event.data?.type === 'CHECK_DUE_RECURRING') {
    event.waitUntil(checkDueRecurringTasks())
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

const MANIFEST_HEX_RE = /^#[0-9a-f]{6}$/i

async function manifestWithQueryColors(response, url) {
  const themeColor = url.searchParams.get('theme_color')?.trim() ?? ''
  const backgroundColor = url.searchParams.get('background_color')?.trim() ?? ''
  const validTheme = MANIFEST_HEX_RE.test(themeColor)
    ? themeColor.toLowerCase()
    : null
  const validBg = MANIFEST_HEX_RE.test(backgroundColor)
    ? backgroundColor.toLowerCase()
    : null
  if (!validTheme && !validBg) return response
  try {
    const manifest = await response.clone().json()
    if (!manifest || typeof manifest !== 'object') return response
    if (validTheme) manifest.theme_color = validTheme
    if (validBg) manifest.background_color = validBg
    return new Response(JSON.stringify(manifest), {
      status: 200,
      headers: {
        'content-type': 'application/manifest+json; charset=utf-8',
      },
    })
  } catch {
    return response
  }
}

async function findCachedFallback(
  cache,
  request,
  fallbackUrl,
  isNavigate,
  pathname,
) {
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
  if (isNavigate) {
    const root = await cache.match('/', MATCH_OPTIONS)
    if (root) return root
  }
  return null
}

async function networkFirst(cache, request, fallbackUrl) {
  const pathname = new URL(request.url).pathname
  const isNavigate = request.mode === 'navigate'
  const cachedFallback = await findCachedFallback(
    cache,
    request,
    fallbackUrl,
    isNavigate,
    pathname,
  )
  if (self.navigator?.onLine === false && cachedFallback) {
    return cachedFallback
  }
  try {
    const response =
      isNavigate && cachedFallback
        ? await fetchWithTimeout(request, undefined, NAVIGATE_NETWORK_TIMEOUT_MS)
        : await fetch(request)
    if (
      response.ok &&
      (isNavigate || isValidNonNavigateResponse(pathname, response))
    ) {
      if (!isNavigate || !IS_STAMPED_BUILD || !cachedFallback) {
        await cache.put(request, response.clone())
      }
      return response
    }
    if (cachedFallback) {
      return cachedFallback
    }
    return response
  } catch (error) {
    if (cachedFallback) return cachedFallback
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

async function cacheFirstHead(cache, request) {
  const pathname = new URL(request.url).pathname
  const cached = await cache.match(request.url, MATCH_OPTIONS)
  if (cached) {
    if (isValidAssetResponse(pathname, cached)) {
      return new Response(null, {
        status: cached.status,
        statusText: cached.statusText,
        headers: cached.headers,
      })
    }
    await cache.delete(request.url, MATCH_OPTIONS)
  }
  return fetch(request)
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET' && request.method !== 'HEAD') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/') || url.pathname === ASSET_MANIFEST) {
    return
  }

  if (request.method === 'HEAD') {
    if (!url.pathname.startsWith('/assets/')) return
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE_NAME)
        return cacheFirstHead(cache, request)
      })(),
    )
    return
  }

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME)
      if (request.mode === 'navigate') {
        return networkFirst(cache, request, '/index.html')
      }
      if (url.pathname.startsWith('/assets/')) {
        return cacheFirst(cache, request)
      }
      if (url.pathname === '/manifest.webmanifest') {
        const response = await networkFirst(
          cache,
          request,
          '/manifest.webmanifest',
        )
        return manifestWithQueryColors(response, url)
      }
      return networkFirst(cache, request)
    })(),
  )
})

let cachedPushMetaDb = null

function openPushMetaDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (cachedPushMetaDb) return cachedPushMetaDb
  const opened = new Promise((resolve) => {
    try {
      const request = indexedDB.open(PUSH_META_DB, 1)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(PUSH_META_STORE)) {
          db.createObjectStore(PUSH_META_STORE)
        }
      }
      request.onsuccess = () => {
        const db = request.result
        db.onversionchange = () => {
          db.close()
          if (cachedPushMetaDb === opened) cachedPushMetaDb = null
        }
        db.onclose = () => {
          if (cachedPushMetaDb === opened) cachedPushMetaDb = null
        }
        resolve(db)
      }
      request.onerror = () => {
        if (cachedPushMetaDb === opened) cachedPushMetaDb = null
        resolve(null)
      }
      request.onblocked = () => {
        if (cachedPushMetaDb === opened) cachedPushMetaDb = null
        resolve(null)
      }
    } catch {
      if (cachedPushMetaDb === opened) cachedPushMetaDb = null
      resolve(null)
    }
  })
  cachedPushMetaDb = opened
  return opened
}

async function readPushMeta(key) {
  const db = await openPushMetaDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PUSH_META_STORE, 'readonly')
      const req = tx.objectStore(PUSH_META_STORE).get(key)
      req.onsuccess = () => resolve(req.result ?? null)
      req.onerror = () => resolve(null)
    } catch {
      cachedPushMetaDb = null
      resolve(null)
    }
  })
}

async function writePushMeta(key, value) {
  const db = await openPushMetaDb()
  if (!db) return
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PUSH_META_STORE, 'readwrite')
      const store = tx.objectStore(PUSH_META_STORE)
      if (value === null || value === undefined) {
        store.delete(key)
      } else {
        store.put(value, key)
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch {
      cachedPushMetaDb = null
      resolve()
    }
  })
}

function pruneNotifiedTags(raw, nowMs) {
  const map = {}
  if (!raw || typeof raw !== 'object') return map
  const entries = Object.entries(raw)
    .filter(
      ([k, ts]) =>
        typeof k === 'string' &&
        typeof ts === 'number' &&
        nowMs - ts <= NOTIFIED_TAG_TTL_MS,
    )
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_NOTIFIED_TAGS)
  for (const [k, ts] of entries) {
    map[k] = ts
  }
  return map
}

async function markTagsNotified(tags, nowMs = Date.now()) {
  if (!Array.isArray(tags) || tags.length === 0) return
  const existing = pruneNotifiedTags(await readPushMeta(NOTIFIED_TAGS_KEY), nowMs)
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.length > 0) {
      existing[tag] = nowMs
    }
  }
  await writePushMeta(NOTIFIED_TAGS_KEY, pruneNotifiedTags(existing, nowMs))
}

function sanitizeNotificationUrl(raw) {
  if (typeof raw !== 'string') return '/#/notifications'
  const trimmed = raw.trim()
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed
  }
  return '/#/notifications'
}

function extractRecurringOccurrenceKey(tag) {
  if (typeof tag !== 'string') return null
  const trimmed = tag.trim()
  if (!trimmed.startsWith('recurring:')) return null
  const idx = trimmed.lastIndexOf(':count:')
  if (idx < 0) return null
  const candidate = trimmed.slice(idx + 1)
  const rest = candidate.slice('count:'.length)
  const at = rest.indexOf('@')
  if (at <= 0 || at >= rest.length - 1) return null
  const countPart = rest.slice(0, at)
  const duePart = rest.slice(at + 1)
  if (!/^\d+$/.test(countPart) || !/^\d+$/.test(duePart)) return null
  return candidate
}

function resolveOccurrenceKey(occurrenceKey, tag) {
  if (
    typeof occurrenceKey === 'string' &&
    occurrenceKey.trim() !== '' &&
    occurrenceKey.trim() !== 'null'
  ) {
    return occurrenceKey.trim()
  }
  return extractRecurringOccurrenceKey(tag)
}

function buildTaskReminderActions(kind, documentId, blockId) {
  if (kind !== RECURRING_TASK_DUE_KIND) return undefined
  const actions = []
  if (
    typeof documentId === 'string' &&
    documentId.trim() !== '' &&
    typeof blockId === 'string' &&
    blockId.trim() !== ''
  ) {
    actions.push({ action: ACTION_COMPLETE, title: 'Complete' })
  }
  actions.push({ action: ACTION_DISMISS, title: 'Dismiss' })
  return actions
}

function buildNotificationOptions(item) {
  const occurrenceKey =
    item.kind === RECURRING_TASK_DUE_KIND
      ? resolveOccurrenceKey(item.occurrence_key, item.tag)
      : null
  const actions = buildTaskReminderActions(
    item.kind,
    item.document_id,
    item.block_id,
  )
  return {
    body: item.body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: item.tag,
    renotify: false,
    ...(actions ? { actions } : {}),
    data: {
      url: item.url,
      id: item.id,
      tag: item.tag,
      kind: item.kind,
      document_id: item.document_id,
      block_id: item.block_id,
      ...(occurrenceKey ? { occurrence_key: occurrenceKey } : {}),
      created_at: item.created_at ?? null,
    },
  }
}

function parsePushPayload(data) {
  if (!data) {
    return {
      id: null,
      kind: 'automation',
      title: 'planrs',
      body: 'You have a new notification.',
      tag: `planrs:${Date.now()}`,
      url: '/#/notifications',
      document_id: null,
      block_id: null,
      occurrence_key: null,
    }
  }
  try {
    const parsed = data.json()
    if (parsed && typeof parsed === 'object') {
      const title =
        typeof parsed.title === 'string' && parsed.title.trim() !== ''
          ? parsed.title.trim()
          : 'planrs'
      const body = typeof parsed.body === 'string' ? parsed.body : ''
      const tag =
        typeof parsed.tag === 'string' && parsed.tag.trim() !== ''
          ? parsed.tag.trim()
          : typeof parsed.id === 'string' && parsed.id.trim() !== ''
            ? parsed.id.trim()
            : `planrs:${Date.now()}`
      const kind = typeof parsed.kind === 'string' ? parsed.kind : 'automation'
      return {
        id: typeof parsed.id === 'string' ? parsed.id : null,
        kind,
        title,
        body,
        tag,
        url: sanitizeNotificationUrl(parsed.url),
        document_id:
          typeof parsed.document_id === 'string' ? parsed.document_id : null,
        block_id: typeof parsed.block_id === 'string' ? parsed.block_id : null,
        occurrence_key:
          kind === RECURRING_TASK_DUE_KIND
            ? resolveOccurrenceKey(parsed.occurrence_key, tag)
            : null,
        created_at:
          typeof parsed.created_at === 'string' ? parsed.created_at : null,
        force_show: parsed.force_show === true || parsed.kind === 'test',
      }
    }
  } catch {}
  try {
    const text = data.text()
    if (typeof text === 'string' && text.trim() !== '') {
      return {
        id: null,
        kind: 'automation',
        title: 'planrs',
        body: text.trim(),
        tag: `planrs:${Date.now()}`,
        url: '/#/notifications',
        document_id: null,
        block_id: null,
        occurrence_key: null,
      }
    }
  } catch {}
  return {
    id: null,
    kind: 'automation',
    title: 'planrs',
    body: 'You have a new notification.',
    tag: `planrs:${Date.now()}`,
    url: '/#/notifications',
    document_id: null,
    block_id: null,
    occurrence_key: null,
  }
}

async function hasVisibleFocusedClient() {
  if (!self.clients || typeof self.clients.matchAll !== 'function') {
    return { focused: false, clients: [] }
  }
  const list = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  })
  const focused = list.some(
    (client) => client.focused === true && client.visibilityState === 'visible',
  )
  return { focused, clients: list }
}

self.addEventListener('push', (event) => {
  event.waitUntil(
    (async () => {
      const payload = parsePushPayload(event.data)
      if (payload.kind !== 'test' && payload.tag) {
        await markTagsNotified([payload.tag]).catch(() => {})
      }
      const { focused, clients } = await hasVisibleFocusedClient()
      if (payload.kind !== 'test') {
        for (const client of clients) {
          if (typeof client.postMessage === 'function') {
            client.postMessage({ type: 'PUSH_RECEIVED', notification: payload })
          }
        }
      }
      if (!focused || payload.force_show) {
        if (typeof self.registration?.showNotification === 'function') {
          await self.registration.showNotification(
            payload.title,
            buildNotificationOptions(payload),
          )
        }
      }
    })(),
  )
})

function extractNotificationReadFallback(notification) {
  const data = notification?.data && typeof notification.data === 'object' ? notification.data : null
  const readStr = (value) =>
    typeof value === 'string' && value.trim() !== '' ? value.trim() : null
  const kind = readStr(data?.kind)
  const title = readStr(notification?.title)
  const body = readStr(notification?.body)
  const documentId = readStr(data?.document_id)
  const blockId = readStr(data?.block_id)
  const createdAt = readStr(data?.created_at)
  if (!kind && !title && !body && !documentId && !blockId && !createdAt) {
    return null
  }
  return {
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    ...(documentId ? { documentId } : {}),
    ...(blockId ? { blockId } : {}),
    ...(createdAt ? { createdAt } : {}),
  }
}

async function recordPendingNotificationRead(id, dedupKey, meta) {
  if (!id && !dedupKey) return
  const existing = await readPushMeta(PENDING_READS_KEY)
  const list = Array.isArray(existing) ? existing.slice(0, 99) : []
  const entryIndex = list.findIndex(
    (entry) =>
      entry &&
      (entry.id ?? null) === (id ?? null) &&
      (entry.dedupKey ?? null) === (dedupKey ?? null),
  )
  const nextEntry = {
    id: id ?? null,
    dedupKey: dedupKey ?? null,
    ...(meta ?? {}),
  }
  if (entryIndex === -1) {
    list.push(nextEntry)
    await writePushMeta(PENDING_READS_KEY, list)
  } else if (meta) {
    list[entryIndex] = { ...list[entryIndex], ...nextEntry }
    await writePushMeta(PENDING_READS_KEY, list)
  }
}

async function removePendingNotificationRead(id, dedupKey) {
  if (!id && !dedupKey) return
  const existing = await readPushMeta(PENDING_READS_KEY)
  if (!Array.isArray(existing) || existing.length === 0) return
  const remaining = existing.filter(
    (entry) =>
      entry &&
      !(
        (id && entry.id === id) ||
        (dedupKey && entry.dedupKey === dedupKey)
      ),
  )
  if (remaining.length !== existing.length) {
    await writePushMeta(
      PENDING_READS_KEY,
      remaining.length > 0 ? remaining : null,
    )
  }
}

async function readPendingTaskCompletions() {
  const raw = await readPushMeta(PENDING_COMPLETIONS_KEY)
  if (!Array.isArray(raw)) return []
  return raw.filter(
    (entry) =>
      entry &&
      typeof entry.documentId === 'string' &&
      entry.documentId.trim() !== '' &&
      typeof entry.taskId === 'string' &&
      entry.taskId.trim() !== '',
  )
}

async function recordPendingTaskCompletion(entry) {
  if (!entry?.documentId || !entry?.taskId) return
  const existing = await readPendingTaskCompletions()
  const filtered = existing.filter(
    (item) =>
      !(
        item.documentId === entry.documentId && item.taskId === entry.taskId
      ),
  )
  filtered.push({
    documentId: entry.documentId,
    taskId: entry.taskId,
    occurrenceKey: entry.occurrenceKey ?? null,
    dedupKey: entry.dedupKey ?? null,
    completedAtMs:
      typeof entry.completedAtMs === 'number' &&
      Number.isFinite(entry.completedAtMs)
        ? entry.completedAtMs
        : Date.now(),
  })
  await writePushMeta(
    PENDING_COMPLETIONS_KEY,
    filtered.slice(-MAX_PENDING_COMPLETIONS),
  )
}

async function removePendingTaskCompletion(documentId, taskId) {
  if (!documentId || !taskId) return
  const existing = await readPendingTaskCompletions()
  if (existing.length === 0) return
  const remaining = existing.filter(
    (item) => !(item.documentId === documentId && item.taskId === taskId),
  )
  if (remaining.length !== existing.length) {
    await writePushMeta(
      PENDING_COMPLETIONS_KEY,
      remaining.length > 0 ? remaining : null,
    )
  }
}

async function registerBackgroundSync(tag) {
  try {
    if (typeof self.registration?.sync?.register === 'function') {
      await self.registration.sync.register(tag)
    }
  } catch {}
}

async function postMessageToClients(message) {
  if (!self.clients || typeof self.clients.matchAll !== 'function') return
  try {
    const list = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    })
    for (const client of list) {
      if (
        typeof client.url === 'string' &&
        new URL(client.url).origin === self.location.origin &&
        typeof client.postMessage === 'function'
      ) {
        client.postMessage(message)
      }
    }
  } catch {}
}

async function markNotificationReadOnServerWithStatus(id, dedupKey, meta) {
  if (!id && !dedupKey) return 'drop'
  const payload = {
    id: id ?? null,
    dedup_key: dedupKey ?? null,
  }
  if (meta?.kind) payload.kind = meta.kind
  if (meta?.title) payload.title = meta.title
  if (meta?.body) payload.body = meta.body
  if (meta?.documentId) payload.document_id = meta.documentId
  if (meta?.blockId) payload.block_id = meta.blockId
  if (meta?.createdAt) payload.created_at = meta.createdAt
  try {
    const response = await fetchWithTimeout(
      MARK_READ_URL,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      VERIFY_TIMEOUT_MS,
    )
    if (response.ok) return 'synced'
    if (await isAcknowledgedUnauthenticated(response)) return 'unauthorized'
    if (await isAcknowledgedClientRejection(response)) return 'drop'
    return 'retry'
  } catch {
    return 'retry'
  }
}

async function markNotificationReadOnServer(id, dedupKey, meta) {
  return (await markNotificationReadOnServerWithStatus(id, dedupKey, meta)) === 'synced'
}

async function completeRecurringTaskOnServer({
  documentId,
  taskId,
  occurrenceKey,
  completedAtMs,
}) {
  if (!documentId || !taskId) return { status: 'drop', json: null }
  const payload = {
    document_id: documentId,
    task_id: taskId,
    completed_at_ms:
      typeof completedAtMs === 'number' && Number.isFinite(completedAtMs)
        ? completedAtMs
        : Date.now(),
  }
  if (typeof occurrenceKey === 'string' && occurrenceKey.trim() !== '') {
    payload.occurrence_key = occurrenceKey.trim()
  }
  try {
    const response = await fetchWithTimeout(
      COMPLETE_RECURRING_URL,
      {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      ACTION_TIMEOUT_MS,
    )
    if (response.ok) {
      let json = null
      try {
        json = await response.json()
      } catch {}
      return { status: 'synced', json }
    }
    if (await isAcknowledgedUnauthenticated(response)) {
      return { status: 'unauthorized', json: null }
    }
    if (await isAcknowledgedClientRejection(response)) {
      return { status: 'drop', json: null }
    }
    return { status: 'retry', json: null }
  } catch {
    return { status: 'retry', json: null }
  }
}

async function applyCompletedTaskToStoredSchedule(documentId, taskId, json) {
  const schedule = await readPushMeta(SCHEDULE_KEY)
  if (!schedule || !Array.isArray(schedule.items)) return
  const nextDueAtMs =
    typeof json?.next_due_at_ms === 'number' && json.next_due_at_ms > 0
      ? json.next_due_at_ms
      : null
  const assignedToUser = json?.assigned_to_user !== false
  let changed = false
  const nextItems = []
  for (const item of schedule.items) {
    if (item && item.docId === documentId && item.taskId === taskId) {
      changed = true
      if (assignedToUser && nextDueAtMs !== null) {
        nextItems.push({
          ...item,
          title:
            typeof json?.title === 'string' && json.title.trim() !== ''
              ? json.title.trim()
              : item.title,
          dueAtMs: nextDueAtMs,
          occurrenceKey:
            typeof json?.occurrence_key === 'string'
              ? json.occurrence_key
              : '',
          dedupKey:
            typeof json?.dedup_key === 'string' && json.dedup_key
              ? json.dedup_key
              : item.dedupKey,
          status:
            typeof json?.status === 'string' && json.status
              ? json.status
              : 'done',
          completedCount:
            typeof json?.completed_count === 'number'
              ? json.completed_count
              : item.completedCount,
        })
      }
    } else if (item) {
      nextItems.push(item)
    }
  }
  if (changed) {
    await writePushMeta(SCHEDULE_KEY, {
      ...schedule,
      updatedAt: Date.now(),
      items: nextItems,
    })
  }
}

async function flushPendingTaskCompletions() {
  const pending = await readPendingTaskCompletions()
  if (pending.length === 0) return true
  const remaining = []
  let hadRetry = false
  for (let i = 0; i < pending.length; i += 1) {
    const entry = pending[i]
    const result = await completeRecurringTaskOnServer(entry)
    if (result.status === 'synced') {
      await applyCompletedTaskToStoredSchedule(
        entry.documentId,
        entry.taskId,
        result.json,
      )
      if (entry.dedupKey) {
        await removePendingNotificationRead(null, entry.dedupKey)
      }
      await postMessageToClients({
        type: 'NOTIFICATION_TASK_COMPLETED',
        documentId: entry.documentId,
        taskId: entry.taskId,
        id: null,
        tag: entry.dedupKey ?? null,
      })
    } else if (result.status === 'unauthorized') {
      await writePushMeta(PENDING_COMPLETIONS_KEY, null)
      await writePushMeta(PENDING_READS_KEY, null)
      await writePushMeta(SCHEDULE_KEY, null)
      await writePushMeta(LAST_SYNC_KEY, null)
      return false
    } else if (result.status === 'retry') {
      hadRetry = true
      remaining.push(...pending.slice(i))
      break
    }
  }
  await writePushMeta(
    PENDING_COMPLETIONS_KEY,
    remaining.length > 0 ? remaining : null,
  )
  return !hadRetry
}

async function flushPendingNotificationReads() {
  const existing = await readPushMeta(PENDING_READS_KEY)
  if (!Array.isArray(existing) || existing.length === 0) return true
  const remaining = []
  let hadRetry = false
  for (let i = 0; i < existing.length; i += 1) {
    const entry = existing[i]
    if (!entry || (!entry.id && !entry.dedupKey)) continue
    const status = await markNotificationReadOnServerWithStatus(
      entry.id ?? null,
      entry.dedupKey ?? null,
      entry,
    )
    if (status === 'unauthorized') {
      await writePushMeta(PENDING_READS_KEY, null)
      return false
    }
    if (status === 'retry') {
      hadRetry = true
      remaining.push(...existing.slice(i))
      break
    }
  }
  await writePushMeta(
    PENDING_READS_KEY,
    remaining.length > 0 ? remaining : null,
  )
  return !hadRetry
}

async function handleDismissNotificationAction(
  notificationId,
  notificationTag,
  isTestNotification,
  fallbackMeta,
) {
  if (isTestNotification) return
  if (notificationTag) {
    await markTagsNotified([notificationTag]).catch(() => {})
  }
  const status = await markNotificationReadOnServerWithStatus(
    notificationId,
    notificationTag,
    fallbackMeta,
  )
  if (status === 'synced' || status === 'drop') {
    await removePendingNotificationRead(notificationId, notificationTag)
    await postMessageToClients({
      type: 'NOTIFICATION_DISMISSED',
      id: notificationId,
      tag: notificationTag,
    })
  } else if (status === 'retry') {
    await recordPendingNotificationRead(
      notificationId,
      notificationTag,
      fallbackMeta,
    )
    await registerBackgroundSync(READ_SYNC_TAG)
    await postMessageToClients({
      type: 'NOTIFICATION_DISMISSED',
      id: notificationId,
      tag: notificationTag,
    })
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification?.close?.()
  const action = typeof event.action === 'string' ? event.action.trim() : ''
  const targetUrl = sanitizeNotificationUrl(event.notification?.data?.url)
  const notificationId =
    typeof event.notification?.data?.id === 'string' &&
    event.notification.data.id.trim() !== ''
      ? event.notification.data.id.trim()
      : null
  const notificationTag =
    typeof event.notification?.data?.tag === 'string' &&
    event.notification.data.tag.trim() !== ''
      ? event.notification.data.tag.trim()
      : typeof event.notification?.tag === 'string' &&
          event.notification.tag.trim() !== ''
        ? event.notification.tag.trim()
        : null
  const isTestNotification =
    event.notification?.data?.kind === 'test' ||
    (!notificationId &&
      typeof notificationTag === 'string' &&
      notificationTag.startsWith('test:'))
  const fallbackMeta = isTestNotification
    ? null
    : extractNotificationReadFallback(event.notification)

  if (action === ACTION_DISMISS) {
    event.waitUntil(
      handleDismissNotificationAction(
        notificationId,
        notificationTag,
        isTestNotification,
        fallbackMeta,
      ),
    )
    return
  }

  if (action === ACTION_COMPLETE) {
    const documentId =
      typeof event.notification?.data?.document_id === 'string' &&
      event.notification.data.document_id.trim() !== ''
        ? event.notification.data.document_id.trim()
        : null
    const blockId =
      typeof event.notification?.data?.block_id === 'string' &&
      event.notification.data.block_id.trim() !== ''
        ? event.notification.data.block_id.trim()
        : null
    const occurrenceKey = resolveOccurrenceKey(
      event.notification?.data?.occurrence_key,
      notificationTag,
    )
    event.waitUntil(
      (async () => {
        if (!documentId || !blockId) {
          await handleDismissNotificationAction(
            notificationId,
            notificationTag,
            isTestNotification,
            fallbackMeta,
          )
          return
        }
        if (notificationTag) {
          await markTagsNotified([notificationTag]).catch(() => {})
        }
        const completedAtMs = Date.now()
        const result = await completeRecurringTaskOnServer({
          documentId,
          taskId: blockId,
          occurrenceKey,
          completedAtMs,
        })
        if (result.status === 'synced') {
          await applyCompletedTaskToStoredSchedule(
            documentId,
            blockId,
            result.json,
          )
          await removePendingTaskCompletion(documentId, blockId)
          await removePendingNotificationRead(notificationId, notificationTag)
          await postMessageToClients({
            type: 'NOTIFICATION_TASK_COMPLETED',
            documentId,
            taskId: blockId,
            id: notificationId,
            tag: notificationTag,
          })
        } else if (result.status === 'retry') {
          await recordPendingTaskCompletion({
            documentId,
            taskId: blockId,
            occurrenceKey,
            dedupKey: notificationTag,
            completedAtMs,
          })
          await registerBackgroundSync(COMPLETE_SYNC_TAG)
          await postMessageToClients({
            type: 'NOTIFICATION_DISMISSED',
            id: notificationId,
            tag: notificationTag,
          })
        } else {
          await removePendingTaskCompletion(documentId, blockId)
        }
      })(),
    )
    return
  }

  event.waitUntil(
    (async () => {
      if (!isTestNotification) {
        await recordPendingNotificationRead(
          notificationId,
          notificationTag,
          fallbackMeta,
        )
      }
      const serverMark = isTestNotification
        ? Promise.resolve(false)
        : markNotificationReadOnServer(
            notificationId,
            notificationTag,
            fallbackMeta,
          )
      const navigate = (async () => {
        if (!self.clients || typeof self.clients.matchAll !== 'function') return
        const list = await self.clients.matchAll({
          type: 'window',
          includeUncontrolled: true,
        })
        for (const client of list) {
          if (
            typeof client.url === 'string' &&
            new URL(client.url).origin === self.location.origin
          ) {
            let focused = true
            if (typeof client.focus === 'function') {
              try {
                await client.focus()
              } catch {
                focused = false
              }
            }
            if (typeof client.postMessage === 'function') {
              client.postMessage({
                type: 'OPEN_NOTIFICATION',
                url: targetUrl,
                id: isTestNotification ? null : notificationId,
                tag: isTestNotification ? null : notificationTag,
              })
            }
            if (focused) return
          }
        }
        if (typeof self.clients.openWindow === 'function') {
          await self.clients.openWindow(targetUrl)
        }
      })()
      await Promise.allSettled([serverMark, navigate])
    })(),
  )
})

async function isAcknowledgedClientRejection(response) {
  if (
    response.status !== 400 &&
    response.status !== 403 &&
    response.status !== 404
  ) {
    return false
  }
  try {
    const parsed = await response.clone().json()
    return parsed?.planrs_error === true && typeof parsed.code === 'string'
  } catch {
    return false
  }
}

async function isAcknowledgedUnauthenticated(response) {
  if (response.status !== 401) return false
  try {
    const parsed = await response.clone().json()
    return (
      parsed?.planrs_error === true &&
      (parsed.code === 'SESSION_EXPIRED' ||
        parsed.code === 'UNAUTHENTICATED')
    )
  } catch {
    return false
  }
}

async function fetchWithTimeout(url, init, timeoutMs) {
  if (typeof AbortController === 'undefined') {
    return fetch(url, init)
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

let inFlightRecurringCheck = null

function checkDueRecurringTasks(nowMs = Date.now()) {
  if (inFlightRecurringCheck) return inFlightRecurringCheck
  const run = runCheckDueRecurringTasks(nowMs).finally(() => {
    if (inFlightRecurringCheck === run) {
      inFlightRecurringCheck = null
    }
  })
  inFlightRecurringCheck = run
  return run
}

async function runCheckDueRecurringTasks(nowMs = Date.now()) {
  const browserOffline =
    typeof self.navigator !== 'undefined' && self.navigator.onLine === false
  if (!browserOffline) {
    await flushPendingTaskCompletions()
    await flushPendingNotificationReads()
  }
  const schedule = await readPushMeta(SCHEDULE_KEY)
  const validItems = Array.isArray(schedule?.items)
    ? schedule.items.filter(
        (item) =>
          item &&
          typeof item.docId === 'string' &&
          typeof item.taskId === 'string' &&
          typeof item.dueAtMs === 'number' &&
          typeof item.dedupKey === 'string',
      )
    : []

  const pendingCompletions = await readPendingTaskCompletions()
  const pendingCompletedKeys = new Set(
    pendingCompletions.map((entry) => `${entry.documentId}:${entry.taskId}`),
  )
  const notified = pruneNotifiedTags(
    await readPushMeta(NOTIFIED_TAGS_KEY),
    nowMs,
  )
  const dueCandidates = validItems.filter(
    (item) =>
      item.dueAtMs <= nowMs &&
      !pendingCompletedKeys.has(`${item.docId}:${item.taskId}`) &&
      !notified[item.dedupKey],
  )
  const storedLastSync = await readPushMeta(LAST_SYNC_KEY)
  const lastSyncMs =
    typeof storedLastSync === 'number'
      ? storedLastSync
      : typeof schedule?.updatedAt === 'number'
        ? schedule.updatedAt
        : 0
  const refreshDue =
    !browserOffline && nowMs - lastSyncMs >= MIN_PERIODIC_REFRESH_MS

  if (dueCandidates.length === 0 && !refreshDue) return

  let verifiedResults = null
  let unreadServerItems = null
  if (!browserOffline) {
    const ordered = [...validItems]
      .sort((left, right) => left.dueAtMs - right.dueAtMs)
      .slice(0, MAX_VERIFY_CANDIDATES)
    try {
      const response = await fetchWithTimeout(
        VERIFY_DUE_URL,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            candidates: ordered.map((item) => ({
              document_id: item.docId,
              task_id: item.taskId,
              occurrence_key: item.occurrenceKey ?? null,
            })),
          }),
        },
        VERIFY_TIMEOUT_MS,
      )
      if (await isAcknowledgedUnauthenticated(response)) {
        await writePushMeta(SCHEDULE_KEY, null)
        await writePushMeta(LAST_SYNC_KEY, null)
        return
      }
      if (response.ok) {
        const json = await response.json()
        if (json && Array.isArray(json.results)) {
          verifiedResults = json.results
        }
        if (json && Array.isArray(json.unread_notifications)) {
          unreadServerItems = json.unread_notifications
        }
        await writePushMeta(LAST_SYNC_KEY, nowMs)
      }
    } catch {}
  }

  const toNotify = []
  const seenNotifyTags = new Set()
  if (verifiedResults !== null) {
    const resultByKey = new Map()
    for (const entry of verifiedResults) {
      if (entry && typeof entry.document_id === 'string' && typeof entry.task_id === 'string') {
        resultByKey.set(`${entry.document_id}:${entry.task_id}`, entry)
      }
    }
    const updatedItems = []
    for (const item of validItems) {
      const key = `${item.docId}:${item.taskId}`
      const verified = resultByKey.get(key)
      if (!verified) {
        updatedItems.push(item)
        continue
      }
      if (verified.due === true) {
        const tag =
          typeof verified.dedup_key === 'string' && verified.dedup_key
            ? verified.dedup_key
            : item.dedupKey
        if (!notified[tag] && !seenNotifyTags.has(tag)) {
          seenNotifyTags.add(tag)
          toNotify.push({
            id: null,
            kind: RECURRING_TASK_DUE_KIND,
            title:
              typeof verified.title === 'string' && verified.title
                ? verified.title
                : RECURRING_REMINDER_TITLE,
            body:
              typeof verified.body === 'string' && verified.body
                ? verified.body
                : formatRecurringDueBody(item.title),
            tag,
            url: sanitizeNotificationUrl(verified.url ?? item.url),
            document_id: item.docId,
            block_id: item.taskId,
            occurrence_key: resolveOccurrenceKey(
              verified.occurrence_key ?? item.occurrenceKey,
              tag,
            ),
            created_at: new Date(
              typeof verified.next_due_at_ms === 'number'
                ? verified.next_due_at_ms
                : item.dueAtMs,
            ).toISOString(),
          })
        }
        updatedItems.push({
          ...item,
          dueAtMs:
            typeof verified.next_due_at_ms === 'number'
              ? verified.next_due_at_ms
              : item.dueAtMs,
          occurrenceKey: verified.occurrence_key ?? item.occurrenceKey,
          dedupKey: tag,
        })
      } else if (typeof verified.next_due_at_ms === 'number') {
        updatedItems.push({
          ...item,
          dueAtMs: verified.next_due_at_ms,
          occurrenceKey: verified.occurrence_key ?? item.occurrenceKey,
          dedupKey: verified.dedup_key ?? item.dedupKey,
        })
      }
    }
    if (schedule && validItems.length > 0) {
      await writePushMeta(SCHEDULE_KEY, {
        ...schedule,
        updatedAt: nowMs,
        items: updatedItems,
      })
    }
    if (Array.isArray(unreadServerItems)) {
      for (const entry of unreadServerItems) {
        if (!entry || typeof entry.title !== 'string') continue
        const tag =
          typeof entry.tag === 'string' && entry.tag
            ? entry.tag
            : typeof entry.id === 'string'
              ? entry.id
              : ''
        if (!tag || notified[tag] || seenNotifyTags.has(tag)) continue
        seenNotifyTags.add(tag)
        const entryKind =
          typeof entry.kind === 'string' ? entry.kind : 'automation'
        toNotify.push({
          id: typeof entry.id === 'string' ? entry.id : null,
          kind: entryKind,
          title: entry.title,
          body: typeof entry.body === 'string' ? entry.body : '',
          tag,
          url: sanitizeNotificationUrl(entry.url),
          document_id:
            typeof entry.document_id === 'string' ? entry.document_id : null,
          block_id: typeof entry.block_id === 'string' ? entry.block_id : null,
          occurrence_key:
            entryKind === RECURRING_TASK_DUE_KIND
              ? resolveOccurrenceKey(entry.occurrence_key, tag)
              : null,
          created_at:
            typeof entry.created_at === 'string' ? entry.created_at : null,
        })
      }
    }
  } else {
    for (const item of dueCandidates) {
      if (seenNotifyTags.has(item.dedupKey)) continue
      seenNotifyTags.add(item.dedupKey)
      toNotify.push({
        id: null,
        kind: RECURRING_TASK_DUE_KIND,
        title: RECURRING_REMINDER_TITLE,
        body: formatRecurringDueBody(item.title),
        tag: item.dedupKey,
        url: sanitizeNotificationUrl(item.url),
        document_id: item.docId,
        block_id: item.taskId,
        occurrence_key: resolveOccurrenceKey(item.occurrenceKey, item.dedupKey),
        created_at: new Date(item.dueAtMs).toISOString(),
      })
    }
  }

  if (toNotify.length === 0) return
  const tags = toNotify.map((item) => item.tag)
  await markTagsNotified(tags, nowMs)
  const { focused } = await hasVisibleFocusedClient()
  if (focused) return
  for (const item of toNotify) {
    if (
      item.tag &&
      typeof self.registration?.getNotifications === 'function'
    ) {
      try {
        const displayed = await self.registration.getNotifications({
          tag: item.tag,
        })
        const alreadyDisplayed = displayed.some(
          (entry) => entry.tag === item.tag || entry.data?.tag === item.tag,
        )
        if (alreadyDisplayed) continue
      } catch {}
    }
    if (typeof self.registration?.showNotification === 'function') {
      await self.registration.showNotification(
        item.title,
        buildNotificationOptions(item),
      )
    }
  }
}

self.addEventListener('sync', (event) => {
  if (event.tag === COMPLETE_SYNC_TAG) {
    event.waitUntil(
      (async () => {
        const flushed = await flushPendingTaskCompletions()
        if (!flushed) {
          throw new Error('Retry pending task completions')
        }
      })(),
    )
  } else if (event.tag === READ_SYNC_TAG) {
    event.waitUntil(
      (async () => {
        const flushed = await flushPendingNotificationReads()
        if (!flushed) {
          throw new Error('Retry pending notification reads')
        }
      })(),
    )
  }
})

self.addEventListener('periodicsync', (event) => {
  if (event.tag === PERIODIC_SYNC_TAG) {
    event.waitUntil(checkDueRecurringTasks())
  }
})

function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4)
  const base64 = (base64String + padding).replaceAll('-', '+').replaceAll('_', '/')
  const raw = atob(base64)
  const bytes = new Uint8Array(raw.length)
  for (let i = 0; i < raw.length; i += 1) {
    bytes[i] = raw.charCodeAt(i)
  }
  return bytes
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    (async () => {
      try {
        let nextSub = event.newSubscription ?? null
        if (!nextSub) {
          const vapidKey = await readPushMeta(VAPID_KEY)
          if (
            typeof vapidKey !== 'string' ||
            !vapidKey ||
            typeof self.registration?.pushManager?.subscribe !== 'function'
          ) {
            return
          }
          nextSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: urlBase64ToUint8Array(vapidKey),
          })
        }
        const json =
          typeof nextSub?.toJSON === 'function' ? nextSub.toJSON() : null
        const oldEndpoint = event.oldSubscription?.endpoint
        if (
          typeof oldEndpoint === 'string' &&
          oldEndpoint &&
          oldEndpoint !== json?.endpoint
        ) {
          await fetch('/api/push/subscriptions', {
            method: 'DELETE',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ endpoint: oldEndpoint }),
          }).catch(() => {})
        }
        if (json?.endpoint && json.keys?.p256dh && json.keys?.auth) {
          await fetch('/api/push/subscriptions', {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              endpoint: json.endpoint,
              p256dh: json.keys.p256dh,
              auth: json.keys.auth,
            }),
          })
        }
      } catch {}
    })(),
  )
})
