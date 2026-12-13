import {
  ThemeProblemsError,
  themesApi,
  type UpdateAppearancePayload,
} from '@/lib/api/themes'
import { NetworkError } from '@/lib/api/client'
import {
  DEFAULT_THEME_ID,
  DEFAULT_THEME_MANIFEST,
  hasCustomDefaultOptions,
} from '@/lib/models/theme/builtins'
import {
  compileThemeCss,
  DEFAULT_DARK_THEME_COLOR,
  DEFAULT_LIGHT_THEME_COLOR,
  resolveEffectiveScheme,
} from '@/lib/models/theme/compiler'
import {
  type CatalogTheme,
  MAX_BOOT_CSS_BYTES,
  type ThemeCatalog,
  type ThemeManifest,
  type ThemeOptionValues,
  type ThemeScheme,
  type ThemeSelection,
  type UserAppearance,
} from '@/lib/models/theme/schema'
import type { ResolvedTheme, ThemePreference } from '@/lib/storage/jsonCache'

export type { ResolvedTheme, ThemePreference }

export const STORAGE_KEY = 'color-scheme'
export const SIGN_OUT_THEME_PARAM = 'color_scheme'
export const THEME_BOOT_STORAGE_KEY = 'planrs:theme-boot'
const THEME_CATALOG_STORAGE_KEY = 'planrs:theme-catalog'
const THEME_APPEARANCE_STORAGE_KEY = 'planrs:theme-appearance'

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)'
const RUNTIME_STYLE_ID = 'planrs-theme'
const BOOT_STYLE_ID = 'planrs-theme-boot'

const EMPTY_APPEARANCE: UserAppearance = {
  theme_selection: 'default',
  theme_installation_id: null,
  theme_options: {},
  custom_theme: null,
}

interface ThemePreviewOverride {
  manifest: ThemeManifest | null
  options: ThemeOptionValues
  schemeOverride: ThemeScheme | null
  banner: boolean
}

interface BootThemeCache {
  lockedScheme?: ThemeScheme | null
  light?: { css: string; themeColor: string }
  dark?: { css: string; themeColor: string }
}

export function parseExplicitTheme(raw: string | null): ResolvedTheme | null {
  if (raw === 'light' || raw === 'dark') return raw
  return null
}

function parseThemePreference(raw: string | null): ThemePreference {
  return parseExplicitTheme(raw) ?? 'system'
}

function readStoredPreference(): ThemePreference {
  try {
    const stored = parseExplicitTheme(localStorage.getItem(STORAGE_KEY))
    if (stored) return stored
  } catch {
    // Fall through to any signed-out reload carry-over parameter.
  }
  // FR-SESSION-009: a sign-out reload may carry the explicit color scheme in
  // the URL past `Clear-Site-Data: "storage"`.
  if (typeof location !== 'undefined') {
    const params = new URLSearchParams(location.search)
    if (params.has('signed_out')) {
      const carried = parseExplicitTheme(params.get(SIGN_OUT_THEME_PARAM))
      if (carried) return carried
    }
  }
  return 'system'
}

function readStoredJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return null
    return JSON.parse(raw) as T
  } catch {
    return null
  }
}

function writeStoredJson(key: string, value: unknown): void {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, JSON.stringify(value))
    }
  } catch {
    // Blocked or full storage must not break live theme rendering.
  }
}

function applyColorSchemeMeta(
  pref: ThemePreference,
  lockedScheme: ThemeScheme | null,
): void {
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
  meta.content = lockedScheme ?? (pref === 'system' ? 'light dark' : pref)
}

function applyThemeColorMeta(color: string | null): void {
  if (typeof document === 'undefined' || !document.head) return
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')
  if (!color) {
    meta?.remove()
    return
  }
  if (!meta) {
    meta = document.createElement('meta')
    meta.name = 'theme-color'
    document.head.append(meta)
  }
  meta.content = color
}

let adoptedSheet: CSSStyleSheet | null = null

function notifyThemeChanged(): void {
  if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
    window.dispatchEvent(new CustomEvent('planrs:theme-change'))
  }
}

