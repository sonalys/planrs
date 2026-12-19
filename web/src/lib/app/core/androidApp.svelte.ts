import {
  type AndroidCapabilities,
  type AndroidReleaseInfo,
  type AndroidUpdateProgress,
  downloadAndInstallAndroidApk,
  getAndroidCapabilities,
  isAndroidNative,
  listenAndroidEvent,
  openAndroidServerSwitcher,
} from '@/lib/utils/androidBridge'

export const RELEASE_CHECK_THROTTLE_MS = 60_000
export const PERIODIC_RELEASE_CHECK_INTERVAL_MS = 10 * 60_000
const CAPABILITIES_RETRY_DELAY_MS = 2_000

class AndroidAppState {
  native = $state(false)
  versionCode = $state(0)
  versionName = $state('')
  serverOrigin = $state('')
  latestRelease = $state<AndroidReleaseInfo | null>(null)
  updateAvailable = $state(false)
  updateDismissed = $state(false)
  updateChecking = $state(false)
  updateStatus = $state<AndroidUpdateProgress['status']>('idle')
  updatePercent = $state(0)
  updateError = $state('')
}

export const androidAppState = new AndroidAppState()

let lastCheckedAt = 0
let inFlightCheck: Promise<AndroidReleaseInfo | null> | null = null
let inFlightCapabilities: Promise<AndroidCapabilities | null> | null = null
let dismissedVersionCode: number | null = null

function parseRelease(raw: unknown): AndroidReleaseInfo | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  const versionCode =
    typeof rec.version_code === 'number' && Number.isInteger(rec.version_code)
      ? rec.version_code
      : 0
  const versionName =
    typeof rec.version_name === 'string' ? rec.version_name.trim() : ''
  const sha256 = typeof rec.sha256 === 'string' ? rec.sha256.trim() : ''
  const size =
    typeof rec.size === 'number' && Number.isFinite(rec.size) ? rec.size : 0
  const downloadUrl =
    typeof rec.download_url === 'string' && rec.download_url.trim()
      ? rec.download_url.trim()
      : '/api/android/apk'
  if (versionCode <= 0 || !versionName || sha256.length !== 64 || size <= 0) {
    return null
  }
  return {
    version_code: versionCode,
    version_name: versionName,
    sha256,
    size,
    min_sdk: typeof rec.min_sdk === 'number' ? rec.min_sdk : undefined,
    published_at:
      typeof rec.published_at === 'string' ? rec.published_at : undefined,
    download_url: downloadUrl,
  }
}

function syncUpdateAvailability(): void {
  const parsed = androidAppState.latestRelease
  if (
    parsed &&
    androidAppState.native &&
    androidAppState.versionCode > 0 &&
    parsed.version_code > androidAppState.versionCode
  ) {
    androidAppState.updateAvailable = true
    if (dismissedVersionCode !== parsed.version_code) {
      androidAppState.updateDismissed = false
    }
    if (androidAppState.updateStatus === 'installing') {
      androidAppState.updateStatus = 'idle'
    }
  } else {
    androidAppState.updateAvailable = false
  }
}

async function ensureAndroidCapabilities(): Promise<AndroidCapabilities | null> {
  if (!isAndroidNative()) return null
  androidAppState.native = true
  if (androidAppState.versionCode > 0) {
    return null
  }
  if (inFlightCapabilities) return inFlightCapabilities
  const run = getAndroidCapabilities()
    .then((caps) => {
      if (caps) {
        androidAppState.versionCode = caps.versionCode
        androidAppState.versionName = caps.versionName
        androidAppState.serverOrigin = caps.serverOrigin
        syncUpdateAvailability()
      }
      return caps
    })
    .finally(() => {
      if (inFlightCapabilities === run) inFlightCapabilities = null
    })
  inFlightCapabilities = run
  return run
}

export async function checkForAndroidRelease(
  force = false,
): Promise<AndroidReleaseInfo | null> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return androidAppState.latestRelease
  }
  if (isAndroidNative()) {
    androidAppState.native = true
  }
  const now = Date.now()
  const missingCapabilities =
    androidAppState.native && androidAppState.versionCode <= 0
  if (
    !force &&
    !missingCapabilities &&
    now - lastCheckedAt < RELEASE_CHECK_THROTTLE_MS
  ) {
    return androidAppState.latestRelease
  }
  if (inFlightCheck) return inFlightCheck
  lastCheckedAt = now
  androidAppState.updateChecking = true
  const run = (async () => {
    try {
      if (androidAppState.native && androidAppState.versionCode <= 0) {
        await ensureAndroidCapabilities()
      }
      const response = await fetch('/api/android/release', {
        cache: 'no-store',
      })
      if (!response.ok) {
        if (response.status === 404) {
          androidAppState.latestRelease = null
          androidAppState.updateAvailable = false
        }
        return null
      }
      const parsed = parseRelease(await response.json())
      androidAppState.latestRelease = parsed
      syncUpdateAvailability()
      return parsed
    } catch {
      return androidAppState.latestRelease
    }
  })()
  inFlightCheck = run
  void run.finally(() => {
    androidAppState.updateChecking = false
    if (inFlightCheck === run) inFlightCheck = null
  })
  return run
}

