import {
  ThemeProblemsError,
  type UpdateAppearancePayload,
} from '@/lib/api/themes'
import { setAndroidSystemBars } from '@/lib/utils/androidBridge'
import {
  DEFAULT_THEME_ID,
  defaultThemeManifest,
  hasCustomDefaultOptions,
} from '@/lib/models/theme/builtins'
import { hasWasmBridge } from '@/lib/models/wasmBridge'
import {
  compileThemeCss,
  DEFAULT_DARK_SHELL_THEME_COLOR,
  DEFAULT_DARK_THEME_COLOR,
  DEFAULT_LIGHT_SHELL_THEME_COLOR,
  DEFAULT_LIGHT_THEME_COLOR,
  resolveEffectiveScheme,
} from '@/lib/models/theme/compiler'
import {
  type CatalogTheme,
  MAX_BOOT_CSS_BYTES,
  type ThemeManifest,
  type ThemeOptionValues,
  type ThemeScheme,
  type ThemeSelection,
  type UserAppearance,
} from '@/lib/models/theme/schema'
import type { ResolvedTheme, ThemePreference } from '@/lib/storage/jsonCache'
import { workspace } from './connection.svelte'

export type { ResolvedTheme, ThemePreference }

export const STORAGE_KEY = 'color-scheme'
export const SIGN_OUT_THEME_PARAM = 'color_scheme'
export const THEME_BOOT_STORAGE_KEY = 'planrs:theme-boot'

const DARK_MEDIA_QUERY = '(prefers-color-scheme: dark)'
const RUNTIME_STYLE_ID = 'planrs-theme'
const BOOT_STYLE_ID = 'planrs-theme-boot'
const THEME_SYNC_CHANNEL_NAME = 'planrs-theme-sync'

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

export type ThemeChromeSurface = 'workspace' | 'shell'

interface BootThemeCache {
  lockedScheme?: ThemeScheme | null
  light?: { css: string; themeColor: string; shellThemeColor?: string }
  dark?: { css: string; themeColor: string; shellThemeColor?: string }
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
  } catch {}
  if (typeof location !== 'undefined') {
    const params = new URLSearchParams(location.search)
    if (params.has('signed_out')) {
      const carried = parseExplicitTheme(params.get(SIGN_OUT_THEME_PARAM))
      if (carried) return carried
    }
  }
  return 'system'
}

