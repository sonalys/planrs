import { beforeEach, describe, expect, it } from 'vitest'
import {
  finishWasmDownload,
  resetWasmDownloadForTest,
  subscribeWasmDownload,
  trackWasmDownload,
  type WasmDownload,
} from './wasmDownload'

/*
 * Requirements: FR-LOADING-003–FR-LOADING-006 in LoadingState.spec.md. The
 * app's WASM core is fetched through a response that counts what arrives.
 */

function chunked(chunks: number[][], headers: Record<string, string>): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new Uint8Array(chunk))
      controller.close()
    },
  })
  return new Response(body, { headers })
}

function follow(): WasmDownload[] {
  const seen: WasmDownload[] = []
  subscribeWasmDownload((download) => seen.push(download))
  return seen
}

describe('trackWasmDownload', () => {
  beforeEach(resetWasmDownloadForTest)

  // FR-LOADING-003, FR-LOADING-004
  it('reports what has arrived of the total, chunk by chunk', async () => {
    const seen = follow()
    const tracked = trackWasmDownload(
      chunked(
        [
          [1, 2],
          [3, 4, 5],
        ],
        { 'Content-Length': '5', 'Content-Type': 'application/wasm' },
      ),
    )

    const bytes = new Uint8Array(await tracked.arrayBuffer())

    expect([...bytes]).toEqual([1, 2, 3, 4, 5])
    expect(tracked.status).toBe(200)
    // The loader compiles a stream only when it is served as WASM.
    expect(tracked.headers.get('Content-Type')).toBe('application/wasm')
    expect(seen).toEqual([
      { loaded: 0, total: null, done: false },
      { loaded: 0, total: 5, done: false },
      { loaded: 2, total: 5, done: false },
      { loaded: 5, total: 5, done: false },
    ])
  })

  // FR-LOADING-005
  it('has no total when the server does not state the size', async () => {
    const seen = follow()
    await trackWasmDownload(chunked([[1, 2, 3]], {})).arrayBuffer()

    expect(seen.at(-1)).toEqual({ loaded: 3, total: null, done: false })
  })

  // FR-LOADING-005: the length of a compressed transfer is not the size of
  // the bytes read.
  it('has no total for a compressed transfer', async () => {
    const seen = follow()
    await trackWasmDownload(
      chunked([[1, 2, 3]], { 'Content-Length': '2', 'Content-Encoding': 'br' }),
    ).arrayBuffer()

    expect(seen.map((download) => download.total)).toEqual([null, null, null])
  })

  // FR-LOADING-005
  it('drops a total the download outgrows', async () => {
    const seen = follow()
    await trackWasmDownload(
      chunked([[1], [2, 3]], { 'Content-Length': '2' }),
    ).arrayBuffer()

    expect(seen.slice(-2)).toEqual([
      { loaded: 1, total: 2, done: false },
      { loaded: 3, total: null, done: false },
    ])
  })

  // FR-LOADING-006: the loader names the address of a response that failed.
  it('passes a failed response through', () => {
    const seen = follow()
    const failed = new Response('missing', { status: 404 })

    expect(trackWasmDownload(failed)).toBe(failed)
    expect(seen).toEqual([{ loaded: 0, total: null, done: false }])
  })

  // FR-LOADING-006
  it('says once that the download is over, and stops telling who left', () => {
    const seen = follow()
    const later: WasmDownload[] = []
    const unsubscribe = subscribeWasmDownload((download) => later.push(download))
    unsubscribe()

    finishWasmDownload()
    finishWasmDownload()

    expect(seen).toEqual([
      { loaded: 0, total: null, done: false },
      { loaded: 0, total: null, done: true },
    ])
    expect(later).toEqual([{ loaded: 0, total: null, done: false }])
  })
})
