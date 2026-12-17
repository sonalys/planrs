import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  androidAppState,
  resetAndroidAppStateForTests,
} from './androidApp.svelte'
import {
  acceptMobileInstallPrompt,
  dismissMobileInstallPrompt,
  initMobileInstallPrompt,
  markMobileInstallPromptShown,
  mobileInstallPromptActionLabel,
  mobileInstallPromptMessage,
  resetMobileInstallPromptForTests,
  shouldSuggestMobileInstall,
} from './mobileInstallPrompt.svelte'
import { pwaState, resetPwaStateForTests } from './pwa.svelte'

function setUserAgent(ua: string): void {
  Object.defineProperty(navigator, 'userAgent', {
    value: ua,
    configurable: true,
  })
}

describe('mobileInstallPrompt', () => {
  const originalUa = navigator.userAgent

  beforeEach(() => {
    resetAndroidAppStateForTests()
    resetPwaStateForTests()
    resetMobileInstallPromptForTests()
    Object.defineProperty(window, 'Capacitor', {
      value: undefined,
      configurable: true,
    })
  })

  afterEach(() => {
    setUserAgent(originalUa)
    resetAndroidAppStateForTests()
    resetPwaStateForTests()
    resetMobileInstallPromptForTests()
  })

  it('suggests Android APK download once on mobile Android browser', () => {
    setUserAgent(
      'Mozilla/5.0 (Linux; Android 15; SM-S906B) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36',
    )
    androidAppState.latestRelease = {
      version_code: 42,
      version_name: '0.1.0+42',
      sha256: 'a'.repeat(64),
      size: 1024,
      download_url: '/api/android/apk',
    }
    initMobileInstallPrompt()

    expect(shouldSuggestMobileInstall(false)).toBe(false)
    expect(shouldSuggestMobileInstall(true)).toBe(true)
    expect(mobileInstallPromptActionLabel()).toBe('Download APK')
    expect(mobileInstallPromptMessage()).toContain('Android app')

    markMobileInstallPromptShown()
    initMobileInstallPrompt()
    expect(shouldSuggestMobileInstall(true)).toBe(false)
  })

  it('does not suggest install on desktop browsers or inside native Android app', () => {
    setUserAgent(
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    )
    pwaState.canInstall = true
    initMobileInstallPrompt()
    expect(shouldSuggestMobileInstall(true)).toBe(false)

    setUserAgent(
      'Mozilla/5.0 (Linux; Android 15; SM-S906B) AppleWebKit/537.36 Mobile Safari/537.36',
    )
    Object.defineProperty(window, 'Capacitor', {
      value: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: { PlanrsAndroid: {} },
      },
      configurable: true,
    })
    expect(shouldSuggestMobileInstall(true)).toBe(false)
  })

  it('suggests iOS Add to Home Screen once and dismisses cleanly', async () => {
    setUserAgent(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
    )
    pwaState.manualInstallPlatform = 'ios'
    initMobileInstallPrompt()

    expect(shouldSuggestMobileInstall(true)).toBe(true)
    expect(mobileInstallPromptActionLabel()).toBeNull()
    expect(mobileInstallPromptMessage()).toContain('Add to Home Screen')

    dismissMobileInstallPrompt()
    expect(shouldSuggestMobileInstall(true)).toBe(false)

    resetMobileInstallPromptForTests()
    setUserAgent(
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36',
    )
    androidAppState.latestRelease = {
      version_code: 42,
      version_name: '0.1.0+42',
      sha256: 'b'.repeat(64),
      size: 2048,
      download_url: '/api/android/apk',
    }
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => {})
    await acceptMobileInstallPrompt()
    expect(clickSpy).toHaveBeenCalledOnce()
    expect(shouldSuggestMobileInstall(true)).toBe(false)
    clickSpy.mockRestore()
  })
})
