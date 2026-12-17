import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  androidAppState,
  androidUpdateActionBusy,
  androidUpdateActionLabel,
  androidUpdateNoticeMessage,
  checkForAndroidRelease,
  dismissAndroidApkUpdate,
  installAndroidApkUpdate,
  PERIODIC_RELEASE_CHECK_INTERVAL_MS,
  RELEASE_CHECK_THROTTLE_MS,
  resetAndroidAppStateForTests,
  startAndroidAppWatcher,
} from './androidApp.svelte'

function setCapacitor(value: unknown): void {
  Object.defineProperty(window, 'Capacitor', {
    value,
    configurable: true,
    writable: true,
  })
}

const VALID_SHA = 'a'.repeat(64)

beforeEach(() => {
  resetAndroidAppStateForTests()
})

afterEach(() => {
  setCapacitor(undefined)
  vi.restoreAllMocks()
  resetAndroidAppStateForTests()
})

describe('androidApp watcher and self-updater', () => {
  it('fetches latest APK release on web so Settings can offer download', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          version_code: 2,
          version_name: '0.2.0',
          sha256: VALID_SHA,
          size: 4096,
          download_url: '/api/android/apk',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const release = await checkForAndroidRelease(true)
    expect(release?.version_code).toBe(2)
    expect(androidAppState.latestRelease?.version_name).toBe('0.2.0')
    expect(androidAppState.updateAvailable).toBe(false)
  })

  it('detects newer APK version inside Capacitor Android and triggers native installer', async () => {
    const downloadAndInstallApk = vi.fn().mockResolvedValue(undefined)
    const progressListeners: Array<(payload: unknown) => void> = []
    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        PlanrsAndroid: {
          getCapabilities: vi.fn().mockResolvedValue({
            bridgeVersion: 1,
            versionCode: 1,
            versionName: '0.1.0',
            serverOrigin: 'https://notes.example.com',
            unifiedPush: true,
            workManager: true,
            widgets: true,
            oidcCustomTab: true,
            apkUpdater: true,
          }),
          downloadAndInstallApk,
          addListener: vi.fn((event, fn: (payload: unknown) => void) => {
            if (event === 'updateProgress') progressListeners.push(fn)
            return { remove: vi.fn() }
          }),
        },
      },
    })

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          version_code: 3,
          version_name: '0.3.0',
          sha256: VALID_SHA,
          size: 8192,
          download_url: '/api/android/apk',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const stop = startAndroidAppWatcher()
    await vi.waitFor(() => {
      expect(androidAppState.updateAvailable).toBe(true)
    })
    expect(androidUpdateNoticeMessage()).toContain('v0.3.0')

    await installAndroidApkUpdate()
    expect(downloadAndInstallApk).toHaveBeenCalledWith({
      versionCode: 3,
      versionName: '0.3.0',
      sha256: VALID_SHA,
      size: 8192,
      downloadUrl: '/api/android/apk',
    })

    progressListeners[0]?.({ status: 'downloading', percent: 62 })
    expect(androidAppState.updatePercent).toBe(62)
    expect(androidUpdateNoticeMessage()).toContain('62%')
    expect(androidUpdateActionLabel()).toBe('62%')
    expect(androidUpdateActionBusy()).toBe(true)

    progressListeners[0]?.({ status: 'verifying', percent: 100 })
    expect(androidUpdateActionLabel()).toBe('Verifying…')
    expect(androidUpdateActionBusy()).toBe(true)

    progressListeners[0]?.({ status: 'error', message: 'Network dropped' })
    expect(androidUpdateActionLabel()).toBe('Retry')
    expect(androidUpdateActionBusy()).toBe(false)

    dismissAndroidApkUpdate()
    expect(androidAppState.updateDismissed).toBe(true)
    stop()
  })

  it('recovers when initial capabilities call fails and polls periodically for newer APK releases', async () => {
    vi.useFakeTimers()
    try {
      const getCapabilities = vi
        .fn()
        .mockRejectedValueOnce(new Error('bridge warming up'))
        .mockResolvedValue({
          bridgeVersion: 1,
          versionCode: 10,
          versionName: '0.1.0+10',
          serverOrigin: 'https://notes.example.com',
          unifiedPush: true,
          workManager: true,
          widgets: true,
          oidcCustomTab: true,
          apkUpdater: true,
        })
      setCapacitor({
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          PlanrsAndroid: {
            getCapabilities,
            addListener: vi.fn(() => ({ remove: vi.fn() })),
          },
        },
      })

      let serverCode = 10
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(
          JSON.stringify({
            version_code: serverCode,
            version_name: `0.1.0+${serverCode}`,
            sha256: VALID_SHA,
            size: 8192,
            download_url: '/api/android/apk',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      )

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: 'visible',
      })

      const stop = startAndroidAppWatcher()
      await vi.advanceTimersByTimeAsync(2_100)
      expect(androidAppState.versionCode).toBe(10)
      expect(androidAppState.updateAvailable).toBe(false)

      serverCode = 12
      await vi.advanceTimersByTimeAsync(PERIODIC_RELEASE_CHECK_INTERVAL_MS)
      expect(androidAppState.updateAvailable).toBe(true)
      expect(androidAppState.updateDismissed).toBe(false)
      expect(androidUpdateNoticeMessage()).toContain('v0.1.0+12')

      dismissAndroidApkUpdate()
      expect(androidAppState.updateDismissed).toBe(true)

      serverCode = 13
      await vi.advanceTimersByTimeAsync(RELEASE_CHECK_THROTTLE_MS)
      window.dispatchEvent(new Event('focus'))
      await vi.waitFor(() => {
        expect(androidAppState.latestRelease?.version_code).toBe(13)
      })
      expect(androidAppState.updateAvailable).toBe(true)
      expect(androidAppState.updateDismissed).toBe(false)
      expect(fetchSpy).toHaveBeenCalledTimes(3)
      stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
