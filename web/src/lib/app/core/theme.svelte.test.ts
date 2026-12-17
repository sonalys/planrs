import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearThemePreview,
  loadThemes,
  type ResolvedTheme,
  resetThemeStateForSignOut,
  selectTheme,
  setThemeChromeSurface,
  setThemePreference,
  setThemePreview,
  STORAGE_KEY,
  syncThemeFromStorage,
  THEME_BOOT_STORAGE_KEY,
  type ThemePreference,
  themeState,
  toggleThemePreference,
} from './theme.svelte'
import { DEFAULT_THEME_MANIFEST } from '@/lib/models/theme/builtins'
import { workspace } from './connection.svelte'
import type { ThemeManifest, UserAppearance } from '@/lib/models/theme/schema'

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
    setThemeChromeSurface('workspace')
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    syncThemeFromStorage()
  })
  it('defaults to system with light dark meta content and no stored key', () => {
    const preference: ThemePreference = themeState.preference
    const resolved: ResolvedTheme = themeState.resolved

    expect(preference).toBe('system')
    expect(themeState.systemTheme).toBe('light')
    expect(resolved).toBe('light')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })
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
  it('updates systemTheme on OS changes without clearing a pinned override', () => {
    media.dispatchChange(true)
    expect(themeState.systemTheme).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('light dark')

    media.dispatchChange(false)
    expect(themeState.systemTheme).toBe('light')
    expect(themeState.resolved).toBe('light')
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
  it('syncs preference and meta across tabs via the storage event', () => {
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, newValue: 'dark' }),
    )
    expect(themeState.preference).toBe('dark')
    expect(themeState.resolved).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'other-key', newValue: 'light' }),
    )
    expect(themeState.preference).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, newValue: null }),
    )
    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')
    setThemePreference('light')
    localStorage.clear()
    window.dispatchEvent(new StorageEvent('storage', { key: null }))
    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })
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
  it('treats unknown stored values as system', () => {
    localStorage.setItem(STORAGE_KEY, 'sepia')
    syncThemeFromStorage()

    expect(themeState.preference).toBe('system')
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })
  it('includes a synchronous FOUC-preventing inline script immediately after the color-scheme meta in index.html', () => {
    const html = readFileSync(resolve('index.html'), 'utf8')
    const match = html.match(
      /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>\s*<script>([\s\S]*?)<\/script>/,
    )
    expect(match).not.toBeNull()
    const inlineScript = match?.[1] ?? ''
    expect(inlineScript).toContain("localStorage.getItem('color-scheme')")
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
  it('adopts color_scheme from a signed-out reload address when storage is empty', () => {
    window.history.replaceState(null, '', '/?signed_out=1&color_scheme=dark#/')
    try {
      syncThemeFromStorage()
      expect(themeState.preference).toBe('dark')
      expect(getColorSchemeMeta()?.content).toBe('dark')
      window.history.replaceState(null, '', '/?color_scheme=dark#/')
      syncThemeFromStorage()
      expect(themeState.preference).toBe('system')
      expect(getColorSchemeMeta()?.content).toBe('light dark')
    } finally {
      window.history.replaceState(null, '', '/')
    }
  })
  it('toggles between rendered schemes and removes storage when reverting to system', () => {
    toggleThemePreference()
    expect(themeState.preference).toBe('dark')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')
    media.dispatchChange(true)
    expect(themeState.preference).toBe('dark')
    media.dispatchChange(false)
    expect(themeState.preference).toBe('dark')
    toggleThemePreference()
    expect(themeState.preference).toBe('system')
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull()
    expect(getColorSchemeMeta()?.content).toBe('light dark')
  })
  it('pins effectiveScheme for single-scheme themes without clearing stored preference and hydrates boot cache in index.html', () => {
    setThemePreference('light')
    const darkOnly: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.midnight',
      name: 'Midnight',
      version: '1.0.0',
      schemes: 'dark',
      variants: {
        dark: {
          tokens: {
            '--bg': '#0c111b',
            '--accent': '#38bdf8',
          },
        },
      },
    }

    setThemePreview(darkOnly)
    expect(themeState.effectiveScheme).toBe('dark')
    expect(themeState.schemeLocked).toBe('dark')
    expect(getColorSchemeMeta()?.content).toBe('dark')
    expect(localStorage.getItem(STORAGE_KEY)).toBe('light')

    clearThemePreview()
    expect(themeState.effectiveScheme).toBe('light')
    expect(themeState.schemeLocked).toBeNull()
    expect(getColorSchemeMeta()?.content).toBe('light')
    const html = readFileSync(resolve('index.html'), 'utf8')
    const match = html.match(
      /<meta\s+name="color-scheme"\s+content="light dark"\s*\/?>\s*<script>([\s\S]*?)<\/script>/,
    )
    const runInline = new Function(match?.[1] ?? '')
    localStorage.setItem(
      THEME_BOOT_STORAGE_KEY,
      JSON.stringify({
        lockedScheme: 'dark',
        dark: {
          css: '@layer theme { :root { --accent: #38bdf8; } }',
          themeColor: '#0c111b',
        },
      }),
    )
    document.head.innerHTML =
      '<meta name="color-scheme" content="light dark" />'
    runInline()
    const bootCss =
      document.getElementById('planrs-theme-boot')?.textContent ?? ''
    expect(bootCss).toContain('@layer tokens, theme;')
    expect(bootCss).toContain('--accent: #38bdf8')
    expect(getColorSchemeMeta()?.content).toBe('dark')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#0c111b')

    localStorage.removeItem(THEME_BOOT_STORAGE_KEY)
    localStorage.setItem(STORAGE_KEY, 'dark')
    document.head.innerHTML =
      '<link rel="manifest" href="/manifest.webmanifest" /><meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" /><meta name="theme-color" content="#252525" media="(prefers-color-scheme: dark)" /><meta name="color-scheme" content="light dark" />'
    runInline()
    const collapsedMetas = document.querySelectorAll<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    expect(collapsedMetas).toHaveLength(1)
    expect(collapsedMetas[0]?.getAttribute('media')).toBeNull()
    expect(collapsedMetas[0]?.content).toBe('#252525')
    expect(
      document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.getAttribute('href'),
    ).toBe('/manifest.webmanifest?theme_color=%23252525&background_color=%23252525')

    resetThemeStateForSignOut()
    expect(localStorage.getItem(THEME_BOOT_STORAGE_KEY)).toBeNull()
  })
  it('syncs opaque theme-color for notification/navigation bars across schemes, surface tints, and auth shell mode', () => {
    const html = readFileSync(resolve('index.html'), 'utf8')
    expect(html).toMatch(
      /<meta[\s\S]*?name="theme-color"[\s\S]*?content="#ffffff"[\s\S]*?media="\(prefers-color-scheme: light\)"/,
    )
    expect(html).toMatch(
      /<meta[\s\S]*?name="theme-color"[\s\S]*?content="#252525"[\s\S]*?media="\(prefers-color-scheme: dark\)"/,
    )

    document.head.innerHTML =
      '<link rel="manifest" href="/manifest.webmanifest" /><meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" /><meta name="theme-color" content="#252525" media="(prefers-color-scheme: dark)" /><meta name="color-scheme" content="light dark" />'
    setThemePreference('dark')
    const afterDark = document.querySelectorAll<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    expect(afterDark).toHaveLength(1)
    expect(afterDark[0]?.getAttribute('media')).toBeNull()
    expect(afterDark[0]?.content).toBe('#252525')
    expect(
      document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.getAttribute('href'),
    ).toBe('/manifest.webmanifest?theme_color=%23252525&background_color=%23252525')

    setThemeChromeSurface('shell')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#171717')

    setThemePreference('light')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#f5f5f2')

    setThemeChromeSurface('workspace')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#ffffff')

    const metaBeforeAccent = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    const manifestBeforeAccent = document.querySelector<HTMLLinkElement>(
      'link[rel="manifest"]',
    )
    setThemePreview(DEFAULT_THEME_MANIFEST, { accent: 'rose' }, 'dark')
    const metaAfterAccent = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    const manifestAfterAccent = document.querySelector<HTMLLinkElement>(
      'link[rel="manifest"]',
    )
    const neutralRoseDark = metaAfterAccent?.content ?? ''
    expect(neutralRoseDark).toMatch(/^#[0-9a-f]{6}$/)
    expect(neutralRoseDark).not.toBe('#252525')
    expect(metaAfterAccent).not.toBe(metaBeforeAccent)
    expect(manifestAfterAccent).not.toBe(manifestBeforeAccent)
    expect(manifestAfterAccent?.getAttribute('href')).toBe(
      `/manifest.webmanifest?theme_color=${encodeURIComponent(neutralRoseDark)}&background_color=${encodeURIComponent(neutralRoseDark)}`,
    )

    setThemePreview(
      DEFAULT_THEME_MANIFEST,
      { accent: 'rose', surface_tint: 'subtle' },
      'dark',
    )
    const subtleDark =
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content ?? ''
    expect(subtleDark).toMatch(/^#[0-9a-f]{6}$/)
    expect(subtleDark).not.toBe('#252525')
    expect(
      document.querySelector<HTMLLinkElement>('link[rel="manifest"]')?.getAttribute('href'),
    ).toBe(
      `/manifest.webmanifest?theme_color=${encodeURIComponent(subtleDark)}&background_color=${encodeURIComponent(subtleDark)}`,
    )

    setThemePreview(
      DEFAULT_THEME_MANIFEST,
      { accent: 'rose', surface_tint: 'rich' },
      'dark',
    )
    const richDark =
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content ?? ''
    expect(richDark).toMatch(/^#[0-9a-f]{6}$/)
    expect(richDark).not.toBe('#252525')
    expect(richDark).not.toBe('#171717')

    setThemeChromeSurface('shell')
    const richDarkShell =
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content ?? ''
    expect(richDarkShell).toMatch(/^#[0-9a-f]{6}$/)
    expect(richDarkShell).not.toBe(richDark)
    expect(richDarkShell).not.toBe('#171717')

    setThemeChromeSurface('workspace')
    clearThemePreview()
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
        ?.content,
    ).toBe('#ffffff')
  })
  it('replaces the theme-color meta node when color changes and keeps apple status bar style synced', () => {
    document.head.innerHTML =
      '<link rel="manifest" href="/manifest.webmanifest" /><meta name="apple-mobile-web-app-status-bar-style" content="default" /><meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)" /><meta name="theme-color" content="#252525" media="(prefers-color-scheme: dark)" /><meta name="color-scheme" content="light dark" />'
    const initialLightMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    const appleMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-status-bar-style"]',
    )

    setThemePreference('dark')
    const darkMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    expect(darkMeta).not.toBeNull()
    expect(darkMeta).not.toBe(initialLightMeta)
    expect(darkMeta?.getAttribute('media')).toBeNull()
    expect(darkMeta?.content).toBe('#252525')
    expect(appleMeta?.content).toBe('black-translucent')

    setThemePreference('dark')
    expect(
      document.querySelector<HTMLMetaElement>('meta[name="theme-color"]'),
    ).toBe(darkMeta)

    setThemePreference('light')
    const lightMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    expect(lightMeta).not.toBeNull()
    expect(lightMeta).not.toBe(darkMeta)
    expect(lightMeta?.content).toBe('#ffffff')
    expect(appleMeta?.content).toBe('default')

    const customMidnight: ThemeManifest = {
      schema: 'planrs:theme@1',
      id: 'planrs-test.apple-bar-dark',
      name: 'Midnight',
      version: '1.0.0',
      schemes: 'dark',
      variants: {
        dark: {
          tokens: {
            '--bg': '#0c111b',
            '--page': '#121826',
            '--topbar-bg-opaque': '#121826',
          },
        },
      },
    }
    setThemePreview(customMidnight)
    const midnightMeta = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )
    expect(midnightMeta).not.toBe(lightMeta)
    expect(midnightMeta?.content).toBe('#121826')
    expect(appleMeta?.content).toBe('black-translucent')

    clearThemePreview()
    expect(appleMeta?.content).toBe('default')
  })
  it('guards concurrent appearance updates against out-of-order responses', async () => {
    vi.spyOn(workspace, 'themeCatalog').mockResolvedValue({
      workspace_default_id: null,
      themes: [],
    })
    vi.spyOn(workspace, 'myAppearance').mockResolvedValue({
      theme_selection: 'default',
      theme_installation_id: null,
      theme_options: {},
      custom_theme: null,
    })
    await loadThemes({ signedIn: true })

    let resolveFirst!: (val: UserAppearance) => void
    let resolveSecond!: (val: UserAppearance) => void
    const updateSpy = vi
      .spyOn(workspace, 'updateMyAppearance')
      .mockImplementationOnce(
        () =>
          new Promise<UserAppearance>((res) => {
            resolveFirst = res
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<UserAppearance>((res) => {
            resolveSecond = res
          }),
      )

    const p1 = selectTheme('installed', 'first-id')
    const p2 = selectTheme('default', null)
    resolveSecond({
      theme_selection: 'default',
      theme_installation_id: null,
      theme_options: {},
      custom_theme: null,
    })
    await p2
    resolveFirst({
      theme_selection: 'installed',
      theme_installation_id: 'first-id',
      theme_options: {},
      custom_theme: null,
    })
    await p1

    expect(updateSpy).toHaveBeenCalledTimes(2)
    expect(themeState.appearance.theme_selection).toBe('default')
    expect(themeState.appearance.theme_installation_id).toBeNull()
  })
})