function applyThemeStylesheet(css: string): void {
  if (typeof document === 'undefined') return
  document.getElementById(BOOT_STYLE_ID)?.remove()

  const canAdopt =
    typeof CSSStyleSheet !== 'undefined' &&
    typeof CSSStyleSheet.prototype.replaceSync === 'function' &&
    Array.isArray(document.adoptedStyleSheets)

  if (canAdopt) {
    try {
      if (!adoptedSheet) {
        adoptedSheet = new CSSStyleSheet()
      }
      adoptedSheet.replaceSync(css)
      const current = document.adoptedStyleSheets
      const present = current.includes(adoptedSheet)
      if (css && !present) {
        document.adoptedStyleSheets = [...current, adoptedSheet]
      } else if (!css && present) {
        document.adoptedStyleSheets = current.filter((s) => s !== adoptedSheet)
      }
      document.getElementById(RUNTIME_STYLE_ID)?.remove()
      notifyThemeChanged()
      return
    } catch {
      // Fall back to <style> element if adoptedStyleSheets is restricted.
    }
  }

  let style = document.getElementById(RUNTIME_STYLE_ID) as HTMLStyleElement | null
  if (!css) {
    style?.remove()
    notifyThemeChanged()
    return
  }
  if (!style) {
    if (!document.head) return
    style = document.createElement('style')
    style.id = RUNTIME_STYLE_ID
    document.head.append(style)
  }
  style.textContent = css
  notifyThemeChanged()
}

function stripWallpaperFromManifest(manifest: ThemeManifest): ThemeManifest {
  const stripVariant = (tokens?: Record<string, string>) => {
    if (!tokens || !('--shell-bg-image' in tokens)) return tokens
    const copy = { ...tokens }
    delete copy['--shell-bg-image']
    return copy
  }
  return {
    ...manifest,
    variants: {
      light: manifest.variants.light
        ? { tokens: stripVariant(manifest.variants.light.tokens) ?? {} }
        : manifest.variants.light,
      dark: manifest.variants.dark
        ? { tokens: stripVariant(manifest.variants.dark.tokens) ?? {} }
        : manifest.variants.dark,
    },
  }
}

function writeBootCache(
  manifest: ThemeManifest | null,
  options: ThemeOptionValues,
  resolvedScheme: ThemeScheme,
): void {
  if (
    !manifest ||
    (manifest.id === DEFAULT_THEME_ID && !hasCustomDefaultOptions(options))
  ) {
    writeStoredJson(THEME_BOOT_STORAGE_KEY, null)
    return
  }
  const lockedScheme: ThemeScheme | null =
    manifest.schemes === 'light' || manifest.schemes === 'dark'
      ? manifest.schemes
      : null

  const encodeBoth = (target: ThemeManifest): string => {
    const payload: BootThemeCache = { lockedScheme }
    if (target.schemes === 'both' || target.schemes === 'light') {
      const compiled = compileThemeCss(target, 'light', options)
      payload.light = { css: compiled.css, themeColor: compiled.themeColor }
    }
    if (target.schemes === 'both' || target.schemes === 'dark') {
      const compiled = compileThemeCss(target, 'dark', options)
      payload.dark = { css: compiled.css, themeColor: compiled.themeColor }
    }
    return JSON.stringify(payload)
  }

  let encoded = encodeBoth(manifest)
  if (encoded.length > MAX_BOOT_CSS_BYTES) {
    // Strip large inline wallpaper first so theme colors/glass still boot FOUC-free.
    const withoutWallpaper = stripWallpaperFromManifest(manifest)
    encoded = encodeBoth(withoutWallpaper)
    if (encoded.length > MAX_BOOT_CSS_BYTES) {
      const active = compileThemeCss(withoutWallpaper, resolvedScheme, options)
      const compact: BootThemeCache = {
        lockedScheme,
        [active.effectiveScheme]: {
          css: active.css,
          themeColor: active.themeColor,
        },
      }
      encoded = JSON.stringify(compact)
      if (encoded.length > MAX_BOOT_CSS_BYTES) {
        writeStoredJson(THEME_BOOT_STORAGE_KEY, null)
        return
      }
    }
  }

  try {
    localStorage.setItem(THEME_BOOT_STORAGE_KEY, encoded)
  } catch {
    // Ignore quota or storage security errors.
  }
}

const initialPreference = readStoredPreference()
let preference = $state<ThemePreference>(initialPreference)
let systemTheme = $state<ResolvedTheme>('light')
let mediaQuery: MediaQueryList | null = null

