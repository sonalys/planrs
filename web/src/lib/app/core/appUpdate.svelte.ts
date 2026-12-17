import { isWasmLoaded as defaultIsWasmLoaded } from '@/lib/api/wasm'
import { isAndroidNative } from '@/lib/utils/androidBridge'
import { checkForAndroidRelease } from './androidApp.svelte'

export const UPDATE_NOTICE_MESSAGE = 'A new version of planrs is available.'
export const UPDATE_MANIFEST_URL = '/sw-assets.json'
export const VISIBILITY_CHECK_THROTTLE_MS = 60_000
export const PERIODIC_CHECK_INTERVAL_MS = 10 * 60_000
export const SKIP_WAITING_FALLBACK_MS = 1_500
export const STARTUP_UPDATE_CHECK_TIMEOUT_MS = 800
const AUTO_UPDATE_GUARD_KEY = 'planrs:auto-update-attempted'

class AppUpdateState {
  available = $state(false)
}

export const appUpdateState = new AppUpdateState()

export function currentBuildVersion(): string {
  return typeof __PLANRS_BUILD_VERSION__ === 'string'
    ? __PLANRS_BUILD_VERSION__
    : ''
}

export interface AppUpdateWatcherOptions {
  buildVersion?: string
  fetchFn?: typeof fetch
  reload?: () => void
  visibilityThrottleMs?: number
  pollIntervalMs?: number
  skipWaitingFallbackMs?: number
  startupCheckTimeoutMs?: number
  isWasmLoaded?: () => boolean
}

interface ActiveWatcher {
  buildVersion: string
  fetchFn: typeof fetch
  reload: () => void
  visibilityThrottleMs: number
  skipWaitingFallbackMs: number
  startupCheckTimeoutMs: number
  isWasmLoaded: () => boolean
  lastCheckAt: number
  inFlightCheck: Promise<boolean> | null
}

let activeWatcher: ActiveWatcher | null = null
let activeRegistration: ServiceWorkerRegistration | null = null
let waitingWorker: ServiceWorker | null = null
let detectedVersion: string | null = null
let dismissedVersion: string | null = null
let dismissedWorker: ServiceWorker | null = null
let dismissedBeforeVersionResolved = false
let reloading = false
let registrationCleanup: (() => void) | null = null
let startupPreWasmCheck: Promise<boolean> | null = null
let lastStartupCheckAt = 0

function readAutoUpdateGuard(): string | null {
  try {
    return sessionStorage.getItem(AUTO_UPDATE_GUARD_KEY)
  } catch {
    return null
  }
}

function writeAutoUpdateGuard(token: string): void {
  try {
    sessionStorage.setItem(AUTO_UPDATE_GUARD_KEY, token)
  } catch {}
}

function clearAutoUpdateGuard(): void {
  try {
    sessionStorage.removeItem(AUTO_UPDATE_GUARD_KEY)
  } catch {}
}

function reloadOnce(reloadFn: () => void): void {
  if (reloading) return
  reloading = true
  reloadFn()
}

function hasServiceWorkerController(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    Boolean(navigator.serviceWorker.controller)
  )
}

function isWasmAlreadyLoaded(override?: () => boolean): boolean {
  return (override ?? activeWatcher?.isWasmLoaded ?? defaultIsWasmLoaded)()
}

function tryAutoApplyBeforeWasm(
  buildVersion: string,
  targetVersion: string,
  options?: {
    reload?: () => void
    skipWaitingFallbackMs?: number
    isWasmLoaded?: () => boolean
  },
): boolean {
  if (reloading) return true
  if (!buildVersion) return false
  if (isWasmAlreadyLoaded(options?.isWasmLoaded)) return false
  const token = `${buildVersion}->${targetVersion}`
  if (readAutoUpdateGuard() === token) return false
  writeAutoUpdateGuard(token)
  appUpdateState.available = false
  applyAppUpdate({
    reload: options?.reload,
    skipWaitingFallbackMs: options?.skipWaitingFallbackMs,
  })
  return true
}

function activateMatchingWaitingWorker(worker: ServiceWorker | null): void {
  if (!worker) return
  if (typeof worker.postMessage === 'function') {
    worker.postMessage({ type: 'SKIP_WAITING' })
  }
  if (waitingWorker === worker) {
    waitingWorker = null
  }
  appUpdateState.available = false
}

