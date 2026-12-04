/**
 * FR-LOADING-003–FR-LOADING-007: how much of the app's WASM core has arrived
 * while it downloads at startup.
 */
export type WasmDownload = {
  /** Bytes of the module that have arrived. */
  loaded: number
  /** The module's size in bytes; null while the server has not said it. */
  total: number | null
  /** The download is over: the module arrived, or it failed. */
  done: boolean
}

type Listener = (download: WasmDownload) => void

let current: WasmDownload = { loaded: 0, total: null, done: false }
const listeners = new Set<Listener>()

function publish(next: WasmDownload): void {
  // Once over, the download stays over: the copy being counted may still be
  // read after the loader has finished or failed.
  if (current.done) return
  current = next
  for (const listener of listeners) listener(next)
}

/**
 * Follow the download; the listener is called at once with what has arrived
 * so far, then on every change. Returns the unsubscribe.
 */
export function subscribeWasmDownload(listener: Listener): () => void {
  listeners.add(listener)
  listener(current)
  return () => {
    listeners.delete(listener)
  }
}

/** The download is over, whether the module arrived or not. */
export function finishWasmDownload(): void {
  if (!current.done) publish({ ...current, done: true })
}

/**
 * The size the body will have once read, or null when the response does not
 * say. `Content-Length` counts the bytes sent, so it says nothing about a
 * body the server compressed: the bytes read are the decompressed ones.
 */
function bodySize(response: Response): number | null {
  const encoding = response.headers.get('Content-Encoding')
  if (encoding && encoding.toLowerCase() !== 'identity') return null
  const length = Number(response.headers.get('Content-Length'))
  return Number.isFinite(length) && length > 0 ? length : null
}

/**
 * Counts a copy of the response's body as it arrives and returns the
 * response itself, so the loader compiles the stream the browser gave it
 * (with its address and its compiled-code cache). A response that failed or
 * has no readable body is not counted. The returned promise settles when the
 * copy has been read; the loader does not wait for it.
 */
export function trackWasmDownload(response: Response): {
  response: Response
  counted: Promise<void>
} {
  if (!response.ok || !response.body) {
    return { response, counted: Promise.resolve() }
  }
  let total = bodySize(response)
  publish({ loaded: 0, total, done: false })
  const reader = response.clone().body?.getReader()
  const counted = (async () => {
    if (!reader) return
    let loaded = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      loaded += value.byteLength
      // A size the body outgrew was wrong; stop showing it.
      if (total !== null && loaded > total) total = null
      publish({ loaded, total, done: false })
    }
    // A download that breaks off fails the loader, which reports it.
  })().catch(() => {})
  return { response, counted }
}

/** Test seam: forget the download, as before the app started. */
export function resetWasmDownloadForTest(): void {
  current = { loaded: 0, total: null, done: false }
  listeners.clear()
}
