import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachOverlayHistory,
  handleOverlayPopState,
  pushHistoryRoute,
  replaceHistoryRoute,
} from '@/lib/navigation/overlayHistory'
import {
  handleWindowResize,
  layoutState,
  noteContentsState,
  setContentsOpen,
  setMobileSidebarOpen,
  toggleMobileSidebar,
} from './layout.svelte'

function mockMobileViewport(matches: boolean): void {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: query === '(max-width: 860px)' ? matches : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  })
}

async function waitForPopState(
  action: () => void,
  onPop?: (event: PopStateEvent) => void,
): Promise<PopStateEvent> {
  return new Promise((resolve) => {
    const listener = (event: PopStateEvent) => {
      window.removeEventListener('popstate', listener)
      onPop?.(event)
      resolve(event)
    }
    window.addEventListener('popstate', listener)
    action()
  })
}

let detachOverlayHistory: (() => void) | null = null

beforeEach(() => {
  detachOverlayHistory = attachOverlayHistory()
})

afterEach(() => {
  handleOverlayPopState(new PopStateEvent('popstate', { state: null }))
  detachOverlayHistory?.()
  detachOverlayHistory = null
  layoutState.mobileSidebarOpen = false
  layoutState.tocOpen = false
  layoutState.tocAvailable = false
  vi.restoreAllMocks()
  Reflect.deleteProperty(window, 'matchMedia')
  window.history.replaceState(null, '', '#/')
})

describe('noteContentsState', () => {
  it('closes the sidebar drawer when the contents opens', () => {
    layoutState.mobileSidebarOpen = true

    noteContentsState({ open: true, available: true })

    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(layoutState.tocOpen).toBe(true)
    expect(layoutState.tocAvailable).toBe(true)
  })

  it('leaves the sidebar alone while the contents only stays open or closes', () => {
    noteContentsState({ open: true, available: true })
    layoutState.mobileSidebarOpen = true

    noteContentsState({ open: true, available: true })
    expect(layoutState.mobileSidebarOpen).toBe(true)

    noteContentsState({ open: false, available: true })
    expect(layoutState.mobileSidebarOpen).toBe(true)
    expect(layoutState.tocOpen).toBe(false)
  })
})

