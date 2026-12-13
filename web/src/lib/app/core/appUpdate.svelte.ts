/**
 * Detects newly deployed frontend builds and offers a standing update notice
 * (FR-NOTICE-020, FR-NOTICE-021 in `NoticeStack.spec.md`).
 *
 * Two independent signals catch updates cleanly whether or not a service
 * worker is active:
 *   A. Service worker lifecycle (`registration.waiting` or `updatefound` ->
 *      `installed` while another worker controls the page).
 *   B. `/sw-assets.json` `version` check on tab focus (`visibilitychange`),
 *      network recovery (`online`), periodic polling while visible, and
 *      Vite chunk load failures (`vite:preloadError`).
 */

export const UPDATE_NOTICE_MESSAGE = 'A new version of planrs is available.'
export const UPDATE_MANIFEST_URL = '/sw-assets.json'
export const VISIBILITY_CHECK_THROTTLE_MS = 60_000
export const PERIODIC_CHECK_INTERVAL_MS = 10 * 60_000
export const SKIP_WAITING_FALLBACK_MS = 1_500

class AppUpdateState {
  available = $state(false)
}

export const appUpdateState = new AppUpdateState()

/** The production build version baked into this bundle, or '' in dev/tests. */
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
}

interface ActiveWatcher {
  buildVersion: string
  fetchFn: typeof fetch
  reload: () => void
  visibilityThrottleMs: number
  skipWaitingFallbackMs: number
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

function noteWaitingWorker(worker: ServiceWorker | null): void {
  if (!worker) return
  waitingWorker = worker
  if (worker === dismissedWorker) return
  // If we already dismissed the manifest version currently advertised by the
  // server, confirm whether a newer build landed before re-showing the notice.
  if (dismissedVersion !== null && detectedVersion === dismissedVersion) {
    void checkForAppUpdate(true)
    return
  }
  appUpdateState.available = true
  // Learn the exact manifest version in the background so dismissing this
  // notice stays quiet for this build even across later manifest polls.
  if (activeWatcher) void checkForAppUpdate(true)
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

/**
 * Attaches lifecycle listeners to a registered service worker so a waiting
 * replacement build surfaces the standing update notice (FR-NOTICE-021).
 */
export function watchServiceWorkerRegistration(
  registration: ServiceWorkerRegistration,
): void {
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

/**
 * Fetches `/sw-assets.json` without browser caching and checks whether a newer
 * frontend build has been deployed. Returns true when a newer build was found.
 */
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
  const run = (async () => {
    try {
      const response = await watcher.fetchFn(UPDATE_MANIFEST_URL, {
        cache: 'no-store',
      })
      if (!response.ok) return false
      const manifest = (await response.json()) as { version?: unknown }
      const version =
        typeof manifest?.version === 'string' ? manifest.version.trim() : ''
      if (!version || version === watcher.buildVersion) return false

      detectedVersion = version
      if (activeRegistration) {
        void activeRegistration.update().catch(() => {
          // Best-effort refresh of the service worker alongside the manifest.
        })
      }
      if (dismissedBeforeVersionResolved) {
        dismissedBeforeVersionResolved = false
        dismissedVersion = version
        return true
      }
      if (version !== dismissedVersion) {
        appUpdateState.available = true
      }
      return true
    } catch {
      // Offline or transient failure: stay quiet and try again later.
      return false
    } finally {
      if (activeWatcher === watcher) watcher.inFlightCheck = null
    }
  })()

  watcher.inFlightCheck = run
  return run
}

/**
 * Starts watching for newly deployed production builds. No-ops in development
 * (when the build version is empty) unless a build version is explicitly
 * provided. Returns a teardown callback.
 */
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
    lastCheckAt: 0,
    inFlightCheck: null,
  }
  activeWatcher = watcher

  if ('serviceWorker' in navigator && !activeRegistration) {
    void navigator.serviceWorker
      .getRegistration()
      .then((registration) => {
        if (registration && activeWatcher === watcher && !activeRegistration) {
          watchServiceWorkerRegistration(registration)
        }
      })
      .catch(() => {
        // Service workers may be disabled by browser privacy settings.
      })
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
    // FR-SYNC-047: while offline, do not call `preventDefault()` because
    // Vite's preload helper swallows prevented rejections as `undefined`,
    // hiding offline chunk failures from lazy-route recovery UI.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    // A missing hashed chunk after a deploy should offer Update cleanly
    // rather than stranding the open tab with an uncaught preload error.
    if (typeof event.preventDefault === 'function') event.preventDefault()
    appUpdateState.available = true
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

/**
 * Activates a waiting service worker (if present) and reloads the page onto
 * the newly deployed build, guarding against double reloads (FR-NOTICE-021).
 */
export function applyAppUpdate(): void {
  const reloadFn = activeWatcher?.reload ?? (() => location.reload())
  const fallbackMs =
    activeWatcher?.skipWaitingFallbackMs ?? SKIP_WAITING_FALLBACK_MS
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

/**
 * Hides the standing update notice for the currently detected build version;
 * a still-newer deploy will surface the notice again (FR-NOTICE-021).
 */
export function dismissAppUpdate(): void {
  dismissedVersion = detectedVersion
  dismissedWorker = activeRegistration?.waiting ?? waitingWorker
  dismissedBeforeVersionResolved = detectedVersion === null
  appUpdateState.available = false
}

/** Resets module state between unit tests. */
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
  appUpdateState.available = false
}
