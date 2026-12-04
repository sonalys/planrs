import { render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { beforeEach, describe, expect, it } from 'vitest'
import {
  finishWasmDownload,
  resetWasmDownloadForTest,
  trackWasmDownload,
} from '@/lib/api/wasmDownload'
import StartupSplash from './StartupSplash.svelte'

/*
 * Requirements: FR-LOADING-003–FR-LOADING-006 in LoadingState.spec.md. The
 * startup screen shows the app download as a bar with the downloaded and
 * total sizes, then the workspace loading.
 */

const MB = 1024 * 1024

/** A download of `total` bytes whose chunks arrive when `push` is called. */
function startDownload(headers: Record<string, string>) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started
    },
  })
  const reader = trackWasmDownload(new Response(body, { headers })).body!.getReader()
  return {
    async push(bytes: number): Promise<void> {
      controller.enqueue(new Uint8Array(bytes))
      await reader.read()
      await tick()
    },
  }
}

function bar(): HTMLProgressElement {
  return screen.getByRole('progressbar', { name: 'Downloading planrs…' })
}

describe('StartupSplash', () => {
  beforeEach(resetWasmDownloadForTest)

  // FR-LOADING-003, FR-LOADING-004
  it('shows a bar with the downloaded and total sizes as the app arrives', async () => {
    const download = startDownload({ 'Content-Length': String(4 * MB) })
    render(StartupSplash)
    await tick()

    expect(bar().max).toBe(4 * MB)
    expect(bar().value).toBe(0)
    expect(screen.getByText('0 B of 4 MB')).toBeInTheDocument()

    await download.push(1.5 * MB)

    expect(bar().value).toBe(1.5 * MB)
    expect(screen.getByText('1.5 MB of 4 MB')).toBeInTheDocument()
  })

  // FR-LOADING-005
  it('shows the downloaded size alone on an indeterminate bar without a total', async () => {
    const download = startDownload({})
    render(StartupSplash)
    await tick()

    expect(bar().hasAttribute('value')).toBe(false)

    await download.push(2 * MB)

    expect(bar().hasAttribute('value')).toBe(false)
    expect(screen.getByText('2 MB downloaded')).toBeInTheDocument()
  })

  // FR-LOADING-006
  it('shows the workspace loading once the download is over', async () => {
    const download = startDownload({ 'Content-Length': String(MB) })
    render(StartupSplash)
    await download.push(MB)

    finishWasmDownload()
    await tick()

    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByText('Loading your workspace…')).toBeInTheDocument()
  })
})
