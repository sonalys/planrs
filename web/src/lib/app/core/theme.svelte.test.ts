import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ResolvedTheme,
  STORAGE_KEY,
  setThemePreference,
  syncThemeFromStorage,
  type ThemePreference,
  themeState,
  toggleThemePreference,
} from './theme.svelte'

/*
 * FR-ASSISTIVE-016: three-state theme preference persistence, FOUC-preventing
 * inline script, `<meta name="color-scheme">` syncing, retaining pinned
 * overrides across OS theme changes, cross-tab `storage` sync, and blocked
 * storage fallback.
 */

interface MockMediaQuery {
  mql: MediaQueryList
  dispatchChange: (matches: boolean) => void
}

function createMockMediaQuery(initialDark: boolean): MockMediaQuery {
  let matches = initialDark
  const listeners = new Set<(event: MediaQueryListEvent) => void>()
  const mql = {
    get matches() {
      return matches
    },
    media: '(prefers-color-scheme: dark)',
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
    ) => {
      if (type === 'change' && typeof listener === 'function') {
        listeners.add(listener as (event: MediaQueryListEvent) => void)
      }
    },
    removeEventListener: (
      type: string,
      listener: EventListenerOrEventListenerObject,
    ) => {
      if (type === 'change' && typeof listener === 'function') {
        listeners.delete(listener as (event: MediaQueryListEvent) => void)
      }
    },
    dispatchEvent: () => true,
  } as unknown as MediaQueryList

  return {
    mql,
    dispatchChange(nextDark: boolean) {
      matches = nextDark
      const event = {
        matches: nextDark,
        media: '(prefers-color-scheme: dark)',
      } as MediaQueryListEvent
      for (const listener of [...listeners]) {
        listener(event)
      }
    },
  }
}

function getColorSchemeMeta(): HTMLMetaElement | null {
  return document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]')
}

const originalMatchMedia = window.matchMedia