function handleUnverifiedWaitingWorker(
  buildVersion: string,
  options?: {
    reload?: () => void
    skipWaitingFallbackMs?: number
    isWasmLoaded?: () => boolean
  },
): boolean {
  const waiting = activeRegistration?.waiting ?? waitingWorker
  if (!waiting || waiting === dismissedWorker) return false
  if (tryAutoApplyBeforeWasm(buildVersion, 'waiting', options)) {
    return true
  }
  appUpdateState.available = true
  return false
}

function noteWaitingWorker(worker: ServiceWorker | null): void {
  if (!worker || reloading) return
  waitingWorker = worker
  if (worker === dismissedWorker) return
  if (dismissedVersion !== null && detectedVersion === dismissedVersion) {
    void checkForAppUpdate(true)
    return
  }
  const buildVersion = activeWatcher?.buildVersion ?? currentBuildVersion()
  if (
    detectedVersion !== null &&
    buildVersion &&
    detectedVersion !== buildVersion
  ) {
    if (tryAutoApplyBeforeWasm(buildVersion, detectedVersion)) {
      return
    }
    appUpdateState.available = true
    return
  }
  if (
    activeWatcher &&
    (typeof navigator === 'undefined' || navigator.onLine !== false)
  ) {
    void checkForAppUpdate(true)
    return
  }
  if (buildVersion && tryAutoApplyBeforeWasm(buildVersion, 'waiting')) {
    return
  }
  appUpdateState.available = true
}

function detachRegistrationWatcher(): void {
  registrationCleanup?.()
  registrationCleanup = null
}

function requestServiceWorkerCacheCheck(): void {
  if (
    typeof navigator === 'undefined' ||
    !('serviceWorker' in navigator) ||
    navigator.onLine === false
  ) {
    return
  }
  const controller = navigator.serviceWorker.controller
  if (controller && typeof controller.postMessage === 'function') {
    controller.postMessage({ type: 'ENSURE_CACHED' })
  }
}

export function watchServiceWorkerRegistration(
  registration: ServiceWorkerRegistration,
): void {
  if (activeRegistration === registration && registrationCleanup !== null) {
    if (registration.waiting && hasServiceWorkerController()) {
      noteWaitingWorker(registration.waiting)
    }
    return
  }
  detachRegistrationWatcher()
  activeRegistration = registration

  const checkWaiting = () => {
    if (registration.waiting && hasServiceWorkerController()) {
      noteWaitingWorker(registration.waiting)
    }
  }

  const onUpdateFound = () => {
    const installing = registration.installing
    if (!installing) return
    const onStateChange = () => {
      if (installing.state === 'installed' && hasServiceWorkerController()) {
        noteWaitingWorker(registration.waiting ?? installing)
      }
    }
    installing.addEventListener('statechange', onStateChange)
  }

  registration.addEventListener('updatefound', onUpdateFound)
  registrationCleanup = () => {
    registration.removeEventListener('updatefound', onUpdateFound)
  }
  checkWaiting()
  if (hasServiceWorkerController()) {
    requestServiceWorkerCacheCheck()
  }
}

async function fetchAndProcessManifest(params: {
  buildVersion: string
  fetchFn: typeof fetch
  reload?: () => void
  skipWaitingFallbackMs?: number
  isWasmLoaded?: () => boolean
}): Promise<{ updateDetected: boolean; autoReloading: boolean }> {
  try {
    const response = await params.fetchFn(UPDATE_MANIFEST_URL, {
      cache: 'no-store',
    })
    if (!response.ok) {
      const autoReloading = handleUnverifiedWaitingWorker(
        params.buildVersion,
        params,
      )
      return { updateDetected: false, autoReloading }
    }
    const manifest = (await response.json()) as { version?: unknown }
    const version =
      typeof manifest?.version === 'string' ? manifest.version.trim() : ''
    if (!version) {
      const autoReloading = handleUnverifiedWaitingWorker(
        params.buildVersion,
        params,
      )
      return { updateDetected: false, autoReloading }
    }
    if (version === params.buildVersion) {
      clearAutoUpdateGuard()
      const matchingWaiting = activeRegistration?.waiting ?? waitingWorker
      if (matchingWaiting) {
        activateMatchingWaitingWorker(matchingWaiting)
      }
      return { updateDetected: false, autoReloading: false }
    }

    detectedVersion = version
    if (activeRegistration) {
      void activeRegistration.update().catch(() => {})
    }
    if (isAndroidNative()) {
      void checkForAndroidRelease(true)
    }
    if (dismissedBeforeVersionResolved) {
      dismissedBeforeVersionResolved = false
      dismissedVersion = version
      return { updateDetected: true, autoReloading: false }
    }
    if (tryAutoApplyBeforeWasm(params.buildVersion, version, params)) {
      return { updateDetected: true, autoReloading: true }
    }
    if (version !== dismissedVersion) {
      appUpdateState.available = true
    }
    return { updateDetected: true, autoReloading: false }
  } catch {
    const autoReloading = handleUnverifiedWaitingWorker(
      params.buildVersion,
      params,
    )
    return { updateDetected: false, autoReloading }
  }
}

