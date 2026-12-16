import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type BeforeInstallPromptEvent,
  promptInstall,
  pwaState,
  refreshStoragePersistence,
  requestPersistentStorage,
  resetPwaStateForTests,
  startPwaWatcher,
  syncAppBadge,
} from './pwa.svelte'

let stopWatcher: (() => void) | null = null
const originalMatchMedia = window.matchMedia
const originalStorage = Object.getOwnPropertyDescriptor(navigator, 'storage')
const originalSetAppBadge = Object.getOwnPropertyDescriptor(
  navigator,
  'setAppBadge',
)
const originalClearAppBadge = Object.getOwnPropertyDescriptor(
  navigator,
  'clearAppBadge',
)
const originalStandalone = Object.getOwnPropertyDescriptor(
  navigator,
  'standalone',
)
const originalUserAgent = Object.getOwnPropertyDescriptor(
  navigator,
  'userAgent',
)

function mockMatchMedia(matches: boolean) {
  const listeners = new Set<(event: MediaQueryListEvent) => void>()
  const mql = {
    matches,
    media: '(display-mode: standalone)',
    addEventListener: vi.fn(
      (type: string, cb: (event: MediaQueryListEvent) => void) => {
        if (type === 'change') listeners.add(cb)
      },
    ),
    removeEventListener: vi.fn(
      (type: string, cb: (event: MediaQueryListEvent) => void) => {
        if (type === 'change') listeners.delete(cb)
      },
    ),
  }
  window.matchMedia = vi.fn(() => mql as unknown as MediaQueryList)
  return {
    mql,
    emit(next: boolean) {
      mql.matches = next
      for (const listener of listeners) {
        listener({ matches: next } as MediaQueryListEvent)
      }
    },
  }
}

beforeEach(() => {
  resetPwaStateForTests()
})

afterEach(() => {
  stopWatcher?.()
  stopWatcher = null
  window.matchMedia = originalMatchMedia
  if (originalStorage) {
    Object.defineProperty(navigator, 'storage', originalStorage)
  } else {
    Reflect.deleteProperty(navigator, 'storage')
  }
  if (originalSetAppBadge) {
    Object.defineProperty(navigator, 'setAppBadge', originalSetAppBadge)
  } else {
    Reflect.deleteProperty(navigator, 'setAppBadge')
  }
  if (originalClearAppBadge) {
    Object.defineProperty(navigator, 'clearAppBadge', originalClearAppBadge)
  } else {
    Reflect.deleteProperty(navigator, 'clearAppBadge')
  }
  if (originalStandalone) {
    Object.defineProperty(navigator, 'standalone', originalStandalone)
  } else {
    Reflect.deleteProperty(navigator, 'standalone')
  }
  if (originalUserAgent) {
    Object.defineProperty(navigator, 'userAgent', originalUserAgent)
  } else {
    Reflect.deleteProperty(navigator, 'userAgent')
  }
  resetPwaStateForTests()
})

describe('pwa helpers', () => {
  it('captures beforeinstallprompt, prompts installation, and tracks appinstalled', async () => {
    const mm = mockMatchMedia(false)
    stopWatcher = startPwaWatcher()

    expect(pwaState.installed).toBe(false)
    expect(pwaState.canInstall).toBe(false)
    expect(await promptInstall()).toBe('unavailable')

    const promptFn = vi.fn(async () => {})
    const event = new Event('beforeinstallprompt', {
      cancelable: true,
    }) as BeforeInstallPromptEvent
    Object.defineProperty(event, 'prompt', { value: promptFn })
    Object.defineProperty(event, 'userChoice', {
      value: Promise.resolve({ outcome: 'accepted' as const }),
    })

    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(pwaState.canInstall).toBe(true)

    const outcome = await promptInstall()
    expect(outcome).toBe('accepted')
    expect(promptFn).toHaveBeenCalledOnce()
    expect(pwaState.canInstall).toBe(false)
    expect(pwaState.installed).toBe(true)

    mm.emit(true)
    window.dispatchEvent(new Event('appinstalled'))
    expect(pwaState.installed).toBe(true)
    expect(pwaState.canInstall).toBe(false)
  })

  it('recognizes already-installed standalone sessions and ignores install prompts', () => {
    mockMatchMedia(true)
    stopWatcher = startPwaWatcher()
    expect(pwaState.installed).toBe(true)
    expect(pwaState.canInstall).toBe(false)

    const event = new Event('beforeinstallprompt', {
      cancelable: true,
    }) as BeforeInstallPromptEvent
    Object.defineProperty(event, 'prompt', { value: vi.fn(async () => {}) })
    Object.defineProperty(event, 'userChoice', {
      value: Promise.resolve({ outcome: 'dismissed' as const }),
    })

    window.dispatchEvent(event)
    expect(pwaState.canInstall).toBe(false)
  })

  it('queries and requests persistent storage once per session', async () => {
    const persisted = vi.fn(async () => false)
    const persist = vi.fn(async () => true)
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { persisted, persist },
    })

    expect(await refreshStoragePersistence()).toBe(false)
    expect(pwaState.storagePersisted).toBe(false)

    expect(await requestPersistentStorage()).toBe(true)
    expect(persist).toHaveBeenCalledOnce()
    expect(pwaState.storagePersisted).toBe(true)

    persisted.mockResolvedValue(true)
    expect(await requestPersistentStorage()).toBe(true)
    expect(persist).toHaveBeenCalledOnce()
  })

  it('syncs app icon badge counts and deduplicates unchanged counts', () => {
    const setAppBadge = vi.fn(async () => {})
    const clearAppBadge = vi.fn(async () => {})
    Object.defineProperty(navigator, 'setAppBadge', {
      configurable: true,
      value: setAppBadge,
    })
    Object.defineProperty(navigator, 'clearAppBadge', {
      configurable: true,
      value: clearAppBadge,
    })

    syncAppBadge(0)
    expect(clearAppBadge).toHaveBeenCalledOnce()
    syncAppBadge(0)
    expect(clearAppBadge).toHaveBeenCalledOnce()

    syncAppBadge(3)
    expect(setAppBadge).toHaveBeenCalledWith(3)
    syncAppBadge(3)
    expect(setAppBadge).toHaveBeenCalledOnce()

    syncAppBadge(0)
    expect(clearAppBadge).toHaveBeenCalledTimes(2)
  })

  it('detects Firefox Android manual install guidance and gates persistent storage on user gesture', async () => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value:
        'Mozilla/5.0 (Android 15; Mobile; rv:136.0) Gecko/136.0 Firefox/136.0',
    })
    const mm = mockMatchMedia(false)
    stopWatcher = startPwaWatcher()
    expect(pwaState.installed).toBe(false)
    expect(pwaState.manualInstallPlatform).toBe('firefox-android')

    const persisted = vi.fn(async () => false)
    const persist = vi.fn(async () => true)
    Object.defineProperty(navigator, 'storage', {
      configurable: true,
      value: { persisted, persist },
    })

    expect(await requestPersistentStorage()).toBe(false)
    expect(persist).not.toHaveBeenCalled()

    expect(await requestPersistentStorage({ userGesture: true })).toBe(true)
    expect(persist).toHaveBeenCalledOnce()
    expect(pwaState.storagePersisted).toBe(true)

    mm.emit(true)
    expect(pwaState.installed).toBe(true)
    expect(pwaState.manualInstallPlatform).toBeNull()
  })
})
