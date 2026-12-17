import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  androidAppState,
  androidUpdateNoticeMessage,
  checkForAndroidRelease,
  dismissAndroidApkUpdate,
  installAndroidApkUpdate,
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

    dismissAndroidApkUpdate()
    expect(androidAppState.updateDismissed).toBe(true)
    stop()
  })
})