describe('mobile sidebar history', () => {
  it('pushes a history entry on mobile open and closes on back without popping again', async () => {
    mockMobileViewport(true)
    window.history.replaceState({ keep: 'yes' }, '', '#/p/one')
    const initialLength = window.history.length
    const backSpy = vi.spyOn(window.history, 'back')

    toggleMobileSidebar()

    expect(layoutState.mobileSidebarOpen).toBe(true)
    expect(window.history.length).toBe(initialLength + 1)
    expect(window.location.hash).toBe('#/p/one')
    expect(window.history.state).toMatchObject({
      keep: 'yes',
      planrsOverlays: [expect.any(Number)],
    })

    await waitForPopState(
      () => window.history.back(),
      (event) => handleOverlayPopState(event),
    )

    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(window.location.hash).toBe('#/p/one')
    expect(window.history.state).toEqual({ keep: 'yes' })
    expect(backSpy).toHaveBeenCalledTimes(1)

    setMobileSidebarOpen(false)
    expect(backSpy).toHaveBeenCalledTimes(1)
  })

  it('does not push history when opened on desktop viewports', () => {
    mockMobileViewport(false)
    const pushSpy = vi.spyOn(window.history, 'pushState')

    setMobileSidebarOpen(true)

    expect(layoutState.mobileSidebarOpen).toBe(true)
    expect(pushSpy).not.toHaveBeenCalled()
  })

  it('does not reopen when navigating forward onto a stale sidebar history entry', async () => {
    mockMobileViewport(true)
    window.history.replaceState(null, '', '#/p/one')
    setMobileSidebarOpen(true)

    await waitForPopState(
      () => window.history.back(),
      (event) => handleOverlayPopState(event),
    )
    expect(layoutState.mobileSidebarOpen).toBe(false)

    await waitForPopState(
      () => window.history.forward(),
      (event) => handleOverlayPopState(event),
    )
    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(window.history.state).toMatchObject({
      planrsOverlays: [expect.any(Number)],
    })
  })

  it('pops the history entry once when closed directly and ignores duplicate closes', async () => {
    mockMobileViewport(true)
    window.history.replaceState({ base: 1 }, '', '#/p/one')
    const backSpy = vi.spyOn(window.history, 'back')

    setMobileSidebarOpen(true)
    expect(window.history.state).toMatchObject({
      base: 1,
      planrsOverlays: [expect.any(Number)],
    })

    await waitForPopState(
      () => {
        setMobileSidebarOpen(false)
        setMobileSidebarOpen(false)
      },
      (event) => handleOverlayPopState(event),
    )

    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(backSpy).toHaveBeenCalledTimes(1)
    expect(window.history.state).toEqual({ base: 1 })
  })

  it('pops the sidebar entry when contents opens or viewport widens to desktop', async () => {
    mockMobileViewport(true)
    window.history.replaceState(null, '', '#/p/one')
    const backSpy = vi.spyOn(window.history, 'back')

    setMobileSidebarOpen(true)
    await waitForPopState(
      () => setContentsOpen(true),
      (event) => handleOverlayPopState(event),
    )
    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(backSpy).toHaveBeenCalledTimes(1)

    setMobileSidebarOpen(true)
    const originalWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 1024,
    })
    try {
      await waitForPopState(
        () => handleWindowResize(),
        (event) => handleOverlayPopState(event),
      )
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: originalWidth,
      })
    }
    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(backSpy).toHaveBeenCalledTimes(2)
  })

  it('replaces in place on same-tick close and reopen and pops cleanly when closed again', async () => {
    mockMobileViewport(true)
    window.history.replaceState(null, '', '#/p/one')
    const pushSpy = vi.spyOn(window.history, 'pushState')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')
    replaceSpy.mockClear()

    setMobileSidebarOpen(true)
    expect(pushSpy).toHaveBeenCalledTimes(1)

    setMobileSidebarOpen(false)
    setMobileSidebarOpen(true)
    await Promise.resolve()

    expect(layoutState.mobileSidebarOpen).toBe(true)
    expect(pushSpy).toHaveBeenCalledTimes(1)
    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(window.history.state).toMatchObject({
      planrsOverlays: [expect.any(Number)],
    })

    await waitForPopState(
      () => {
        setMobileSidebarOpen(false)
      },
      (event) => handleOverlayPopState(event),
    )
    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(window.history.state).toBeNull()
  })

  it('replaces the sidebar entry on route push and pops when navigating to the same hash', async () => {
    mockMobileViewport(true)
    window.history.replaceState(null, '', '#/p/one')
    const backSpy = vi.spyOn(window.history, 'back')

    setMobileSidebarOpen(true)
    pushHistoryRoute('#/p/two')
    setMobileSidebarOpen(false)

    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(window.location.hash).toBe('#/p/two')
    expect(window.history.state).toBeNull()
    expect(backSpy).not.toHaveBeenCalled()

    await waitForPopState(
      () => window.history.back(),
      (event) => handleOverlayPopState(event),
    )
    expect(window.location.hash).toBe('#/p/one')

    setMobileSidebarOpen(true)
    pushHistoryRoute('#/p/one')
    await waitForPopState(
      () => setMobileSidebarOpen(false),
      (event) => handleOverlayPopState(event),
    )
    expect(window.location.hash).toBe('#/p/one')
    expect(window.history.state).toBeNull()
    expect(backSpy).toHaveBeenCalledTimes(2)
  })

  it('preserves the overlay marker on canonical replace and consumes or pops on route replace', async () => {
    mockMobileViewport(true)
    window.history.replaceState(null, '', '#/p/one/b/1')
    const backSpy = vi.spyOn(window.history, 'back')

    setMobileSidebarOpen(true)
    replaceHistoryRoute('#/p/one')
    expect(window.location.hash).toBe('#/p/one')
    expect(window.history.state).toMatchObject({
      planrsOverlays: [expect.any(Number)],
    })

    replaceHistoryRoute('#/p/two', { consumeOverlays: true })
    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(window.location.hash).toBe('#/p/two')
    expect(window.history.state).toBeNull()
    expect(backSpy).not.toHaveBeenCalled()

    setMobileSidebarOpen(true)
    await waitForPopState(
      () => replaceHistoryRoute('#/p/two', { consumeOverlays: true }),
      (event) => handleOverlayPopState(event),
    )
    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(window.history.state).toBeNull()
    expect(backSpy).toHaveBeenCalledTimes(1)
  })

  it('does not call history.back if history.state is no longer the sidebar entry', () => {
    mockMobileViewport(true)
    window.history.replaceState(null, '', '#/p/one')
    const backSpy = vi.spyOn(window.history, 'back')

    setMobileSidebarOpen(true)
    window.history.pushState(null, '', '#/p/external')

    setMobileSidebarOpen(false)
    expect(layoutState.mobileSidebarOpen).toBe(false)
    expect(backSpy).not.toHaveBeenCalled()
  })
})
