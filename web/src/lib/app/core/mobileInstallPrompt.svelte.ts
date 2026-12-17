import { isAndroidNative } from '@/lib/utils/androidBridge'
import { androidAppState } from './androidApp.svelte'
import { pwaState, promptInstall } from './pwa.svelte'

const MOBILE_INSTALL_SUGGESTED_KEY = 'planrs:mobile-install-suggested'

class MobileInstallPromptState {
  dismissed = $state(false)
  seenBefore = $state(false)
}

export const mobileInstallPromptState = new MobileInstallPromptState()

function readSeenFlag(): boolean {
  try {
    return localStorage.getItem(MOBILE_INSTALL_SUGGESTED_KEY) === '1'
  } catch {
    return false
  }
}

function writeSeenFlag(): void {
  try {
    localStorage.setItem(MOBILE_INSTALL_SUGGESTED_KEY, '1')
  } catch {}
}

function isAndroidBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  return /Android/i.test(navigator.userAgent || '')
}

function isMobileBrowser(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  if (/Android|iPhone|iPad|iPod/i.test(ua)) return true
  if (
    navigator.platform === 'MacIntel' &&
    (navigator.maxTouchPoints ?? 0) > 1
  ) {
    return true
  }
  if (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function'
  ) {
    return (
      window.matchMedia('(pointer: coarse)').matches &&
      window.matchMedia('(max-width: 860px)').matches
    )
  }
  return false
}

export function initMobileInstallPrompt(): void {
  mobileInstallPromptState.seenBefore = readSeenFlag()
  mobileInstallPromptState.dismissed = mobileInstallPromptState.seenBefore
}

export function shouldSuggestMobileInstall(signedIn: boolean): boolean {
  if (!signedIn) return false
  if (mobileInstallPromptState.dismissed || mobileInstallPromptState.seenBefore) {
    return false
  }
  if (isAndroidNative() || pwaState.installed) return false
  if (!isMobileBrowser()) return false
  if (isAndroidBrowser() && androidAppState.latestRelease !== null) return true
  if (pwaState.canInstall) return true
  return pwaState.manualInstallPlatform !== null
}

export function markMobileInstallPromptShown(): void {
  writeSeenFlag()
}

export function mobileInstallPromptMessage(): string {
  if (isAndroidBrowser() && androidAppState.latestRelease !== null) {
    return 'Install the planrs Android app for widgets, notifications, and a native experience.'
  }
  if (pwaState.canInstall) {
    return 'Install planrs on your home screen for a faster app experience.'
  }
  if (pwaState.manualInstallPlatform === 'ios') {
    return 'Install planrs: tap Share, then Add to Home Screen.'
  }
  return 'Install planrs from your browser menu for a faster app experience.'
}

export function mobileInstallPromptActionLabel(): string | null {
  if (isAndroidBrowser() && androidAppState.latestRelease !== null) {
    return 'Download APK'
  }
  if (pwaState.canInstall) {
    return 'Install'
  }
  return null
}

export async function acceptMobileInstallPrompt(): Promise<void> {
  dismissMobileInstallPrompt()
  if (isAndroidBrowser() && androidAppState.latestRelease !== null) {
    const url = androidAppState.latestRelease.download_url || '/api/android/apk'
    if (typeof document !== 'undefined') {
      const link = document.createElement('a')
      link.href = url
      link.download = 'planrs.apk'
      link.rel = 'noopener'
      document.body.appendChild(link)
      link.click()
      link.remove()
    }
    return
  }
  if (pwaState.canInstall) {
    await promptInstall()
  }
}

export function dismissMobileInstallPrompt(): void {
  mobileInstallPromptState.dismissed = true
  mobileInstallPromptState.seenBefore = true
  writeSeenFlag()
}

export function resetMobileInstallPromptForTests(): void {
  mobileInstallPromptState.dismissed = false
  mobileInstallPromptState.seenBefore = false
  try {
    localStorage.removeItem(MOBILE_INSTALL_SUGGESTED_KEY)
  } catch {}
}