let catalog = $state<CatalogTheme[]>([])
let workspaceDefaultId = $state<string | null>(null)
let appearance = $state<UserAppearance>(structuredClone(EMPTY_APPEARANCE))
let signedInContext = $state(false)
let themesLoaded = $state(false)
let savingAppearance = $state(false)
let appearanceError = $state('')
let previewOverride = $state<ThemePreviewOverride | null>(null)
let loadGeneration = 0
let saveGeneration = 0

function resolvePersistedActive(): {
  key: string
  name: string
  manifest: ThemeManifest | null
  options: ThemeOptionValues
} {
  if (!signedInContext) {
    if (workspaceDefaultId) {
      const wsDefault = catalog.find((t) => t.id === workspaceDefaultId)
      if (wsDefault) {
        return {
          key: wsDefault.id,
          name: wsDefault.name,
          manifest: wsDefault.manifest,
          options: {},
        }
      }
    }
    return {
      key: 'default',
      name: 'Default',
      manifest: DEFAULT_THEME_MANIFEST,
      options: {},
    }
  }

  if (
    appearance.theme_selection === 'custom' &&
    appearance.custom_theme
  ) {
    return {
      key: 'custom',
      name: appearance.custom_theme.name || 'Custom Theme',
      manifest: appearance.custom_theme,
      options: appearance.theme_options.custom ?? {},
    }
  }

  if (
    appearance.theme_selection === 'installed' &&
    appearance.theme_installation_id
  ) {
    const match = catalog.find(
      (t) => t.id === appearance.theme_installation_id,
    )
    if (match) {
      return {
        key: match.id,
        name: match.name,
        manifest: match.manifest,
        options: appearance.theme_options[match.id] ?? {},
      }
    }
    // Fall back to workspace default if selected theme was disabled/removed.
    if (workspaceDefaultId) {
      const wsDefault = catalog.find((t) => t.id === workspaceDefaultId)
      if (wsDefault) {
        return {
          key: wsDefault.id,
          name: wsDefault.name,
          manifest: wsDefault.manifest,
          options: appearance.theme_options[wsDefault.id] ?? {},
        }
      }
    }
  }

  return {
    key: 'default',
    name: 'Default',
    manifest: DEFAULT_THEME_MANIFEST,
    options: appearance.theme_options.default ?? {},
  }
}

function getEffectiveManifestAndOptions(): {
  manifest: ThemeManifest | null
  options: ThemeOptionValues
  schemeOverride: ThemeScheme | null
} {
  if (previewOverride) {
    return {
      manifest: previewOverride.manifest,
      options: previewOverride.options,
      schemeOverride: previewOverride.schemeOverride,
    }
  }
  const active = resolvePersistedActive()
  return {
    manifest: active.manifest,
    options: active.options,
    schemeOverride: null,
  }
}

function resolvedUserScheme(): ResolvedTheme {
  return preference === 'system' ? systemTheme : preference
}

function applyActiveTheme(): void {
  const userScheme = resolvedUserScheme()
  const { manifest, options, schemeOverride } = getEffectiveManifestAndOptions()

  const isUncustomizedDefault =
    !manifest ||
    (manifest.id === DEFAULT_THEME_ID && !hasCustomDefaultOptions(options))

  if (isUncustomizedDefault) {
    applyThemeStylesheet('')
    applyColorSchemeMeta(preference, schemeOverride)
    if (typeof document !== 'undefined') {
      const existingTc = document.querySelector('meta[name="theme-color"]')
      if (existingTc) {
        applyThemeColorMeta(
          (schemeOverride ?? userScheme) === 'dark'
            ? DEFAULT_DARK_THEME_COLOR
            : DEFAULT_LIGHT_THEME_COLOR,
        )
      }
    }
    if (!previewOverride) {
      writeBootCache(null, {}, userScheme)
    }
    return
  }

  const lockedScheme: ThemeScheme | null =
    manifest.schemes === 'light' || manifest.schemes === 'dark'
      ? manifest.schemes
      : schemeOverride
  const compiled = compileThemeCss(manifest, lockedScheme ?? userScheme, options)
  applyThemeStylesheet(compiled.css)
  applyColorSchemeMeta(preference, lockedScheme)
  applyThemeColorMeta(compiled.themeColor)
  if (!previewOverride) {
    writeBootCache(manifest, options, userScheme)
  }
}

