export interface BeforeInstallPromptEvent extends Event {
  readonly platforms?: readonly string[]
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>
  prompt(): Promise<void>
}

interface PwaNavigator {
  standalone?: boolean
  setAppBadge?: (contents?: number) => Promise<void>
  clearAppBadge?: () => Promise<void>
}

class PwaState {
  installed = $state(false)
  canInstall = $state(false)
  installing = $state(false)
  storagePersisted = $state<boolean | null>(null)
}

export const pwaState = new PwaState()

const STANDALONE_QUERY = '(display-mode: standalone)'

let deferredPrompt: BeforeInstallPromptEvent | null = null
let persistenceRequested = false
let lastAppliedBadgeCount: number | null = null

function isStandaloneDisplay(): boolean {
  if (typeof window === 'undefined') return false
  const nav = navigator as PwaNavigator
  if (nav.standalone === true) return true
  if (typeof window.matchMedia === 'function') {
    return window.matchMedia(STANDALONE_QUERY).matches
  }
  return false
}

export function startPwaWatcher(): () => void {
  if (typeof window === 'undefined') return () => {}

  pwaState.installed = isStandaloneDisplay()
  if (pwaState.installed) {
    deferredPrompt = null
    pwaState.canInstall = false
  }

  const mediaQuery =
    typeof window.matchMedia === 'function'
      ? window.matchMedia(STANDALONE_QUERY)
      : null

  const onDisplayModeChange = (event: MediaQueryListEvent) => {
    const standalone = event.matches || isStandaloneDisplay()
    pwaState.installed = standalone
    if (standalone) {
      deferredPrompt = null
      pwaState.canInstall = false
    }
  }

  const onBeforeInstallPrompt = (event: Event) => {
    const installEvent = event as BeforeInstallPromptEvent
    if (typeof installEvent.prompt !== 'function') return
    installEvent.preventDefault()
    if (isStandaloneDisplay()) {
      deferredPrompt = null
      pwaState.canInstall = false
      return
    }
    deferredPrompt = installEvent
    pwaState.canInstall = true
  }

  const onAppInstalled = () => {
    deferredPrompt = null
    pwaState.canInstall = false
    pwaState.installing = false
    pwaState.installed = true
  }

  mediaQuery?.addEventListener('change', onDisplayModeChange)
  window.addEventListener('beforeinstallprompt', onBeforeInstallPrompt)
  window.addEventListener('appinstalled', onAppInstalled)

  return () => {
    mediaQuery?.removeEventListener('change', onDisplayModeChange)
    window.removeEventListener('beforeinstallprompt', onBeforeInstallPrompt)
    window.removeEventListener('appinstalled', onAppInstalled)
  }
}

export async function promptInstall(): Promise<
  'accepted' | 'dismissed' | 'unavailable'
> {
  const prompt = deferredPrompt
  if (!prompt || pwaState.installing) return 'unavailable'

  pwaState.installing = true
  try {
    await prompt.prompt()
    const choice = await prompt.userChoice
    deferredPrompt = null
    pwaState.canInstall = false
    if (choice.outcome === 'accepted') {
      pwaState.installed = true
      return 'accepted'
    }
    return 'dismissed'
  } catch {
    deferredPrompt = null
    pwaState.canInstall = false
    return 'unavailable'
  } finally {
    pwaState.installing = false
  }
}

export async function refreshStoragePersistence(): Promise<boolean | null> {
  if (typeof navigator === 'undefined') return null
  const persisted = navigator.storage?.persisted
  if (typeof persisted !== 'function') return null
  try {
    const result = await persisted.call(navigator.storage)
    pwaState.storagePersisted = result
    return result
  } catch {
    return null
  }
}

export async function requestPersistentStorage(): Promise<boolean | null> {
  if (typeof navigator === 'undefined') return null
  const storage = navigator.storage
  if (!storage) return null
  const already = await refreshStoragePersistence()
  if (already === true) return true
  if (persistenceRequested) return pwaState.storagePersisted
  if (typeof storage.persist !== 'function') return already
  persistenceRequested = true
  try {
    const granted = await storage.persist()
    pwaState.storagePersisted = granted
    return granted
  } catch {
    return pwaState.storagePersisted
  }
}

export function syncAppBadge(unreadCount: number): void {
  if (typeof navigator === 'undefined') return
  const nav = navigator as PwaNavigator
  if (typeof nav.setAppBadge !== 'function') return

  const count =
    Number.isFinite(unreadCount) && unreadCount > 0
      ? Math.floor(unreadCount)
      : 0
  if (lastAppliedBadgeCount === count) return
  lastAppliedBadgeCount = count

  if (count > 0) {
    void Promise.resolve(nav.setAppBadge(count)).catch(() => {})
  } else if (typeof nav.clearAppBadge === 'function') {
    void Promise.resolve(nav.clearAppBadge()).catch(() => {})
  } else {
    void Promise.resolve(nav.setAppBadge(0)).catch(() => {})
  }
}

export function resetPwaStateForTests(): void {
  deferredPrompt = null
  persistenceRequested = false
  lastAppliedBadgeCount = null
  pwaState.installed = false
  pwaState.canInstall = false
  pwaState.installing = false
  pwaState.storagePersisted = null
}
