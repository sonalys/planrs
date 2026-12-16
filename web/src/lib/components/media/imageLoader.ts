import type { DocumentId } from '@/lib/models/ids'
import type { BlobQueueEvent, QueuedImageStatus } from '@/lib/models/page/image'

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
}

const REDACTED_IMAGE_REASON =
  'This image was removed, or you do not have access to it.'

const FIRST_RETRY_MS = 5_000
const LAST_RETRY_MS = 5 * 60_000

export type ImageView =
  | { state: 'idle' }
  | { state: 'loading'; loaded: number; total: number | null }
  | { state: 'shown'; url: string; type: string }
  | { state: 'uploading' }
  | { state: 'offline' }
  | { state: 'redacted' }
  | { state: 'failed' }

export function downloadName(name: string, type: string): string {
  const extension = EXTENSIONS[type.split(';')[0]?.trim().toLowerCase() ?? '']
  if (!extension) return name
  const lower = name.toLowerCase()
  const endings = extension === 'jpg' ? ['.jpg', '.jpeg'] : [`.${extension}`]
  return endings.some((ending) => lower.endsWith(ending))
    ? name
    : `${name}.${extension}`
}

export function imageViewMessage(view: ImageView): string {
  switch (view.state) {
    case 'loading':
      return 'Loading image…'
    case 'uploading':
      return 'This image is still being uploaded.'
    case 'offline':
      return 'This image is not available offline.'
    case 'redacted':
      return REDACTED_IMAGE_REASON
    case 'failed':
      return 'This image could not be loaded.'
    default:
      return ''
  }
}

function retryAfter(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 0
}

function contentLength(response: Response): number | null {
  const length = Number(response.headers.get('Content-Length'))
  return Number.isFinite(length) && length > 0 ? length : null
}

async function readBody(
  response: Response,
  progress: (loaded: number) => void,
): Promise<Blob> {
  const type = response.headers.get('Content-Type') ?? ''
  const reader = response.body?.getReader()
  if (!reader) return response.blob()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let loaded = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    loaded += value.byteLength
    progress(loaded)
  }
  return new Blob(chunks, { type })
}

function scrollRoot(element: Element): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (node.scrollHeight <= node.clientHeight) continue
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node
  }
  return null
}

export function observeNearViewport(
  element: Element,
  onVisible: () => void,
): () => void {
  if (typeof IntersectionObserver !== 'function') {
    onVisible()
    return () => {}
  }
  const observer = new IntersectionObserver(
    (entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      onVisible()
    },
    { root: scrollRoot(element), rootMargin: '100% 0px' },
  )
  observer.observe(element)
  return () => observer.disconnect()
}

interface ImageLoaderCallbacks {
  getBlob: () => DocumentId | null
  isNetworkOnline: () => boolean
  blobUrl: (id: DocumentId) => string
  readQueuedImage: () => ((id: DocumentId) => Promise<Blob | null>) | undefined

  readOfflineOwnedBlob?: () =>
    | ((id: DocumentId) => Promise<Blob | null>)
    | undefined
  queuedImageStatus: () =>
    | ((id: DocumentId) => QueuedImageStatus | null)
    | undefined
  onBlobDownloaded?: () => ((id: DocumentId, data: Blob) => void) | undefined
  restoreMissingBlob?: () => ((id: DocumentId) => Promise<boolean>) | undefined
  rememberShownImage: (blob: string, data: Blob) => () => void
  getView: () => ImageView
  setView: (view: ImageView) => void
  getQueued: () => QueuedImageStatus | null
  setQueued: (status: QueuedImageStatus | null) => void
  isStarted: () => boolean
  hasFocus: () => boolean
  restoreFocus: () => Promise<void>
}

interface ImageLoader {
  activateBlob: (id: DocumentId | null) => void
  deferBlob: (id: DocumentId | null) => void
  stop: () => void
  revoke: () => void
  undrawable: (url: string) => void
  retryNow: () => void
  reconnect: () => void
  handleQueueEvent: (event: BlobQueueEvent) => void
}

