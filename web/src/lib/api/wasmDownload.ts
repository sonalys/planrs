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
 * A response with the same status, headers, and bytes, that reports how much
 * of its body has been read. It stays a stream, so the module compiles while
 * it downloads. A response that failed or has no readable body is returned
 * as it is, with its address for the error message.
 */
export function trackWasmDownload(response: Response): Response {
  if (!response.ok || !response.body) return response
  const total = bodySize(response)
  let loaded = 0
  publish({ loaded, total, done: false })
  const counted = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        loaded += chunk.byteLength
        // A size the body outgrew was wrong; stop showing it.
        const known = current.total !== null && loaded <= current.total
        publish({ loaded, total: known ? current.total : null, done: false })
        controller.enqueue(chunk)
      },
    }),
  )
  return new Response(counted, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/** Test seam: forget the download, as before the app started. */
export function resetWasmDownloadForTest(): void {
  current = { loaded: 0, total: null, done: false }
  listeners.clear()
}
