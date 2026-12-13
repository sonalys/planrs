import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyAppUpdate,
  appUpdateState,
  checkForAppUpdate,
  dismissAppUpdate,
  PERIODIC_CHECK_INTERVAL_MS,
  resetAppUpdateStateForTests,
  SKIP_WAITING_FALLBACK_MS,
  startAppUpdateWatcher,
  UPDATE_MANIFEST_URL,
  VISIBILITY_CHECK_THROTTLE_MS,
  watchServiceWorkerRegistration,
} from './appUpdate.svelte'

/*
 * Requirements: FR-NOTICE-021 in NoticeStack.spec.md. Production builds detect
 * newer deploys through a waiting service worker, `/sw-assets.json` version
 * polling (on visibility, online recovery, periodic interval, or Vite preload
 * failure), activate any waiting worker before reloading once, and stay
 * dismissed for that version until an even newer build arrives.
 */

class MockEventTarget extends EventTarget {
  state = 'installing'
  posted: unknown[] = []
  postMessage(message: unknown) {
    this.posted.push(message)
  }
}

function mockRegistration(
  initial: {
    waiting?: MockEventTarget | null
    installing?: MockEventTarget | null
  } = {},
) {
  const target = new EventTarget() as EventTarget & {
    waiting: MockEventTarget | null
    installing: MockEventTarget | null
    update: ReturnType<typeof vi.fn>
  }
  target.waiting = initial.waiting ?? null
  target.installing = initial.installing ?? null
  target.update = vi.fn(async () => {})
  return target
}

function mockSwContainer(controller: object | null = {}) {
  const container = new EventTarget() as EventTarget & {
    controller: object | null
    getRegistration: ReturnType<typeof vi.fn>
  }
  container.controller = controller
  container.getRegistration = vi.fn(async () => undefined)
  return container
}

function manifestResponse(version: string, ok = true): Response {
  return {
    ok,
    json: async () => ({ version, assets: [] }),
  } as unknown as Response
}

function setVisibility(state: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    value: state,
  })
}