function handleSystemThemeChange(event: MediaQueryListEvent): void {
  // FR-ASSISTIVE-016: never clear a stored explicit override when the OS theme
  // changes to match it; only update the observed system preference.
  systemTheme = event.matches ? 'dark' : 'light'
  applyActiveTheme()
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
  if (event.key === THEME_APPEARANCE_STORAGE_KEY && signedInContext) {
    const stored = readStoredJson<UserAppearance>(THEME_APPEARANCE_STORAGE_KEY)
    if (stored) {
      appearance = stored
      applyActiveTheme()
    }
    return
  }
  if (event.key !== null && event.key !== STORAGE_KEY) return
  const next =
    event.key === STORAGE_KEY
      ? parseThemePreference(event.newValue)
      : readStoredPreference()
  preference = next
  applyActiveTheme()
}

/**
 * Reactive theme preference & runtime state (FR-ASSISTIVE-016, FR-THEME-005,
 * FR-THEME-020–022).
 */
export const themeState = {
  get preference(): ThemePreference {
    return preference
  },
  get systemTheme(): ResolvedTheme {
    return systemTheme
  },
  get resolved(): ResolvedTheme {
    return resolvedUserScheme()
  },
  get effectiveScheme(): ThemeScheme {
    const { manifest, schemeOverride } = getEffectiveManifestAndOptions()
    return resolveEffectiveScheme(manifest, schemeOverride ?? resolvedUserScheme())
  },
  get schemeLocked(): ThemeScheme | null {
    const { manifest } = getEffectiveManifestAndOptions()
    if (!manifest) return null
    return manifest.schemes === 'light' || manifest.schemes === 'dark'
      ? manifest.schemes
      : null
  },
  get catalog(): CatalogTheme[] {
    return catalog
  },
  get workspaceDefaultId(): string | null {
    return workspaceDefaultId
  },
  get appearance(): UserAppearance {
    return appearance
  },
  get activeManifest(): ThemeManifest | null {
    return getEffectiveManifestAndOptions().manifest
  },
  get activeKey(): string {
    return resolvePersistedActive().key
  },
  get activeName(): string {
    return resolvePersistedActive().name
  },
  get activeOptions(): ThemeOptionValues {
    return getEffectiveManifestAndOptions().options
  },
  get persistedActiveOptions(): ThemeOptionValues {
    return resolvePersistedActive().options
  },
  get persistedActiveManifest(): ThemeManifest | null {
    return resolvePersistedActive().manifest
  },
  get previewing(): boolean {
    return previewOverride !== null
  },
  get previewBanner(): boolean {
    return Boolean(previewOverride?.banner)
  },
  get loaded(): boolean {
    return themesLoaded
  },
  get saving(): boolean {
    return savingAppearance
  },
  get error(): string {
    return appearanceError
  },
}

/**
 * Update the active device color-scheme preference (`System` / `Light` / `Dark`),
 * persist explicit Light/Dark overrides (or remove the key for System), and sync
 * `<meta name="color-scheme">` and any active theme variant.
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
  applyActiveTheme()
}

/**
 * Two-state theme toggle for space-constrained surfaces without a Settings
 * panel (FR-SIDEBAR-085).
 */
export function toggleThemePreference(): void {
  const target: ResolvedTheme =
    themeState.resolved === 'dark' ? 'light' : 'dark'
  setThemePreference(target === themeState.systemTheme ? 'system' : target)
}

/**
 * Re-read storage and the OS color-scheme query and sync `<meta name="color-scheme">`.
 * Primarily used by tests after resetting `localStorage` or stubbing `matchMedia`.
 */
export function syncThemeFromStorage(): void {
  preference = readStoredPreference()
  attachMediaQuery()
  applyActiveTheme()
}

function hydrateFromLocalCache(signedIn: boolean): void {
  const cachedCatalog = readStoredJson<ThemeCatalog>(THEME_CATALOG_STORAGE_KEY)
  if (cachedCatalog && Array.isArray(cachedCatalog.themes)) {
    catalog = cachedCatalog.themes
    workspaceDefaultId = cachedCatalog.workspace_default_id ?? null
  }
  if (signedIn) {
    const cachedAppearance = readStoredJson<UserAppearance>(
      THEME_APPEARANCE_STORAGE_KEY,
    )
    if (cachedAppearance) {
      appearance = cachedAppearance
    }
  } else {
    appearance = structuredClone(EMPTY_APPEARANCE)
  }
  applyActiveTheme()
}