function writeStoredJson(key: string, value: unknown): void {
  try {
    if (value === null) {
      localStorage.removeItem(key)
    } else {
      localStorage.setItem(key, JSON.stringify(value))
    }
  } catch {}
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

const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i

function isDarkHexColor(color: string | null): boolean {
  if (!color || !HEX_COLOR_RE.test(color)) return false
  const r = parseInt(color.slice(1, 3), 16)
  const g = parseInt(color.slice(3, 5), 16)
  const b = parseInt(color.slice(5, 7), 16)
  return (r * 299 + g * 587 + b * 114) / 1000 < 128
}

function applyAppleStatusBarStyle(color: string | null): void {
  if (typeof document === 'undefined') return
  const meta = document.querySelector<HTMLMetaElement>(
    'meta[name="apple-mobile-web-app-status-bar-style"]',
  )
  if (!meta) return
  const next = isDarkHexColor(color) ? 'black-translucent' : 'default'
  if (meta.content !== next) {
    meta.content = next
  }
}

function applyManifestThemeColors(color: string | null): void {
  if (typeof document === 'undefined' || !document.head) return
  const link = document.querySelector<HTMLLinkElement>('link[rel="manifest"]')
  if (!link) return
  const nextHref =
    color && HEX_COLOR_RE.test(color)
      ? `/manifest.webmanifest?theme_color=${encodeURIComponent(color.toLowerCase())}&background_color=${encodeURIComponent(color.toLowerCase())}`
      : '/manifest.webmanifest'
  if (link.getAttribute('href') === nextHref) return
  const next = document.createElement('link')
  for (const attr of link.attributes) {
    if (attr.name !== 'href') next.setAttribute(attr.name, attr.value)
  }
  next.setAttribute('href', nextHref)
  link.replaceWith(next)
}

function applyThemeColorMeta(color: string | null): void {
  if (typeof document === 'undefined' || !document.head) return
  const metas = document.querySelectorAll<HTMLMetaElement>(
    'meta[name="theme-color"]',
  )
  if (!color) {
    for (const entry of metas) entry.remove()
    applyAppleStatusBarStyle(null)
    applyManifestThemeColors(null)
    return
  }
  const unchanged =
    metas.length === 1 &&
    !metas[0].hasAttribute('media') &&
    metas[0].content === color
  if (!unchanged) {
    for (const entry of metas) entry.remove()
    const next = document.createElement('meta')
    next.name = 'theme-color'
    next.content = color
    document.head.append(next)
  }
  applyAppleStatusBarStyle(color)
  applyManifestThemeColors(color)
  if (HEX_COLOR_RE.test(color)) {
    void setAndroidSystemBars(color, isDarkHexColor(color))
  }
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
    } catch {}
  }

  let style = document.getElementById(
    RUNTIME_STYLE_ID,
  ) as HTMLStyleElement | null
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
      payload.light = {
        css: compiled.css,
        themeColor: compiled.themeColor,
        shellThemeColor: compiled.shellThemeColor,
      }
    }
    if (target.schemes === 'both' || target.schemes === 'dark') {
      const compiled = compileThemeCss(target, 'dark', options)
      payload.dark = {
        css: compiled.css,
        themeColor: compiled.themeColor,
        shellThemeColor: compiled.shellThemeColor,
      }
    }
    return JSON.stringify(payload)
  }

  let encoded = encodeBoth(manifest)
  if (encoded.length > MAX_BOOT_CSS_BYTES) {
    const withoutWallpaper = stripWallpaperFromManifest(manifest)
    encoded = encodeBoth(withoutWallpaper)
    if (encoded.length > MAX_BOOT_CSS_BYTES) {
      const active = compileThemeCss(withoutWallpaper, resolvedScheme, options)
      const compact: BootThemeCache = {
        lockedScheme,
        [active.effectiveScheme]: {
          css: active.css,
          themeColor: active.themeColor,
          shellThemeColor: active.shellThemeColor,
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
  } catch {}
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
let chromeSurface: ThemeChromeSurface = 'workspace'
let currentWorkspaceThemeColor = DEFAULT_LIGHT_THEME_COLOR
let currentShellThemeColor = DEFAULT_LIGHT_SHELL_THEME_COLOR

function syncThemeColorForSurface(): void {
  applyThemeColorMeta(
    chromeSurface === 'shell'
      ? currentShellThemeColor
      : currentWorkspaceThemeColor,
  )
}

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
      manifest: hasWasmBridge() ? defaultThemeManifest() : null,
      options: {},
    }
  }

  if (appearance.theme_selection === 'custom' && appearance.custom_theme) {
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
    const match = catalog.find((t) => t.id === appearance.theme_installation_id)
    if (match) {
      return {
        key: match.id,
        name: match.name,
        manifest: match.manifest,
        options: appearance.theme_options[match.id] ?? {},
      }
    }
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
    manifest: hasWasmBridge() ? defaultThemeManifest() : null,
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
    const effective = schemeOverride ?? userScheme
    currentWorkspaceThemeColor =
      effective === 'dark'
        ? DEFAULT_DARK_THEME_COLOR
        : DEFAULT_LIGHT_THEME_COLOR
    currentShellThemeColor =
      effective === 'dark'
        ? DEFAULT_DARK_SHELL_THEME_COLOR
        : DEFAULT_LIGHT_SHELL_THEME_COLOR
    syncThemeColorForSurface()
    if (!previewOverride) {
      writeBootCache(null, {}, userScheme)
    }
    return
  }

  const lockedScheme: ThemeScheme | null =
    manifest.schemes === 'light' || manifest.schemes === 'dark'
      ? manifest.schemes
      : schemeOverride
  const compiled = compileThemeCss(
    manifest,
    lockedScheme ?? userScheme,
    options,
  )
  applyThemeStylesheet(compiled.css)
  applyColorSchemeMeta(preference, lockedScheme)
  currentWorkspaceThemeColor = compiled.themeColor
  currentShellThemeColor = compiled.shellThemeColor
  syncThemeColorForSurface()
  if (!previewOverride) {
    writeBootCache(manifest, options, userScheme)
  }
}