export function prepareAppUpdateBeforeWasm(
  options: AppUpdateWatcherOptions = {},
): Promise<boolean> {
  if (startupPreWasmCheck) return startupPreWasmCheck
  const buildVersion =
    options.buildVersion ?? activeWatcher?.buildVersion ?? currentBuildVersion()
  if (
    !buildVersion ||
    typeof window === 'undefined' ||
    isWasmAlreadyLoaded(options.isWasmLoaded)
  ) {
    return Promise.resolve(false)
  }

  const fetchFn =
    options.fetchFn ?? activeWatcher?.fetchFn ?? fetch.bind(globalThis)
  const reload =
    options.reload ?? activeWatcher?.reload ?? (() => location.reload())
  const skipWaitingFallbackMs =
    options.skipWaitingFallbackMs ??
    activeWatcher?.skipWaitingFallbackMs ??
    SKIP_WAITING_FALLBACK_MS
  const timeoutMs =
    options.startupCheckTimeoutMs ??
    activeWatcher?.startupCheckTimeoutMs ??
    STARTUP_UPDATE_CHECK_TIMEOUT_MS

  const checkPromise = (async (): Promise<boolean> => {
    if ('serviceWorker' in navigator) {
      try {
        const registration = await navigator.serviceWorker.getRegistration()
        if (registration) {
          activeRegistration = registration
          if (registration.waiting && hasServiceWorkerController()) {
            waitingWorker = registration.waiting
          }
        }
      } catch {}
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return handleUnverifiedWaitingWorker(buildVersion, {
        reload,
        skipWaitingFallbackMs,
        isWasmLoaded: options.isWasmLoaded,
      })
    }

    lastStartupCheckAt = Date.now()
    if (activeWatcher) {
      activeWatcher.lastCheckAt = lastStartupCheckAt
    }
    const result = await fetchAndProcessManifest({
      buildVersion,
      fetchFn,
      reload,
      skipWaitingFallbackMs,
      isWasmLoaded: options.isWasmLoaded,
    })
    return result.autoReloading
  })()

  if (timeoutMs <= 0) {
    startupPreWasmCheck = checkPromise
    return startupPreWasmCheck
  }

  startupPreWasmCheck = new Promise<boolean>((resolve) => {
    let settled = false
    const timer = window.setTimeout(() => {
      if (settled) return
      settled = true
      resolve(false)
    }, timeoutMs)
    void checkPromise.then(
      (updating) => {
        window.clearTimeout(timer)
        if (settled) return
        settled = true
        resolve(updating)
      },
      () => {
        window.clearTimeout(timer)
        if (settled) return
        settled = true
        resolve(false)
      },
    )
  })
  return startupPreWasmCheck
}

export async function checkForAppUpdate(force = false): Promise<boolean> {
  const watcher = activeWatcher
  if (!watcher?.buildVersion) return false
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false
  }
  const now = Date.now()
  if (!force && now - watcher.lastCheckAt < watcher.visibilityThrottleMs) {
    return false
  }
  if (watcher.inFlightCheck) return watcher.inFlightCheck

  watcher.lastCheckAt = now
  const run = fetchAndProcessManifest({
    buildVersion: watcher.buildVersion,
    fetchFn: watcher.fetchFn,
    reload: watcher.reload,
    skipWaitingFallbackMs: watcher.skipWaitingFallbackMs,
    isWasmLoaded: watcher.isWasmLoaded,
  })
    .then((result) => result.updateDetected)
    .finally(() => {
      if (activeWatcher === watcher) watcher.inFlightCheck = null
    })

  watcher.inFlightCheck = run
  return run
}