export function createImageLoader(
  callbacks: ImageLoaderCallbacks,
): ImageLoader {
  let shownBlob: string | null = null
  let objectUrl: string | null = null

  let forgetShown: (() => void) | null = null
  let controller: AbortController | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelay = FIRST_RETRY_MS

  let loadToken = 0

  let loading: number | null = null

  function offline(): boolean {
    return (
      !callbacks.isNetworkOnline() ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    )
  }

  function stop(): void {
    loadToken += 1
    loading = null
    controller?.abort()
    controller = null
    if (retryTimer !== null) clearTimeout(retryTimer)
    retryTimer = null
  }

  function revoke(): void {
    if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    objectUrl = null
    forgetShown?.()
    forgetShown = null
  }

  function retryLater(atLeast = 0): void {
    if (retryTimer !== null) clearTimeout(retryTimer)
    const delay = Math.max(atLeast, retryDelay)
    retryDelay = Math.min(retryDelay * 2, LAST_RETRY_MS)
    retryTimer = setTimeout(() => {
      retryTimer = null
      void load()
    }, delay)
  }

  function failed(): void {
    const hadFocus =
      callbacks.getView().state === 'shown' && callbacks.hasFocus()
    callbacks.setView({ state: 'failed' })
    retryLater()
    if (hadFocus) void callbacks.restoreFocus()
  }

  function unreachable(): void {
    if (offline()) callbacks.setView({ state: 'offline' })
    else failed()
  }

  async function show(data: Blob): Promise<void> {
    let url: string
    try {
      url = URL.createObjectURL(data)
    } catch {
      failed()
      return
    }
    const hadFocus = callbacks.hasFocus()
    revoke()
    objectUrl = url
    if (shownBlob) forgetShown = callbacks.rememberShownImage(shownBlob, data)
    callbacks.setView({ state: 'shown', url, type: data.type })
    retryDelay = FIRST_RETRY_MS
    if (!hadFocus) return
    await callbacks.restoreFocus()
  }

  async function load(): Promise<void> {
    stop()
    const token = loadToken
    loading = token
    try {
      await loadImage(token)
    } finally {
      if (loading === token) loading = null
    }
  }

  async function loadImage(token: number): Promise<void> {
    const id = callbacks.getBlob()
    if (!id) {
      callbacks.setView({ state: 'redacted' })
      return
    }
    const readQueued = callbacks.readQueuedImage()
    const local = readQueued ? await readQueued(id).catch(() => null) : null
    if (token !== loadToken) return
    if (local) {
      callbacks.setQueued(callbacks.queuedImageStatus()?.(id) ?? null)
      await show(local)
      return
    }
    callbacks.setQueued(null)
    if (offline()) {
      const readOwned = callbacks.readOfflineOwnedBlob?.()
      const owned = readOwned ? await readOwned(id).catch(() => null) : null
      if (token !== loadToken) return
      if (owned) {
        await show(owned)
        return
      }
      callbacks.setView({ state: 'offline' })
      return
    }
    const abort = new AbortController()
    controller = abort
    if (callbacks.getView().state !== 'redacted') {
      callbacks.setView({ state: 'loading', loaded: 0, total: null })
    }
    let response: Response
    try {
      response = await fetch(callbacks.blobUrl(id), {
        credentials: 'include',
        signal: abort.signal,
      })
    } catch {
      if (token === loadToken) unreachable()
      return
    }
    if (token !== loadToken) return
    if (response.status === 409) {
      callbacks.setView({ state: 'uploading' })
      retryLater(retryAfter(response))
      return
    }
    if (response.status === 404) {
      const restore = callbacks.restoreMissingBlob?.()
      if (restore) {
        const restored = await restore(id).catch(() => false)
        if (token !== loadToken) return
        if (restored) {
          retryNow()
          return
        }
      }
      callbacks.setView({ state: 'redacted' })
      retryLater()
      return
    }
    if (!response.ok) {
      failed()
      return
    }
    const total = contentLength(response)
    callbacks.setView({ state: 'loading', loaded: 0, total })
    let data: Blob
    try {
      data = await readBody(response, (loaded) => {
        if (token === loadToken) {
          callbacks.setView({ state: 'loading', loaded, total })
        }
      })
    } catch {
      if (token === loadToken) unreachable()
      return
    }
    if (token !== loadToken) return
    callbacks.onBlobDownloaded?.()?.(id, data)
    await show(data)
  }

  function undrawable(url: string): void {
    const view = callbacks.getView()
    if (view.state !== 'shown' || view.url !== url) return
    forgetShown?.()
    forgetShown = null
    failed()
  }

  function retryNow(): void {
    retryDelay = FIRST_RETRY_MS
    void load()
  }
  function reconnect(): void {
    if (
      !callbacks.isStarted() ||
      callbacks.getBlob() === null ||
      loading !== null
    ) {
      return
    }
    const state = callbacks.getView().state
    if (
      state === 'offline' ||
      state === 'failed' ||
      state === 'uploading' ||
      state === 'redacted'
    ) {
      retryNow()
    }
  }

  function deferBlob(id: DocumentId | null): void {
    stop()
    if (id !== shownBlob) {
      shownBlob = id
      revoke()
      callbacks.setQueued(null)
      callbacks.setView({ state: 'idle' })
      retryDelay = FIRST_RETRY_MS
      return
    }
    if (callbacks.getView().state === 'loading') {
      callbacks.setView({ state: 'idle' })
    }
  }

  function activateBlob(id: DocumentId | null): void {
    if (id === shownBlob && callbacks.getView().state === 'shown') {
      return
    }
    if (id !== shownBlob) {
      shownBlob = id
      revoke()
      callbacks.setQueued(null)
      callbacks.setView({ state: 'idle' })
      retryDelay = FIRST_RETRY_MS
    }
    void load()
  }

  function handleQueueEvent(event: BlobQueueEvent): void {
    if (event === 'sent') {
      callbacks.setQueued(null)
      if (callbacks.isStarted() && callbacks.getView().state !== 'shown') {
        retryNow()
      }
    } else if (event === 'dropped') {
      callbacks.setQueued(null)
      if (callbacks.isStarted()) retryNow()
    } else if (callbacks.getQueued() !== null) {
      callbacks.setQueued(event)
    }
  }

  return {
    activateBlob,
    deferBlob,
    stop,
    revoke,
    undrawable,
    retryNow,
    reconnect,
    handleQueueEvent,
  }
}