describe('theme preference store (FR-ASSISTIVE-016)', () => {
  let media: MockMediaQuery

  beforeEach(() => {
    localStorage.clear()
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    media = createMockMediaQuery(false)
    window.matchMedia = vi.fn(() => media.mql)
    syncThemeFromStorage()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    window.matchMedia = originalMatchMedia
    localStorage.clear()
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    syncThemeFromStorage()
  })

  // FR-ASSISTIVE-016
  it('defaults to system with light dark meta content and no stored key', () => {
    const preference: ThemePreference = themeState.preference
    const resolved: ResolvedTheme = themeState.resolved

    expect(preference).toBe('system')
    expect(themeState.systemTheme).toBe('light')
    expect(resolved).toBe('light')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })

  // FR-ASSISTIVE-016
  it('persists dark and light overrides and removes the key when returning to system', () => {
    setThemePreference('dark')
    expect(themeState.preference).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')

    setThemePreference('light')
    expect(themeState.preference).toBe('light')
    expect(themeState.resolved).toBe('light')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('light')
    expect(getColorSchemeMeta()?.content).toBe('light')

    setThemePreference('system')
    expect(themeState.preference).toBe('system')
    expect(themeState.resolved).toBe('light')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })

  // FR-ASSISTIVE-016
  it('updates systemTheme on OS changes without clearing a pinned override', () => {
    // Following system tracks live OS changes.
    media.dispatchChange(true)
    expect(themeState.systemTheme).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('light dark')

    media.dispatchChange(false)
    expect(themeState.systemTheme).toBe('light')
    expect(themeState.resolved).toBe('light')

    // Pin dark while OS is light, then flip OS to dark (matching override)
    // and back to light: the pinned dark override must remain stored.
    setThemePreference('dark')
    media.dispatchChange(true)
    expect(themeState.systemTheme).toBe('dark')
    expect(themeState.preference).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')

    media.dispatchChange(false)
    expect(themeState.systemTheme).toBe('light')
    expect(themeState.preference).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')

    // Same invariant for a pinned light override while OS toggles through light.
    media.dispatchChange(true)
    setThemePreference('light')
    media.dispatchChange(false)
    expect(themeState.preference).toBe('light')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('light')
    expect(getColorSchemeMeta()?.content).toBe('light')

    media.dispatchChange(true)
    expect(themeState.systemTheme).toBe('dark')
    expect(themeState.preference).toBe('light')
    expect(themeState.resolved).toBe('light')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('light')
    expect(getColorSchemeMeta()?.content).toBe('light')
  })

  // FR-ASSISTIVE-016
  it('syncs preference and meta across tabs via the storage event', () => {
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, newValue: 'dark' }),
    )
    expect(themeState.preference).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')

    // Unrelated storage keys must be ignored.
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'other-key', newValue: 'light' }),
    )
    expect(themeState.preference).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')

    // Removing the key in another tab returns to system.
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, newValue: null }),
    )
    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')

    // localStorage.clear() in another tab dispatches key === null.
    setThemePreference('light')
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })

  // FR-ASSISTIVE-016
  it('still applies the live theme when localStorage throws', () => {
    const blocked = new DOMException('Storage blocked', 'SecurityError')
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw blocked
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw blocked
    })
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw blocked
    })

    expect(() => syncThemeFromStorage()).not.toThrow()
    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')

    expect(() => setThemePreference('dark')).not.toThrow()
    expect(themeState.preference).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')

    expect(() => setThemePreference('system')).not.toThrow()
    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })

  // FR-ASSISTIVE-016
  it('treats unknown stored values as system', () => {
    localStorage.setItem(STORAGE_KEY, 'sepia')
    syncThemeFromStorage()

    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })

  // FR-ASSISTIVE-016
  it('includes a synchronous FOUC-preventing inline script immediately after the color-scheme meta in index.html', () => {
    const html = readFileSync(resolve('index.html'), 'utf8')
    const match = html.match(
      /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>\s*<script>([\s\S]*?)<\/script>/,
    )
    expect(match).not.toBeNull()
    const inlineScript = match?.[1] ?? ''
    expect(inlineScript).toContain("localStorage.getItem('color-scheme')")

    // Run the inline script against the jsdom document to confirm behavior.
    const runInline = new Function(inlineScript)

    localStorage.setItem(STORAGE_KEY, 'dark')
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    runInline()
    expect(getColorSchemeMeta()?.content).toBe('dark')

    localStorage.setItem(STORAGE_KEY, 'light')
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    runInline()
    expect(getColorSchemeMeta()?.content).toBe('light')

    localStorage.setItem(STORAGE_KEY, 'invalid')
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    runInline()
    expect(getColorSchemeMeta()?.content).toBe('light dark')

    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError')
    })
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    expect(() => runInline()).not.toThrow()
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })

  // FR-SESSION-009
  it('adopts color_scheme from a signed-out reload address when storage is empty', () => {
    window.history.replaceState(null, '', '/?signed_out=1&color_scheme=dark#/')
    try {
      syncThemeFromStorage()
      expect(themeState.preference).toBe('dark')
      expect(getColorSchemeMeta()?.content).toBe('dark')

      // Without signed_out, color_scheme in the URL is ignored.
      window.history.replaceState(null, '', '/?color_scheme=dark#/')
      syncThemeFromStorage()
      expect(themeState.preference).toBe('system')
      expect(getColorSchemeMeta()?.content).toBe('light dark')
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })

  // FR-SIDEBAR-085
  it('toggles between rendered schemes and removes storage when reverting to system', () => {
    // OS starts light, preference is system.
    toggleThemePreference()
    expect(themeState.preference).toBe('dark')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')

    // OS changes to dark and back to light: pinned dark override stays.
    media.dispatchChange(true)
    expect(themeState.preference).toBe('dark')
    media.dispatchChange(false)
    expect(themeState.preference).toBe('dark')

    // Toggling back toward light matches OS light -> removes key (system).
    toggleThemePreference()
    expect(themeState.preference).toBe('system')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })
})
