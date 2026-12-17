import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  androidApkDownloadHref,
  getAndroidCapabilities,
  isAndroidNative,
  listenAndroidEvent,
  saveAndroidBlobFile,
} from './androidBridge'

function setCapacitor(value: unknown): void {
  Object.defineProperty(window, 'Capacitor', {
    value,
    configurable: true,
    writable: true,
  })
}

afterEach(() => {
  setCapacitor(undefined)
})

describe('androidBridge', () => {
  it('returns false on standard web browsers without Capacitor', () => {
    expect(isAndroidNative()).toBe(false)
  })

  it('detects Capacitor Android with PlanrsAndroid plugin', async () => {
    const getCapabilities = vi.fn().mockResolvedValue({
      bridgeVersion: 1,
      versionCode: 3,
      versionName: '0.3.0',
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
        PlanrsAndroid: { getCapabilities },
      },
    })

    expect(isAndroidNative()).toBe(true)
    const caps = await getAndroidCapabilities()
    expect(caps?.versionCode).toBe(3)
    expect(caps?.serverOrigin).toBe('https://notes.example.com')
  })

  it('builds preconfigured APK download links only for HTTPS origins', () => {
    expect(androidApkDownloadHref('https://notes.example.com/')).toBe(
      '/api/android/apk?origin=https%3A%2F%2Fnotes.example.com',
    )
    expect(androidApkDownloadHref('http://localhost:5173')).toBe(
      '/api/android/apk',
    )
  })

  it('registers and disposes plugin listeners cleanly', async () => {
    const remove = vi.fn()
    const listeners: Array<(payload: unknown) => void> = []
    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        PlanrsAndroid: {
          addListener: vi.fn((_name, fn: (payload: unknown) => void) => {
            listeners.push(fn)
            return Promise.resolve({ remove })
          }),
        },
      },
    })

    const received: unknown[] = []
    const stop = listenAndroidEvent('updateProgress', (payload) => {
      received.push(payload)
    })
    await Promise.resolve()
    listeners[0]?.({ status: 'downloading', percent: 45 })
    expect(received).toEqual([{ status: 'downloading', percent: 45 }])

    stop()
    expect(remove).toHaveBeenCalledTimes(1)
  })

  it('encodes blob files to base64 when saving natively', async () => {
    const saveDownloadedFile = vi.fn().mockResolvedValue({ saved: true })
    setCapacitor({
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: {
        PlanrsAndroid: { saveDownloadedFile },
      },
    })

    const saved = await saveAndroidBlobFile(
      new Blob(['hello planrs'], { type: 'text/plain' }),
      'note.txt',
    )
    expect(saved).toBe(true)
    expect(saveDownloadedFile).toHaveBeenCalledWith({
      filename: 'note.txt',
      mimeType: 'text/plain',
      base64Data: btoa('hello planrs'),
    })
  })
})