function handleSystemThemeChange(event: MediaQueryListEvent): void {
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

let themeSyncChannel: BroadcastChannel | null = null

function broadcastAppearance(next: UserAppearance): void {
  try {
    themeSyncChannel?.postMessage({ type: 'appearance', appearance: next })
  } catch {}
}

function handleThemeSyncMessage(event: MessageEvent<unknown>): void {
  if (!signedInContext) return
  const data = event.data as {
    type?: unknown
    appearance?: UserAppearance
  } | null
  if (data?.type === 'appearance' && data.appearance) {
    appearance = data.appearance
    applyActiveTheme()
  }
}

function handleStorage(event: StorageEvent): void {
  if (event.storageArea) {
    try {
      if (event.storageArea !== localStorage) return
    } catch {}
  }
  if (event.key !== null && event.key !== STORAGE_KEY) return
  const next =
    event.key === STORAGE_KEY
      ? parseThemePreference(event.newValue)
      : readStoredPreference()
  preference = next
  applyActiveTheme()
}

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
    return resolveEffectiveScheme(
      manifest,
      schemeOverride ?? resolvedUserScheme(),
    )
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

export function setThemeChromeSurface(surface: ThemeChromeSurface): void {
  if (chromeSurface === surface) return
  chromeSurface = surface
  syncThemeColorForSurface()
}

export function setThemePreference(next: ThemePreference): void {
  preference = next
  try {
    if (next === 'system') {
      localStorage.removeItem(STORAGE_KEY)
    } else {
      localStorage.setItem(STORAGE_KEY, next)
    }
  } catch {}
  applyActiveTheme()
}

export function toggleThemePreference(): void {
  const target: ResolvedTheme =
    themeState.resolved === 'dark' ? 'light' : 'dark'
  setThemePreference(target === themeState.systemTheme ? 'system' : target)
}

export function syncThemeFromStorage(): void {
  preference = readStoredPreference()
  attachMediaQuery()
  applyActiveTheme()
}

export function applySyncedAppearance(saved: UserAppearance): void {
  if (!signedInContext) return
  appearance = saved
  appearanceError = ''
  applyActiveTheme()
  broadcastAppearance(saved)
}

export function handleAppearanceSyncRejected(error: unknown): void {
  if (!signedInContext) return
  appearanceError =
    error instanceof ThemeProblemsError || error instanceof Error
      ? error.message
      : String(error)
}

export async function loadThemes(options: {
  signedIn: boolean
}): Promise<void> {
  const generation = ++loadGeneration
  signedInContext = options.signedIn
  if (!options.signedIn) {
    appearance = structuredClone(EMPTY_APPEARANCE)
  }
  try {
    if (options.signedIn) {
      const [freshCatalog, freshAppearance] = await Promise.all([
        workspace.themeCatalog(),
        workspace.myAppearance(),
      ])
      if (generation !== loadGeneration) return
      catalog = freshCatalog.themes
      workspaceDefaultId = freshCatalog.workspace_default_id
      appearance = freshAppearance
    } else {
      const freshCatalog = await workspace.themeCatalog()
      if (generation !== loadGeneration) return
      catalog = freshCatalog.themes
      workspaceDefaultId = freshCatalog.workspace_default_id
      appearance = structuredClone(EMPTY_APPEARANCE)
    }
    themesLoaded = true
    applyActiveTheme()
  } catch {
    themesLoaded = true
    applyActiveTheme()
  }
}

export async function refreshThemeCatalog(): Promise<void> {
  try {
    const freshCatalog = await workspace.themeCatalog()
    catalog = freshCatalog.themes
    workspaceDefaultId = freshCatalog.workspace_default_id
    applyActiveTheme()
  } catch {}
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

  if (!signedInContext) {
    if (gen === saveGeneration) {
      savingAppearance = false
    }
    return null
  }

  try {
    const saved = await workspace.updateMyAppearance(payload)
    if (gen !== saveGeneration) return null
    appearance = saved
    applyActiveTheme()
    broadcastAppearance(saved)
    return null
  } catch (error) {
    if (gen !== saveGeneration) return null
    appearance = previous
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

export function clearThemePreview(): void {
  if (!previewOverride) return
  previewOverride = null
  applyActiveTheme()
}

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
  applyActiveTheme()
}

function hydrateBootThemeColors(): void {
  const initialResolved = resolvedUserScheme()
  currentWorkspaceThemeColor =
    initialResolved === 'dark'
      ? DEFAULT_DARK_THEME_COLOR
      : DEFAULT_LIGHT_THEME_COLOR
  currentShellThemeColor =
    initialResolved === 'dark'
      ? DEFAULT_DARK_SHELL_THEME_COLOR
      : DEFAULT_LIGHT_SHELL_THEME_COLOR
  try {
    const raw = localStorage.getItem(THEME_BOOT_STORAGE_KEY)
    if (raw && raw.length <= MAX_BOOT_CSS_BYTES) {
      const boot = JSON.parse(raw) as BootThemeCache | null
      if (boot && typeof boot === 'object') {
        const locked =
          boot.lockedScheme === 'light' || boot.lockedScheme === 'dark'
            ? boot.lockedScheme
            : null
        const resolved = locked ?? initialResolved
        const variant = boot[resolved] ?? boot.light ?? boot.dark
        if (variant) {
          if (typeof variant.themeColor === 'string') {
            currentWorkspaceThemeColor = variant.themeColor
          }
          if (typeof variant.shellThemeColor === 'string') {
            currentShellThemeColor = variant.shellThemeColor
          }
          return
        }
      }
    }
  } catch {}
  if (typeof document !== 'undefined') {
    const existing = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    )?.content
    if (existing && HEX_COLOR_RE.test(existing)) {
      currentWorkspaceThemeColor = existing
    }
  }
}

if (typeof window !== 'undefined') {
  attachMediaQuery()
  if (
    typeof document === 'undefined' ||
    !document.getElementById(BOOT_STYLE_ID)
  ) {
    applyColorSchemeMeta(initialPreference, null)
    const initialResolved = resolvedUserScheme()
    currentWorkspaceThemeColor =
      initialResolved === 'dark'
        ? DEFAULT_DARK_THEME_COLOR
        : DEFAULT_LIGHT_THEME_COLOR
    currentShellThemeColor =
      initialResolved === 'dark'
        ? DEFAULT_DARK_SHELL_THEME_COLOR
        : DEFAULT_LIGHT_SHELL_THEME_COLOR
    syncThemeColorForSurface()
  } else {
    hydrateBootThemeColors()
  }
  window.addEventListener('storage', handleStorage)
  if (typeof BroadcastChannel !== 'undefined') {
    themeSyncChannel = new BroadcastChannel(THEME_SYNC_CHANNEL_NAME)
    themeSyncChannel.addEventListener('message', handleThemeSyncMessage)
  }
  import.meta.hot?.dispose(() => {
    window.removeEventListener('storage', handleStorage)
    themeSyncChannel?.removeEventListener('message', handleThemeSyncMessage)
    themeSyncChannel?.close()
    themeSyncChannel = null
    mediaQuery?.removeEventListener?.('change', handleSystemThemeChange)
    mediaQuery = null
  })
}
