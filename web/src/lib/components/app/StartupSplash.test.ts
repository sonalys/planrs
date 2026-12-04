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
 * Requirements: FR-LOADING-003–FR-LOADING-007 in LoadingState.spec.md. The
 * startup screen shows the app download as a bar with the downloaded and
 * total sizes and the percentage, then the workspace loading.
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
  const tracked = trackWasmDownload(new Response(body, { headers })).body
  if (!tracked) throw new Error('the tracked response has no body')
  const reader = tracked.getReader()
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

  // FR-LOADING-003, FR-LOADING-004, FR-LOADING-007
  it('shows a bar with the downloaded and total sizes and the percentage as the app arrives', async () => {
    const download = startDownload({ 'Content-Length': String(4 * MB) })
    render(StartupSplash)
    await tick()

    expect(bar().max).toBe(4 * MB)
    expect(bar().value).toBe(0)
    expect(screen.getByText('0 B of 4 MB · 0%')).toBeInTheDocument()

    await download.push(1.5 * MB)

    expect(bar().value).toBe(1.5 * MB)
    expect(screen.getByText('1.5 MB of 4 MB · 37%')).toBeInTheDocument()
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
    // FR-LOADING-007: no percentage of an unknown size.
    expect(document.body.textContent).not.toContain('%')
  })

  // FR-LOADING-006
  it('shows the workspace loading once the download is over', async () => {
    const download = startDownload({ 'Content-Length': String(MB) })
    render(StartupSplash)
    await download.push(MB - 1)
    // FR-LOADING-007: rounded down, so 100% is the whole of it.
    expect(screen.getByText(/· 99%$/)).toBeInTheDocument()
    await download.push(1)
    expect(screen.getByText('1 MB of 1 MB · 100%')).toBeInTheDocument()

    finishWasmDownload()
    await tick()

    expect(screen.queryByRole('progressbar')).toBeNull()
    expect(screen.getByText('Loading your workspace…')).toBeInTheDocument()
  })
})