/**
 * Loads the enabled workspace theme catalog and (when signed in) the user's
 * synced appearance preferences (`FR-THEME-020`, `FR-THEME-021`).
 */
export async function loadThemes(options: { signedIn: boolean }): Promise<void> {
  const generation = ++loadGeneration
  signedInContext = options.signedIn
  hydrateFromLocalCache(options.signedIn)
  try {
    if (options.signedIn) {
      const [freshCatalog, freshAppearance] = await Promise.all([
        themesApi.catalog(),
        themesApi.getMyAppearance(),
      ])
      if (generation !== loadGeneration) return
      catalog = freshCatalog.themes
      workspaceDefaultId = freshCatalog.workspace_default_id
      appearance = freshAppearance
      writeStoredJson(THEME_CATALOG_STORAGE_KEY, freshCatalog)
      writeStoredJson(THEME_APPEARANCE_STORAGE_KEY, freshAppearance)
    } else {
      const freshCatalog = await themesApi.catalog()
      if (generation !== loadGeneration) return
      catalog = freshCatalog.themes
      workspaceDefaultId = freshCatalog.workspace_default_id
      appearance = structuredClone(EMPTY_APPEARANCE)
      writeStoredJson(THEME_CATALOG_STORAGE_KEY, freshCatalog)
    }
    themesLoaded = true
    applyActiveTheme()
  } catch {
    // Offline or transient network failures keep the cached theme active.
    themesLoaded = true
  }
}

/** Refreshes the theme catalog after an admin installs, updates, or removes a theme. */
export async function refreshThemeCatalog(): Promise<void> {
  try {
    const freshCatalog = await themesApi.catalog()
    catalog = freshCatalog.themes
    workspaceDefaultId = freshCatalog.workspace_default_id
    writeStoredJson(THEME_CATALOG_STORAGE_KEY, freshCatalog)
    applyActiveTheme()
  } catch {
    // Keep existing catalog when offline.
  }
}

async function persistAppearance(
  optimistic: UserAppearance,
  payload: UpdateAppearancePayload,
): Promise<string | null> {
  const gen = ++saveGeneration
  const previous = $state.snapshot(appearance) as UserAppearance
  appearance = optimistic
  appearanceError = ''
  savingAppearance = true
  applyActiveTheme()
  writeStoredJson(THEME_APPEARANCE_STORAGE_KEY, optimistic)

  if (!signedInContext) {
    if (gen === saveGeneration) {
      savingAppearance = false
    }
    return null
  }

  try {
    const saved = await themesApi.updateMyAppearance(payload)
    if (gen !== saveGeneration) return null
    appearance = saved
    writeStoredJson(THEME_APPEARANCE_STORAGE_KEY, saved)
    applyActiveTheme()
    return null
  } catch (error) {
    if (gen !== saveGeneration) return null
    if (error instanceof NetworkError) {
      appearanceError = 'Saved locally; will apply here until reconnected.'
      return null
    }
    appearance = previous
    writeStoredJson(THEME_APPEARANCE_STORAGE_KEY, previous)
    applyActiveTheme()
    const message =
      error instanceof ThemeProblemsError || error instanceof Error
        ? error.message
        : String(error)
    appearanceError = message
    return message
  } finally {
    if (gen === saveGeneration) {
      savingAppearance = false
    }
  }
}

/** Activates Default, an enabled installed theme, or the user's personal custom theme. */
export function selectTheme(
  selection: ThemeSelection,
  installationId: string | null = null,
): Promise<string | null> {
  clearThemePreview()
  const next: UserAppearance = {
    ...appearance,
    theme_selection: selection,
    theme_installation_id: selection === 'installed' ? installationId : null,
  }
  return persistAppearance(next, {
    theme_selection: next.theme_selection,
    theme_installation_id: next.theme_installation_id,
  })
}

