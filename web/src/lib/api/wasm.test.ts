import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WasmDownload } from './wasmDownload'

/*
 * Requirements: FR-LOADING-003–FR-LOADING-006 in LoadingState.spec.md.
 * `initWasm` fetches the module through the download counter and ends the
 * download whether the module loaded or not.
 */

async function freshModules() {
  vi.resetModules()
  const wasm = await import('./wasm')
  const { subscribeWasmDownload } = await import('./wasmDownload')
  const seen: WasmDownload[] = []
  subscribeWasmDownload((download) => seen.push(download))
  return { wasm, seen }
}

describe('initWasm', () => {
  afterEach(() => vi.unstubAllGlobals())

  // FR-LOADING-003, FR-LOADING-006
  it('counts the module as it loads it, then ends the download', async () => {
    const { wasm, seen } = await freshModules()

    await wasm.initWasm()

    expect(wasm.isWasmLoaded()).toBe(true)
    expect(seen.at(-1)?.done).toBe(true)
    expect(seen.at(-1)?.loaded).toBeGreaterThan(0)
  })

  // FR-LOADING-006
  it('ends the download when the server refuses the module', async () => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(new Response('missing', { status: 404 })),
    )
    const { wasm, seen } = await freshModules()

    await expect(wasm.initWasm()).rejects.toThrow(/failed to fetch Wasm: 404/)

    expect(seen.at(-1)).toEqual({ loaded: 0, total: null, done: true })
  })

  // FR-LOADING-006
  it('ends the download when the network fails', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('offline')))
    const { wasm, seen } = await freshModules()

    await expect(wasm.initWasm()).rejects.toThrow('offline')

    expect(seen.at(-1)).toEqual({ loaded: 0, total: null, done: true })
  })
})