describe('appUpdate detector', () => {
  let stop: (() => void) | null = null
  let originalSw: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    resetAppUpdateStateForTests()
    setVisibility('visible')
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    originalSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  })

  afterEach(() => {
    stop?.()
    stop = null
    resetAppUpdateStateForTests()
    if (originalSw) {
      Object.defineProperty(navigator, 'serviceWorker', originalSw)
    } else {
      Reflect.deleteProperty(navigator, 'serviceWorker')
    }
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  function installSwContainer(controller: object | null = {}) {
    const container = mockSwContainer(controller)
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: container,
    })
    return container
  }

  // FR-NOTICE-021
  it('is a no-op when build version is empty (development)', async () => {
    const fetchFn = vi.fn()
    stop = startAppUpdateWatcher({ buildVersion: '', fetchFn })

    expect(await checkForAppUpdate(true)).toBe(false)
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('vite:preloadError'))
    expect(fetchFn).not.toHaveBeenCalled()
    expect(appUpdateState.available).toBe(false)
  })

  // FR-NOTICE-021
  it('detects a newer build from /sw-assets.json on visibility (throttled), online, interval, and preload error', async () => {
    installSwContainer(null)
    let serverVersion = 'build-1'
    const fetchFn = vi.fn(async () => manifestResponse(serverVersion))
    stop = startAppUpdateWatcher({ buildVersion: 'build-1', fetchFn })

    // Visibility check on matching version stays quiet.
    vi.advanceTimersByTime(VISIBILITY_CHECK_THROTTLE_MS)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() =>
      expect(fetchFn).toHaveBeenCalledWith(UPDATE_MANIFEST_URL, {
        cache: 'no-store',
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(appUpdateState.available).toBe(false)

    // Throttled within 60s.
    serverVersion = 'build-2'
    vi.advanceTimersByTime(VISIBILITY_CHECK_THROTTLE_MS - 1_000)
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(appUpdateState.available).toBe(false)

    // After throttle window, visibility check discovers build-2.
    vi.advanceTimersByTime(1_000)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(appUpdateState.available).toBe(true))
    expect(fetchFn).toHaveBeenCalledTimes(2)

    // Dismissing build-2 stays quiet for build-2 across online + periodic polls.
    dismissAppUpdate()
    expect(appUpdateState.available).toBe(false)
    window.dispatchEvent(new Event('online'))
    await Promise.resolve()
    await Promise.resolve()
    expect(appUpdateState.available).toBe(false)

    // Hidden tabs skip periodic polls; visible tabs poll and detect build-3.
    setVisibility('hidden')
    serverVersion = 'build-3'
    const callsBeforeHidden = fetchFn.mock.calls.length
    vi.advanceTimersByTime(PERIODIC_CHECK_INTERVAL_MS)
    await Promise.resolve()
    expect(fetchFn).toHaveBeenCalledTimes(callsBeforeHidden)

    setVisibility('visible')
    vi.advanceTimersByTime(PERIODIC_CHECK_INTERVAL_MS)
    await vi.waitFor(() => expect(appUpdateState.available).toBe(true))

    // Dismissing build-3 and hitting vite:preloadError immediately offers Update.
    dismissAppUpdate()
    expect(appUpdateState.available).toBe(false)
    const preloadEvent = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(preloadEvent)
    expect(preloadEvent.defaultPrevented).toBe(true)
    expect(appUpdateState.available).toBe(true)
  })

  // FR-NOTICE-021
  it('surfaces an update when a replacement service worker is waiting or finishes installing', async () => {
    installSwContainer({})
    const fetchFn = vi.fn(async () => manifestResponse('build-2'))
    const reload = vi.fn()
    stop = startAppUpdateWatcher({ buildVersion: 'build-1', fetchFn, reload })

    const installing = new MockEventTarget()
    const registration = mockRegistration({ installing })
    watchServiceWorkerRegistration(
      registration as unknown as ServiceWorkerRegistration,
    )
    expect(appUpdateState.available).toBe(false)

    registration.dispatchEvent(new Event('updatefound'))
    installing.state = 'installed'
    registration.waiting = installing
    installing.dispatchEvent(new Event('statechange'))

    expect(appUpdateState.available).toBe(true)
    await Promise.resolve()

    // Dismissing stays quiet even if the manifest later reports the same version.
    dismissAppUpdate()
    expect(appUpdateState.available).toBe(false)
    await checkForAppUpdate(true)
    expect(appUpdateState.available).toBe(false)
  })

  // FR-NOTICE-021
  it('does not surface a first-time service worker install when no controller exists', () => {
    installSwContainer(null)
    const waiting = new MockEventTarget()
    const registration = mockRegistration({ waiting })
    watchServiceWorkerRegistration(
      registration as unknown as ServiceWorkerRegistration,
    )
    expect(appUpdateState.available).toBe(false)
  })

  // FR-NOTICE-021
  it('posts SKIP_WAITING and reloads once on controllerchange, or after the fallback timeout', () => {
    const swContainer = installSwContainer({})
    const reload = vi.fn()
    stop = startAppUpdateWatcher({ buildVersion: 'build-1', reload })

    const waiting = new MockEventTarget()
    const registration = mockRegistration({ waiting })
    watchServiceWorkerRegistration(
      registration as unknown as ServiceWorkerRegistration,
    )

    applyAppUpdate()
    expect(waiting.posted).toEqual([{ type: 'SKIP_WAITING' }])
    expect(reload).not.toHaveBeenCalled()

    swContainer.dispatchEvent(new Event('controllerchange'))
    expect(reload).toHaveBeenCalledOnce()

    // Fallback timeout must not reload a second time.
    vi.advanceTimersByTime(SKIP_WAITING_FALLBACK_MS * 2)
    expect(reload).toHaveBeenCalledOnce()
  })

  // FR-NOTICE-021
  it('reloads via the fallback timeout when controllerchange never arrives', () => {
    installSwContainer({})
    const reload = vi.fn()
    stop = startAppUpdateWatcher({ buildVersion: 'build-1', reload })

    const waiting = new MockEventTarget()
    const registration = mockRegistration({ waiting })
    watchServiceWorkerRegistration(
      registration as unknown as ServiceWorkerRegistration,
    )

    applyAppUpdate()
    expect(waiting.posted).toEqual([{ type: 'SKIP_WAITING' }])
    vi.advanceTimersByTime(SKIP_WAITING_FALLBACK_MS)
    expect(reload).toHaveBeenCalledOnce()
  })

  // FR-NOTICE-021
  it('reloads directly when no waiting service worker is present', () => {
    installSwContainer(null)
    const reload = vi.fn()
    stop = startAppUpdateWatcher({ buildVersion: 'build-1', reload })

    applyAppUpdate()
    expect(reload).toHaveBeenCalledOnce()
  })

  // FR-SYNC-047, FR-NOTICE-021
  it('leaves offline vite:preloadError unprevented and requests ENSURE_CACHED when online', () => {
    const controller = new MockEventTarget()
    installSwContainer(controller)
    const fetchFn = vi.fn(async () => manifestResponse('build-1'))
    stop = startAppUpdateWatcher({ buildVersion: 'build-1', fetchFn })

    const registration = mockRegistration()
    watchServiceWorkerRegistration(
      registration as unknown as ServiceWorkerRegistration,
    )
    expect(controller.posted).toEqual([{ type: 'ENSURE_CACHED' }])

    // Offline preload error must not preventDefault so lazy route recovery sees the rejection.
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const offlinePreload = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(offlinePreload)
    expect(offlinePreload.defaultPrevented).toBe(false)
    expect(appUpdateState.available).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()

    // Returning online requests ENSURE_CACHED again to repair any missing assets.
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
    expect(controller.posted).toEqual([
      { type: 'ENSURE_CACHED' },
      { type: 'ENSURE_CACHED' },
    ])
  })
})
