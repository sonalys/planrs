import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  installGeckoViewportRepaint,
  isMobileGeckoBrowser,
} from './geckoViewportRepaint'

interface MockVisualViewport extends EventTarget {
  width: number
  height: number
}

function createMockVisualViewport(
  width: number,
  height: number,
): MockVisualViewport {
  const target = new EventTarget() as MockVisualViewport
  target.width = width
  target.height = height
  return target
}

describe('geckoViewportRepaint', () => {
  const originalVisualViewport = window.visualViewport
  const originalRaf = window.requestAnimationFrame
  const originalCancelRaf = window.cancelAnimationFrame

  afterEach(() => {
    vi.useRealTimers()
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: originalVisualViewport,
    })
    window.requestAnimationFrame = originalRaf
    window.cancelAnimationFrame = originalCancelRaf
    document.body.innerHTML = ''
  })

  it('detects mobile Gecko browsers without matching desktop Firefox or Chromium', () => {
    expect(
      isMobileGeckoBrowser(
        'Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0',
        true,
      ),
    ).toBe(true)
    expect(
      isMobileGeckoBrowser(
        'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
        true,
      ),
    ).toBe(true)
    expect(
      isMobileGeckoBrowser(
        'Mozilla/5.0 (X11; Linux x86_64; rv:136.0) Gecko/20100101 Firefox/136.0',
        false,
      ),
    ).toBe(false)
    expect(
      isMobileGeckoBrowser(
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Mobile Safari/537.36',
        true,
      ),
    ).toBe(false)
  })

  it('invalidates and restores main and backdrop paint styles when viewport retracts on mobile Gecko', () => {
    vi.useFakeTimers()
    const viewport = createMockVisualViewport(390, 864)
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: viewport,
    })

    const frames = new Map<number, FrameRequestCallback>()
    let nextId = 1
    window.requestAnimationFrame = (cb) => {
      const id = nextId++
      frames.set(id, cb)
      return id
    }
    window.cancelAnimationFrame = (id) => {
      frames.delete(id)
    }
    const flushFrame = () => {
      const batch = Array.from(frames.entries())
      frames.clear()
      for (const [, cb] of batch) cb(performance.now())
    }

    document.body.innerHTML = `
      <div class="app-shell">
        <div class="main-backdrop" aria-hidden="true"></div>
        <main class="main"></main>
      </div>
    `
    const main = document.querySelector<HTMLElement>('.app-shell > .main')!
    const backdrop = document.querySelector<HTMLElement>(
      '.app-shell > .main-backdrop',
    )!

    const stop = installGeckoViewportRepaint({
      userAgent:
        'Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0',
      coarsePointer: true,
      settleDelayMs: 240,
    })

    viewport.height = 480
    viewport.dispatchEvent(new Event('resize'))
    expect(frames.size).toBe(0)

    viewport.height = 864
    viewport.dispatchEvent(new Event('resize'))
    expect(frames.size).toBe(1)

    flushFrame()
    expect(main.style.backgroundColor).toBe('rgba(0, 0, 0, 0.004)')
    expect(backdrop.style.opacity).toBe('0.999')
    expect(frames.size).toBe(1)

    flushFrame()
    expect(main.style.backgroundColor).toBe('')
    expect(backdrop.style.opacity).toBe('')

    vi.advanceTimersByTime(240)
    expect(frames.size).toBe(1)
    flushFrame()
    expect(main.style.backgroundColor).toBe('rgba(0, 0, 0, 0.004)')
    expect(backdrop.style.opacity).toBe('0.999')

    stop()
    expect(main.style.backgroundColor).toBe('')
    expect(backdrop.style.opacity).toBe('')
    expect(frames.size).toBe(0)
  })

  it('does not attach listeners on non-Gecko mobile browsers', () => {
    const viewport = createMockVisualViewport(390, 864)
    const addSpy = vi.spyOn(viewport, 'addEventListener')
    Object.defineProperty(window, 'visualViewport', {
      configurable: true,
      value: viewport,
    })

    const stop = installGeckoViewportRepaint({
      userAgent:
        'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/144.0.0.0 Mobile Safari/537.36',
      coarsePointer: true,
    })
    expect(addSpy).not.toHaveBeenCalled()
    stop()
  })
})
