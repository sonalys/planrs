import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachOverlayHistory,
  handleOverlayPopState,
  popOverlayHistory,
  pushHistoryRoute,
  pushOverlayHistory,
  replaceHistoryRoute,
} from './overlayHistory'

async function waitForPopState(action: () => void): Promise<void> {
  await new Promise<void>((resolve) => {
    const listener = (event: PopStateEvent) => {
      window.removeEventListener('popstate', listener)
      handleOverlayPopState(event)
      resolve()
    }
    window.addEventListener('popstate', listener)
    action()
  })
}

let detach: (() => void) | null = null

beforeEach(() => {
  window.history.replaceState(null, '', '#/p/one')
  detach = attachOverlayHistory()
})

afterEach(() => {
  handleOverlayPopState(new PopStateEvent('popstate', { state: null }))
  detach?.()
  detach = null
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '#/')
})

describe('overlayHistory', () => {
  it('closes stacked overlays in LIFO order on successive back presses', async () => {
    window.history.replaceState(null, '', '#/p/prev')
    window.history.pushState(null, '', '#/p/one')

    let firstOpen = true
    let secondOpen = true
    pushOverlayHistory(() => {
      firstOpen = false
    })
    pushOverlayHistory(() => {
      secondOpen = false
    })

    expect(window.history.state.planrsOverlays).toHaveLength(2)

    await waitForPopState(() => window.history.back())
    expect(secondOpen).toBe(false)
    expect(firstOpen).toBe(true)
    expect(window.location.hash).toBe('#/p/one')

    await waitForPopState(() => window.history.back())
    expect(firstOpen).toBe(false)
    expect(window.location.hash).toBe('#/p/one')

    await waitForPopState(() => window.history.back())
    expect(window.location.hash).toBe('#/p/prev')
  })

  it('pops only the top overlay when closed directly', async () => {
    let firstOpen = true
    let secondOpen = true
    pushOverlayHistory(() => {
      firstOpen = false
    })
    const second = pushOverlayHistory(() => {
      secondOpen = false
    })

    await waitForPopState(() => {
      secondOpen = false
      popOverlayHistory(second)
    })

    expect(secondOpen).toBe(false)
    expect(firstOpen).toBe(true)
    expect(window.history.state.planrsOverlays).toHaveLength(1)

    await waitForPopState(() => window.history.back())
    expect(firstOpen).toBe(false)
    expect(window.history.state).toBeNull()
  })

  it('replaces in place when swapping overlays in the same tick', async () => {
    const goSpy = vi.spyOn(window.history, 'go')
    const backSpy = vi.spyOn(window.history, 'back')
    const replaceSpy = vi.spyOn(window.history, 'replaceState')

    const first = pushOverlayHistory(() => {})
    const second = pushOverlayHistory(() => {})
    replaceSpy.mockClear()

    popOverlayHistory(second)
    const third = pushOverlayHistory(() => {})
    await Promise.resolve()

    expect(replaceSpy).toHaveBeenCalledTimes(1)
    expect(goSpy).not.toHaveBeenCalled()
    expect(backSpy).not.toHaveBeenCalled()
    expect(window.history.state).toEqual({ planrsOverlays: [first, third] })
  })

  it('pops all stacked overlays and pushes the target route on navigation', async () => {
    window.history.replaceState(null, '', '#/p/one')
    let firstOpen = true
    let secondOpen = true
    pushOverlayHistory(() => {
      firstOpen = false
    })
    const second = pushOverlayHistory(() => {
      secondOpen = false
    })

    await waitForPopState(() => {
      secondOpen = false
      popOverlayHistory(second)
      pushHistoryRoute('#/p/two')
    })

    expect(firstOpen).toBe(false)
    expect(secondOpen).toBe(false)
    expect(window.location.hash).toBe('#/p/two')
    expect(window.history.state).toBeNull()

    await waitForPopState(() => window.history.back())
    expect(window.location.hash).toBe('#/p/one')
  })

  it('pops all stacked overlays without pushing when navigating to the same hash', async () => {
    window.history.replaceState(null, '', '#/p/prev')
    window.history.pushState(null, '', '#/p/one')
    let firstOpen = true
    let secondOpen = true
    pushOverlayHistory(() => {
      firstOpen = false
    })
    const second = pushOverlayHistory(() => {
      secondOpen = false
    })

    await waitForPopState(() => {
      secondOpen = false
      popOverlayHistory(second)
      replaceHistoryRoute('#/p/one', { consumeOverlays: true })
    })

    expect(firstOpen).toBe(false)
    expect(secondOpen).toBe(false)
    expect(window.location.hash).toBe('#/p/one')
    expect(window.history.state).toBeNull()

    await waitForPopState(() => window.history.back())
    expect(window.location.hash).toBe('#/p/prev')
  })

  it('does not downgrade a queued route push to replace during an in-flight pop', async () => {
    window.history.replaceState(null, '', '#/p/one')
    let firstOpen = true
    const first = pushOverlayHistory(() => {
      firstOpen = false
    })

    const popped = new Promise<void>((resolve) => {
      const listener = (event: PopStateEvent) => {
        window.removeEventListener('popstate', listener)
        handleOverlayPopState(event)
        resolve()
      }
      window.addEventListener('popstate', listener)
    })

    firstOpen = false
    popOverlayHistory(first)
    await Promise.resolve()
    pushHistoryRoute('#/p/two')
    replaceHistoryRoute('#/p/canonical')
    await popped

    expect(firstOpen).toBe(false)
    expect(window.location.hash).toBe('#/p/two')
    expect(window.history.state).toBeNull()

    await waitForPopState(() => window.history.back())
    expect(window.location.hash).toBe('#/p/one')
  })

  it('ignores external history pushes instead of popping an unrelated entry', async () => {
    const backSpy = vi.spyOn(window.history, 'back')
    const token = pushOverlayHistory(() => {})
    window.history.pushState(null, '', '#/p/external')

    popOverlayHistory(token)
    await Promise.resolve()

    expect(backSpy).not.toHaveBeenCalled()
    expect(window.location.hash).toBe('#/p/external')
  })

  it('preserves hash updates made while an overlay is open and marks internal teardown pops', async () => {
    window.history.replaceState(null, '', '#/p/one/b/table-1')
    const token = pushOverlayHistory(() => {})
    replaceHistoryRoute('#/p/one')
    expect(window.location.hash).toBe('#/p/one')

    let consumedByOverlay: boolean | null = null
    await new Promise<void>((resolve) => {
      const listener = (event: PopStateEvent) => {
        window.removeEventListener('popstate', listener)
        consumedByOverlay = handleOverlayPopState(event)
        resolve()
      }
      window.addEventListener('popstate', listener)
      popOverlayHistory(token)
    })

    expect(consumedByOverlay).toBe(true)
    expect(window.location.hash).toBe('#/p/one')
    expect(window.history.state).toBeNull()
  })

  it('is a no-op when detached', () => {
    detach?.()
    detach = null
    const pushSpy = vi.spyOn(window.history, 'pushState')

    const token = pushOverlayHistory(() => {})
    expect(token).toBeNull()
    expect(pushSpy).not.toHaveBeenCalled()
  })
})
