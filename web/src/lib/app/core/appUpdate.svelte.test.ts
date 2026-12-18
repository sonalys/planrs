import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  applyAppUpdate,
  appUpdateState,
  checkForAppUpdate,
  dismissAppUpdate,
  PERIODIC_CHECK_INTERVAL_MS,
  prepareAppUpdateBeforeWasm,
  resetAppUpdateStateForTests,
  SKIP_WAITING_FALLBACK_MS,
  startAppUpdateWatcher,
  UPDATE_MANIFEST_URL,
  VISIBILITY_CHECK_THROTTLE_MS,
  watchServiceWorkerRegistration,
} from './appUpdate.svelte'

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
  let originalVisibility: PropertyDescriptor | undefined

  beforeEach(() => {
    vi.useFakeTimers()
    resetAppUpdateStateForTests()
    originalVisibility = Object.getOwnPropertyDescriptor(
      document,
      'visibilityState',
    )
    setVisibility('visible')
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    originalSw = Object.getOwnPropertyDescriptor(navigator, 'serviceWorker')
  })

  afterEach(() => {
    stop?.()
    stop = null
    resetAppUpdateStateForTests()
    if (originalVisibility) {
      Object.defineProperty(document, 'visibilityState', originalVisibility)
    } else {
      Reflect.deleteProperty(document, 'visibilityState')
    }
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
  it('is a no-op when build version is empty (development)', async () => {
    const fetchFn = vi.fn()
    stop = startAppUpdateWatcher({ buildVersion: '', fetchFn })

    expect(await checkForAppUpdate(true)).toBe(false)
    window.dispatchEvent(new Event('online'))
    window.dispatchEvent(new Event('vite:preloadError'))
    expect(fetchFn).not.toHaveBeenCalled()
    expect(appUpdateState.available).toBe(false)
  })
  it('detects a newer build from /sw-assets.json on visibility (throttled), online, interval, and preload error', async () => {
    installSwContainer(null)
    let serverVersion = 'build-1'
    const fetchFn = vi.fn(async () => manifestResponse(serverVersion))
    stop = startAppUpdateWatcher({
      buildVersion: 'build-1',
      fetchFn,
      isWasmLoaded: () => true,
    })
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
    serverVersion = 'build-2'
    vi.advanceTimersByTime(VISIBILITY_CHECK_THROTTLE_MS - 1_000)
    document.dispatchEvent(new Event('visibilitychange'))
    await Promise.resolve()
    expect(fetchFn).toHaveBeenCalledTimes(1)
    expect(appUpdateState.available).toBe(false)
    vi.advanceTimersByTime(1_000)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.waitFor(() => expect(appUpdateState.available).toBe(true))
    expect(fetchFn).toHaveBeenCalledTimes(2)
    dismissAppUpdate()
    expect(appUpdateState.available).toBe(false)
    window.dispatchEvent(new Event('online'))
    await Promise.resolve()
    await Promise.resolve()
    expect(appUpdateState.available).toBe(false)
    setVisibility('hidden')
    serverVersion = 'build-3'
    const callsBeforeHidden = fetchFn.mock.calls.length
    vi.advanceTimersByTime(PERIODIC_CHECK_INTERVAL_MS)
    await Promise.resolve()
    expect(fetchFn).toHaveBeenCalledTimes(callsBeforeHidden)

    setVisibility('visible')
    vi.advanceTimersByTime(PERIODIC_CHECK_INTERVAL_MS)
    await vi.waitFor(() => expect(appUpdateState.available).toBe(true))
    dismissAppUpdate()
    expect(appUpdateState.available).toBe(false)
    const preloadEvent = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(preloadEvent)
    expect(preloadEvent.defaultPrevented).toBe(true)
    expect(appUpdateState.available).toBe(true)
  })
  it('surfaces an update when a replacement service worker is waiting or finishes installing', async () => {
    installSwContainer({})
    const fetchFn = vi.fn(async () => manifestResponse('build-2'))
    const reload = vi.fn()
    stop = startAppUpdateWatcher({
      buildVersion: 'build-1',
      fetchFn,
      reload,
      isWasmLoaded: () => true,
    })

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

    await vi.waitFor(() => expect(appUpdateState.available).toBe(true))
    dismissAppUpdate()
    expect(appUpdateState.available).toBe(false)
    await checkForAppUpdate(true)
    expect(appUpdateState.available).toBe(false)
  })
  it('automatically applies a newer build before WASM loads instead of showing a banner', async () => {
    const swContainer = installSwContainer({})
    const waiting = new MockEventTarget()
    const registration = mockRegistration({ waiting })
    swContainer.getRegistration.mockResolvedValue(registration)
    const fetchFn = vi.fn(async () => manifestResponse('build-2'))
    const reload = vi.fn()

    const updating = await prepareAppUpdateBeforeWasm({
      buildVersion: 'build-1',
      fetchFn,
      reload,
      isWasmLoaded: () => false,
    })

    expect(updating).toBe(true)
    expect(appUpdateState.available).toBe(false)
    expect(waiting.posted).toEqual([{ type: 'SKIP_WAITING' }])
    expect(reload).not.toHaveBeenCalled()

    swContainer.dispatchEvent(new Event('controllerchange'))
    expect(reload).toHaveBeenCalledOnce()
  })
  it('falls back to the update banner if auto-update for the same target version was already attempted', async () => {
    installSwContainer(null)
    sessionStorage.setItem('planrs:auto-update-attempted', 'build-1->build-2')
    const fetchFn = vi.fn(async () => manifestResponse('build-2'))
    const reload = vi.fn()

    const updating = await prepareAppUpdateBeforeWasm({
      buildVersion: 'build-1',
      fetchFn,
      reload,
      isWasmLoaded: () => false,
    })

    expect(updating).toBe(false)
    expect(reload).not.toHaveBeenCalled()
    expect(appUpdateState.available).toBe(true)
  })
  it('silently activates a matching waiting service worker without reloading or popping an update banner', async () => {
    const swContainer = installSwContainer({})
    const waiting = new MockEventTarget()
    const registration = mockRegistration({ waiting })
    swContainer.getRegistration.mockResolvedValue(registration)
    const fetchFn = vi.fn(async () => manifestResponse('build-2'))
    const reload = vi.fn()

    const updating = await prepareAppUpdateBeforeWasm({
      buildVersion: 'build-2',
      fetchFn,
      reload,
      isWasmLoaded: () => false,
    })

    expect(updating).toBe(false)
    expect(waiting.posted).toEqual([{ type: 'SKIP_WAITING' }])
    expect(reload).not.toHaveBeenCalled()
    expect(appUpdateState.available).toBe(false)
  })
  it('unblocks WASM loading after startup timeout but still auto-applies if manifest resolves before WASM finishes', async () => {
    installSwContainer(null)
    let resolveFetch!: (res: Response) => void
    const fetchFn = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve
        }),
    )
    const reload = vi.fn()
    let wasmLoaded = false

    const pending = prepareAppUpdateBeforeWasm({
      buildVersion: 'build-1',
      fetchFn,
      reload,
      startupCheckTimeoutMs: 500,
      isWasmLoaded: () => wasmLoaded,
    })

    vi.advanceTimersByTime(500)
    expect(await pending).toBe(false)
    expect(reload).not.toHaveBeenCalled()

    resolveFetch(manifestResponse('build-2'))
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce())
    expect(appUpdateState.available).toBe(false)
    wasmLoaded = true
    expect(wasmLoaded).toBe(true)
  })
  it('does not surface a first-time service worker install when no controller exists', () => {
    installSwContainer(null)
    const waiting = new MockEventTarget()
    const registration = mockRegistration({ waiting })
    watchServiceWorkerRegistration(
      registration as unknown as ServiceWorkerRegistration,
    )
    expect(appUpdateState.available).toBe(false)
  })
  it('posts SKIP_WAITING and reloads once on controllerchange, or after the fallback timeout', () => {
    const swContainer = installSwContainer({})
    const reload = vi.fn()
    stop = startAppUpdateWatcher({
      buildVersion: 'build-1',
      reload,
      isWasmLoaded: () => true,
    })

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
    vi.advanceTimersByTime(SKIP_WAITING_FALLBACK_MS * 2)
    expect(reload).toHaveBeenCalledOnce()
  })
  it('reloads via the fallback timeout when controllerchange never arrives', () => {
    installSwContainer({})
    const reload = vi.fn()
    stop = startAppUpdateWatcher({
      buildVersion: 'build-1',
      reload,
      isWasmLoaded: () => true,
    })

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
  it('reloads directly when no waiting service worker is present', () => {
    installSwContainer(null)
    const reload = vi.fn()
    stop = startAppUpdateWatcher({
      buildVersion: 'build-1',
      reload,
      isWasmLoaded: () => true,
    })

    applyAppUpdate()
    expect(reload).toHaveBeenCalledOnce()
  })
  it('leaves offline vite:preloadError unprevented and requests ENSURE_CACHED when online', () => {
    const controller = new MockEventTarget()
    installSwContainer(controller)
    const fetchFn = vi.fn(async () => manifestResponse('build-1'))
    stop = startAppUpdateWatcher({
      buildVersion: 'build-1',
      fetchFn,
      isWasmLoaded: () => true,
    })

    const registration = mockRegistration()
    watchServiceWorkerRegistration(
      registration as unknown as ServiceWorkerRegistration,
    )
    expect(controller.posted).toEqual([{ type: 'ENSURE_CACHED' }])
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const offlinePreload = new Event('vite:preloadError', { cancelable: true })
    window.dispatchEvent(offlinePreload)
    expect(offlinePreload.defaultPrevented).toBe(false)
    expect(appUpdateState.available).toBe(false)
    expect(fetchFn).not.toHaveBeenCalled()
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    window.dispatchEvent(new Event('online'))
    expect(controller.posted).toEqual([
      { type: 'ENSURE_CACHED' },
      { type: 'ENSURE_CACHED' },
    ])
  })
  it('never auto-reloads while offline or when manifest check fails with a server error', async () => {
    const swContainer = installSwContainer({})
    const waiting = new MockEventTarget()
    const registration = mockRegistration({ waiting })
    swContainer.getRegistration.mockResolvedValue(registration)
    const reload = vi.fn()

    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false)
    const offlineUpdating = await prepareAppUpdateBeforeWasm({
      buildVersion: 'build-1',
      fetchFn: vi.fn(),
      reload,
      isWasmLoaded: () => false,
    })
    expect(offlineUpdating).toBe(false)
    expect(reload).not.toHaveBeenCalled()
    expect(waiting.posted).toEqual([])

    resetAppUpdateStateForTests()
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    const serverErrorUpdating = await prepareAppUpdateBeforeWasm({
      buildVersion: 'build-1',
      fetchFn: vi.fn(async () => manifestResponse('', false)),
      reload,
      isWasmLoaded: () => false,
    })
    expect(serverErrorUpdating).toBe(false)
    expect(reload).not.toHaveBeenCalled()
    expect(waiting.posted).toEqual([])
  })
})