export async function installAndroidApkUpdate(): Promise<void> {
  const release = androidAppState.latestRelease
  if (!release || !androidAppState.native) return
  if (
    androidAppState.updateStatus === 'downloading' ||
    androidAppState.updateStatus === 'verifying'
  ) {
    return
  }
  androidAppState.updateError = ''
  androidAppState.updateStatus = 'downloading'
  androidAppState.updatePercent = 0
  try {
    await downloadAndInstallAndroidApk(release)
  } catch (error) {
    androidAppState.updateStatus = 'error'
    androidAppState.updateError =
      error instanceof Error && error.message.trim()
        ? error.message.trim()
        : 'Could not download the Android update.'
  }
}

export function dismissAndroidApkUpdate(): void {
  dismissedVersionCode = androidAppState.latestRelease?.version_code ?? null
  androidAppState.updateDismissed = true
}

export async function switchAndroidServer(): Promise<void> {
  await openAndroidServerSwitcher()
}

export function androidUpdateActionBusy(): boolean {
  return (
    androidAppState.updateStatus === 'downloading' ||
    androidAppState.updateStatus === 'verifying'
  )
}

export function androidUpdateActionLabel(): string {
  if (androidAppState.updateStatus === 'downloading') {
    return `${androidAppState.updatePercent}%`
  }
  if (androidAppState.updateStatus === 'verifying') {
    return 'Verifying…'
  }
  if (androidAppState.updateStatus === 'installing') {
    return 'Installing…'
  }
  if (androidAppState.updateStatus === 'error') {
    return 'Retry'
  }
  return 'Update'
}

export function androidUpdateNoticeMessage(): string {
  const version = androidAppState.latestRelease?.version_name
  if (androidAppState.updateStatus === 'downloading') {
    return `Downloading planrs ${version ?? ''} (${androidAppState.updatePercent}%)…`
  }
  if (androidAppState.updateStatus === 'verifying') {
    return 'Verifying Android update…'
  }
  if (androidAppState.updateStatus === 'permission_required') {
    return 'Allow installing apps from planrs in Android settings, then return to finish updating.'
  }
  if (androidAppState.updateStatus === 'error' && androidAppState.updateError) {
    return androidAppState.updateError
  }
  return version
    ? `Android app update v${version} is available.`
    : 'A new Android app version is available.'
}

export function isAndroidBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Android/i.test(navigator.userAgent || '')
}

export function startAndroidAppWatcher(): () => void {
  if (typeof window === 'undefined') return () => {}
  const native = isAndroidNative()
  androidAppState.native = native

  if (!native) {
    if (isAndroidBrowser()) void checkForAndroidRelease(true)
    return () => {}
  }

  let disposed = false
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  void ensureAndroidCapabilities().then((caps) => {
    if (disposed) return
    if (caps) {
      void checkForAndroidRelease(true)
      return
    }
    retryTimer = setTimeout(() => {
      retryTimer = null
      if (!disposed) void checkForAndroidRelease(true)
    }, CAPABILITIES_RETRY_DELAY_MS)
  })

  const stopProgress = listenAndroidEvent<AndroidUpdateProgress>(
    'updateProgress',
    (payload) => {
      if (!payload || typeof payload !== 'object') return
      androidAppState.updateStatus = payload.status
      if (
        typeof payload.percent === 'number' &&
        Number.isFinite(payload.percent)
      ) {
        androidAppState.updatePercent = Math.max(
          0,
          Math.min(100, Math.round(payload.percent)),
        )
      }
      if (payload.status === 'error') {
        androidAppState.updateError =
          payload.message?.trim() || 'Could not install the Android update.'
      } else {
        androidAppState.updateError = ''
      }
    },
  )

  const onVisibility = () => {
    if (document.visibilityState === 'visible') {
      void checkForAndroidRelease(false)
    }
  }
  const onFocus = () => {
    void checkForAndroidRelease(false)
  }
  const onOnline = () => {
    void checkForAndroidRelease(true)
  }

  const interval = window.setInterval(() => {
    if (document.visibilityState === 'visible') {
      void checkForAndroidRelease(false)
    }
  }, PERIODIC_RELEASE_CHECK_INTERVAL_MS)

  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('focus', onFocus)
  window.addEventListener('online', onOnline)

  return () => {
    disposed = true
    if (retryTimer !== null) clearTimeout(retryTimer)
    window.clearInterval(interval)
    stopProgress()
    document.removeEventListener('visibilitychange', onVisibility)
    window.removeEventListener('focus', onFocus)
    window.removeEventListener('online', onOnline)
  }
}

export function resetAndroidAppStateForTests(): void {
  lastCheckedAt = 0
  inFlightCheck = null
  inFlightCapabilities = null
  dismissedVersionCode = null
  androidAppState.native = false
  androidAppState.versionCode = 0
  androidAppState.versionName = ''
  androidAppState.serverOrigin = ''
  androidAppState.latestRelease = null
  androidAppState.updateAvailable = false
  androidAppState.updateDismissed = false
  androidAppState.updateChecking = false
  androidAppState.updateStatus = 'idle'
  androidAppState.updatePercent = 0
  androidAppState.updateError = ''
}