export function startAppUpdateWatcher(
  options: AppUpdateWatcherOptions = {},
): () => void {
  const buildVersion = options.buildVersion ?? currentBuildVersion()
  if (!buildVersion || typeof window === 'undefined') {
    return () => {}
  }

  const watcher: ActiveWatcher = {
    buildVersion,
    fetchFn: options.fetchFn ?? fetch.bind(globalThis),
    reload: options.reload ?? (() => location.reload()),
    visibilityThrottleMs:
      options.visibilityThrottleMs ?? VISIBILITY_CHECK_THROTTLE_MS,
    skipWaitingFallbackMs:
      options.skipWaitingFallbackMs ?? SKIP_WAITING_FALLBACK_MS,
    startupCheckTimeoutMs:
      options.startupCheckTimeoutMs ?? STARTUP_UPDATE_CHECK_TIMEOUT_MS,
    isWasmLoaded: options.isWasmLoaded ?? defaultIsWasmLoaded,
    lastCheckAt: lastStartupCheckAt,
    inFlightCheck: null,
  }
  activeWatcher = watcher

  if ('serviceWorker' in navigator && !activeRegistration) {
    void navigator.serviceWorker
      .getRegistration()
      .then((registration) => {
        if (registration && activeWatcher === watcher) {
          watchServiceWorkerRegistration(registration)
        }
      })
      .catch(() => {})
  } else if (activeRegistration && !registrationCleanup) {
    watchServiceWorkerRegistration(activeRegistration)
  }

  const onVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      void checkForAppUpdate(false)
    }
  }
  const onOnline = () => {
    requestServiceWorkerCacheCheck()
    void checkForAppUpdate(true)
  }
  const onPreloadError = (event: Event) => {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    if (typeof event.preventDefault === 'function') event.preventDefault()
    if (!tryAutoApplyBeforeWasm(watcher.buildVersion, 'preload-error')) {
      appUpdateState.available = true
    }
    void checkForAppUpdate(true)
  }

  document.addEventListener('visibilitychange', onVisibilityChange)
  window.addEventListener('online', onOnline)
  window.addEventListener('vite:preloadError', onPreloadError)

  const pollIntervalMs = options.pollIntervalMs ?? PERIODIC_CHECK_INTERVAL_MS
  const interval = window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      void checkForAppUpdate(false)
    }
  }, pollIntervalMs)

  return () => {
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('online', onOnline)
    window.removeEventListener('vite:preloadError', onPreloadError)
    window.clearInterval(interval)
    if (activeWatcher === watcher) activeWatcher = null
    detachRegistrationWatcher()
  }
}

export function applyAppUpdate(options?: {
  reload?: () => void
  skipWaitingFallbackMs?: number
}): void {
  const reloadFn =
    options?.reload ?? activeWatcher?.reload ?? (() => location.reload())
  const fallbackMs =
    options?.skipWaitingFallbackMs ??
    activeWatcher?.skipWaitingFallbackMs ??
    SKIP_WAITING_FALLBACK_MS
  const waiting = activeRegistration?.waiting ?? waitingWorker

  if (
    waiting &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator
  ) {
    const swContainer = navigator.serviceWorker
    const onControllerChange = () => {
      window.clearTimeout(fallbackTimer)
      reloadOnce(reloadFn)
    }
    const fallbackTimer = window.setTimeout(() => {
      swContainer.removeEventListener('controllerchange', onControllerChange)
      reloadOnce(reloadFn)
    }, fallbackMs)
    swContainer.addEventListener('controllerchange', onControllerChange, {
      once: true,
    })
    waiting.postMessage({ type: 'SKIP_WAITING' })
    return
  }

  reloadOnce(reloadFn)
}

export function dismissAppUpdate(): void {
  dismissedVersion = detectedVersion
  dismissedWorker = activeRegistration?.waiting ?? waitingWorker
  dismissedBeforeVersionResolved = detectedVersion === null
  appUpdateState.available = false
}

export function resetAppUpdateStateForTests(): void {
  detachRegistrationWatcher()
  activeWatcher = null
  activeRegistration = null
  waitingWorker = null
  detectedVersion = null
  dismissedVersion = null
  dismissedWorker = null
  dismissedBeforeVersionResolved = false
  reloading = false
  startupPreWasmCheck = null
  lastStartupCheckAt = 0
  appUpdateState.available = false
  clearAutoUpdateGuard()
}
