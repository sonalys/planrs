export type ThemePreference = 'system' | 'light' | 'dark'
export type ResolvedTheme = 'light' | 'dark'

export const STORAGE_KEY = 'color-scheme'

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)'

function parseThemePreference(raw: string | null): ThemePreference {
  if (raw === 'light' || raw === 'dark') return raw
  return 'system'
}

function readStoredPreference(): ThemePreference {
  try {
    return parseThemePreference(localStorage.getItem(STORAGE_KEY))
  } catch {
    return 'system'
  }
}

function applyColorSchemeMeta(next: ThemePreference): void {
  if (typeof document === 'undefined') return
  let meta = document.querySelector<HTMLMetaElement>(
    'meta[name="color-scheme"]',
  )
  if (!meta) {
    if (!document.head) return
    meta = document.createElement('meta')
    meta.name = 'color-scheme'
    document.head.append(meta)
  }
  meta.content = next === 'system' ? 'light dark' : next
}

const initialPreference = readStoredPreference()
let preference = $state<ThemePreference>(initialPreference)
let systemTheme = $state<ResolvedTheme>('light')
let mediaQuery: MediaQueryList | null = null

function handleSystemThemeChange(event: MediaQueryListEvent): void {
  // FR-ASSISTIVE-016: never clear a stored explicit override when the OS theme
  // changes to match it; only update the observed system preference.
  systemTheme = event.matches ? 'dark' : 'light'
}

function attachMediaQuery(): void {
  if (
    typeof window === 'undefined' ||
    typeof window.matchMedia !== 'function'
  ) {
    mediaQuery = null
    systemTheme = 'light'
    return
  }
  const next = window.matchMedia(DARK_MEDIA_QUERY)
  if (!next) {
    mediaQuery = null
    systemTheme = 'light'
    return
  }
  if (mediaQuery && mediaQuery !== next) {
    mediaQuery.removeEventListener?.('change', handleSystemThemeChange)
  }
  if (mediaQuery !== next) {
    next.addEventListener?.('change', handleSystemThemeChange)
    mediaQuery = next
  }
  systemTheme = next.matches ? 'dark' : 'light'
}

function handleStorage(event: StorageEvent): void {
  if (event.storageArea) {
    try {
      if (event.storageArea !== localStorage) return
    } catch {
      // Blocked storage access must not prevent syncing from the event payload.
    }
  }
  if (event.key !== null && event.key !== STORAGE_KEY) return
  const next =
    event.key === STORAGE_KEY
      ? parseThemePreference(event.newValue)
      : readStoredPreference()
  preference = next
  applyColorSchemeMeta(next)
}

/**
 * Reactive theme preference state (FR-ASSISTIVE-016).
 * `preference` is the user's chosen mode; `systemTheme` tracks the OS media
 * query; `resolved` is the effective light/dark scheme.
 */
export const themeState = {
  get preference(): ThemePreference {
    return preference
  },
  get systemTheme(): ResolvedTheme {
    return systemTheme
  },
  get resolved(): ResolvedTheme {
    return preference === 'system' ? systemTheme : preference
  },
}

/**
 * Update the active theme preference, persist explicit Light/Dark overrides
 * (or remove the key for System), and sync `<meta name="color-scheme">`.
 */
export function setThemePreference(next: ThemePreference): void {
  preference = next
  try {
    if (next === 'system') {
      localStorage.removeItem(STORAGE_KEY)
    } else {
      localStorage.setItem(STORAGE_KEY, next)
    }
  } catch {
    // Blocked site data must not prevent updating the live page theme.
  }
  applyColorSchemeMeta(next)
}

/**
 * Re-read storage and the OS color-scheme query and sync `<meta name="color-scheme">`.
 * Primarily used by tests after resetting `localStorage` or stubbing `matchMedia`.
 */
export function syncThemeFromStorage(): void {
  preference = readStoredPreference()
  attachMediaQuery()
  applyColorSchemeMeta(preference)
}

if (typeof window !== 'undefined') {
  attachMediaQuery()
  applyColorSchemeMeta(initialPreference)
  window.addEventListener('storage', handleStorage)
  import.meta.hot?.dispose(() => {
    window.removeEventListener('storage', handleStorage)
    mediaQuery?.removeEventListener?.('change', handleSystemThemeChange)
    mediaQuery = null
  })
}
