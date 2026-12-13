import type { DocumentId } from '@/lib/models/ids'
import type {
  BlobQueueEvent,
  QueuedImageStatus,
} from '@/lib/models/page/image'

/** FR-IMAGE-041: the file extension of each image media type. */
const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
}

/** FR-IMAGE-040: the wording of a reference the member cannot read. */
const REDACTED_IMAGE_REASON =
  'This image was removed, or you do not have access to it.'

/** The first wait before trying again, doubled up to the last. */
const FIRST_RETRY_MS = 5_000
const LAST_RETRY_MS = 5 * 60_000

/**
 * What the block shows (FR-IMAGE-036–FR-IMAGE-040): nothing asked yet,
 * the bytes arriving, the image, or why it is not shown.
 */
export type ImageView =
  | { state: 'idle' }
  | { state: 'loading'; loaded: number; total: number | null }
  | { state: 'shown'; url: string; type: string }
  | { state: 'uploading' }
  | { state: 'offline' }
  | { state: 'redacted' }
  | { state: 'failed' }

/**
 * FR-IMAGE-041: the name a downloaded image is saved under: its text
 * alternative and the extension of the bytes' media type, or the text
 * alternative alone for a type without one. A name that already ends with
 * the extension keeps it once.
 */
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

/** FR-BLOB-024: how long the server asks to wait, in milliseconds. */
function retryAfter(response: Response): number {
  const seconds = Number(response.headers.get('Retry-After'))
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1_000 : 0
}

function contentLength(response: Response): number | null {
  const length = Number(response.headers.get('Content-Length'))
  return Number.isFinite(length) && length > 0 ? length : null
}

/** Read the body, saying how much has arrived (FR-IMAGE-036). */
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

/**
 * The box that scrolls the block, where "near the screen" is measured: an
 * ancestor that scrolls vertically now, or else the viewport. A box that
 * only may scroll would make "a screen" its own small height.
 */
function scrollRoot(element: Element): Element | null {
  for (let node = element.parentElement; node; node = node.parentElement) {
    if (node.scrollHeight <= node.clientHeight) continue
    if (/auto|scroll/.test(getComputedStyle(node).overflowY)) return node
  }
  return null
}

/**
 * FR-IMAGE-036: observe when a deferred image comes within one viewport of
 * being shown, invoking `onVisible` once.
 */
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
  /**
   * FR-IMAGE-069, DR-0110: read locally cached bytes while offline strictly
   * when `WorkspaceCore` verifies the confirmed device owner uploaded `id`.
   */
  readOfflineOwnedBlob?: () =>
    | ((id: DocumentId) => Promise<Blob | null>)
    | undefined
  queuedImageStatus: () =>
    | ((id: DocumentId) => QueuedImageStatus | null)
    | undefined
  onBlobDownloaded?: () => ((id: DocumentId, data: Blob) => void) | undefined
  restoreMissingBlob?: () =>
    | ((id: DocumentId) => Promise<boolean>)
    | undefined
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
  /** Takes the shown bytes back out of the registry a copy reads. */
  let forgetShown: (() => void) | null = null
  let controller: AbortController | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let retryDelay = FIRST_RETRY_MS
  /** Bumped by every load and stop; an older load's answer is ignored. */
  let loadToken = 0
  /** The load under way, until it settles or is stopped. */
  let loading: number | null = null

  function offline(): boolean {
    return (
      !callbacks.isNetworkOnline() ||
      (typeof navigator !== 'undefined' && navigator.onLine === false)
    )
  }

  /** Abandon the load under way and the retry waiting. */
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

  /** FR-IMAGE-037, FR-IMAGE-040: try again at growing intervals. */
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
    callbacks.setView({ state: 'failed' })
    retryLater()
  }

  /** No answer: offline (FR-IMAGE-039), or a dropped connection (FR-IMAGE-040). */
  function unreachable(): void {
    if (offline()) callbacks.setView({ state: 'offline' })
    else failed()
  }

  /** Show the bytes through an object URL, keeping focus on the block. */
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
    // FR-IMAGE-025: a copy takes these bytes, not a new download.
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
      // FR-IMAGE-012: not a blob id; nothing to ask, now or later.
      callbacks.setView({ state: 'redacted' })
      return
    }
    // FR-IMAGE-031, FR-IMAGE-038: an image queued here shows from the device.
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
    // A redacted image asked again keeps saying so until bytes arrive.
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
      // FR-IMAGE-037: still being uploaded from another device.
      callbacks.setView({ state: 'uploading' })
      retryLater(retryAfter(response))
      return
    }
    if (response.status === 404) {
      // FR-IMAGE-065: if the server cleaned up this blob while the device
      // still holds its bytes, attempt a one-shot restore for a writable page.
      const restore = callbacks.restoreMissingBlob?.()
      if (restore) {
        const restored = await restore(id).catch(() => false)
        if (token !== loadToken) return
        if (restored) {
          retryNow()
          return
        }
      }
      // FR-IMAGE-040: removed, or not readable; it looks the same. Access
      // can arrive later (FR-IMAGE-022): ask again at growing intervals.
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
    // FR-IMAGE-061: keep a local hash-deduplicated copy of downloaded bytes.
    callbacks.onBlobDownloaded?.()?.(id, data)
    await show(data)
  }

  /** The image the bytes made cannot be drawn. */
  function undrawable(url: string): void {
    const view = callbacks.getView()
    if (view.state !== 'shown' || view.url !== url) return
    // Bytes that draw nothing are not an image to copy.
    forgetShown?.()
    forgetShown = null
    failed()
  }

  /** The connection coming back, and the queue dropping the device's copy. */
  function retryNow(): void {
    retryDelay = FIRST_RETRY_MS
    void load()
  }

  // FR-IMAGE-039, FR-IMAGE-040: back online, try what could not be loaded.
  // The app and the browser both say so; a load already under way for one
  // of them is not started over for the other.
  function reconnect(): void {
    if (!callbacks.isStarted() || callbacks.getBlob() === null || loading !== null) {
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

  function activateBlob(id: DocumentId | null): void {
    if (id !== shownBlob) {
      // Another image: its own box, from nothing.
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
      // FR-IMAGE-065: a blob restored or uploaded while this block showed
      // redacted/uploading/failed loads immediately without waiting for retry.
      if (callbacks.isStarted() && callbacks.getView().state !== 'shown') {
        retryNow()
      }
    } else if (event === 'dropped') {
      // The device's copy is gone without reaching the server (refused,
      // FR-IMAGE-032): show what the server has, not the bytes it lacks.
      callbacks.setQueued(null)
      if (callbacks.isStarted()) retryNow()
    } else if (callbacks.getQueued() !== null) {
      callbacks.setQueued(event)
    }
  }

  return {
    activateBlob,
    stop,
    revoke,
    undrawable,
    retryNow,
    reconnect,
    handleQueueEvent,
  }
}