/** Updates one declarative option value for a theme key and applies immediately. */
export function setThemeOption(
  themeKey: string,
  optionKey: string,
  value: string | boolean,
): Promise<string | null> {
  previewOverride = null
  const nextOptions: Record<string, ThemeOptionValues> = {
    ...appearance.theme_options,
    [themeKey]: {
      ...(appearance.theme_options[themeKey] ?? {}),
      [optionKey]: value,
    },
  }
  const next: UserAppearance = {
    ...appearance,
    theme_options: nextOptions,
  }
  return persistAppearance(next, { theme_options: nextOptions })
}

/** Resets all saved declarative option overrides for `themeKey`. */
export function resetThemeOptions(themeKey: string): Promise<string | null> {
  previewOverride = null
  const nextOptions = { ...appearance.theme_options }
  delete nextOptions[themeKey]
  const next: UserAppearance = {
    ...appearance,
    theme_options: nextOptions,
  }
  return persistAppearance(next, { theme_options: nextOptions })
}

/** Saves (and optionally activates) the user's personal custom theme (`FR-THEME-021`, `031`). */
export function saveCustomTheme(
  manifest: ThemeManifest,
  activate = true,
): Promise<string | null> {
  clearThemePreview()
  const next: UserAppearance = {
    ...appearance,
    theme_selection: activate ? 'custom' : appearance.theme_selection,
    theme_installation_id: activate ? null : appearance.theme_installation_id,
    custom_theme: manifest,
  }
  return persistAppearance(next, {
    theme_selection: next.theme_selection,
    theme_installation_id: next.theme_installation_id,
    custom_theme: manifest,
  })
}

/** Deletes the user's personal custom theme, returning to Default if active. */
export function deleteCustomTheme(): Promise<string | null> {
  clearThemePreview()
  const wasCustom = appearance.theme_selection === 'custom'
  const next: UserAppearance = {
    ...appearance,
    theme_selection: wasCustom ? 'default' : appearance.theme_selection,
    theme_installation_id: wasCustom ? null : appearance.theme_installation_id,
    custom_theme: null,
  }
  return persistAppearance(next, {
    theme_selection: next.theme_selection,
    theme_installation_id: next.theme_installation_id,
    custom_theme: null,
  })
}

/**
 * Temporarily previews a theme manifest (e.g. while browsing the Theme Store
 * or editing in Theme Studio) without persisting to storage or server.
 */
export function setThemePreview(
  manifest: ThemeManifest | null,
  options: ThemeOptionValues = {},
  schemeOverride: ThemeScheme | null = null,
  previewOptions?: { banner?: boolean },
): void {
  previewOverride = {
    manifest,
    options,
    schemeOverride,
    banner: previewOptions?.banner ?? true,
  }
  applyActiveTheme()
}

/** Ends any temporary live preview and restores the user's saved theme. */
export function clearThemePreview(): void {
  if (!previewOverride) return
  previewOverride = null
  applyActiveTheme()
}

/** Clears account-scoped theme state in memory and pre-paint cache on sign-out (`FR-SESSION-009`). */
export function resetThemeStateForSignOut(): void {
  loadGeneration += 1
  saveGeneration += 1
  signedInContext = false
  previewOverride = null
  catalog = []
  workspaceDefaultId = null
  appearance = structuredClone(EMPTY_APPEARANCE)
  appearanceError = ''
  savingAppearance = false
  themesLoaded = false
  writeStoredJson(THEME_BOOT_STORAGE_KEY, null)
  writeStoredJson(THEME_CATALOG_STORAGE_KEY, null)
  writeStoredJson(THEME_APPEARANCE_STORAGE_KEY, null)
  applyActiveTheme()
}

if (typeof window !== 'undefined') {
  attachMediaQuery()
  // Preserve pre-paint `#planrs-theme-boot` and `planrs:theme-boot` cache
  // until `loadThemes()` hydrates so reloads remain zero-FOUC (FR-THEME-022).
  if (typeof document === 'undefined' || !document.getElementById(BOOT_STYLE_ID)) {
    applyColorSchemeMeta(initialPreference, null)
  }
  window.addEventListener('storage', handleStorage)
  import.meta.hot?.dispose(() => {
    window.removeEventListener('storage', handleStorage)
    mediaQuery?.removeEventListener?.('change', handleSystemThemeChange)
    mediaQuery = null
  })
}
