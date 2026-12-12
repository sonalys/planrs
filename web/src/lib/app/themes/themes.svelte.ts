/**
 * Administrator Theme Store & Workspace Theme manager (`src/controller/themes.spec.md`,
 * DR-0105): mirrors `lib/app/plugins/plugins.svelte.ts` with URL-only store sources,
 * auto-loaded store & update checks, pre-install/pre-update inspection, direct JSON
 * import, workspace default toggle, and monotonic request generation guarding.
 */
import { NetworkError } from '@/lib/api/client'
import {
  type InstallThemePayload,
  ThemeProblemsError,
  themesApi,
  type UpdateThemePayload,
} from '@/lib/api/themes'
import { connectionState } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { refreshThemeCatalog } from '@/lib/app/core/theme.svelte'
import type {
  AvailableThemeUpdate,
  ThemeIndex,
  ThemeInspection,
  ThemeInstallation,
  ThemeManifest,
  ThemeProblem,
  ThemeStoreIndex,
  ThemeUpdateInspection,
} from '@/lib/models/theme/schema'

const THEMES_OFFLINE_MESSAGE = 'Theme store changes need a connection.'

export const MAX_THEME_NAME_CHARS = 80

export type ThemeActionResult<T = ThemeInstallation> =
  | { ok: true; value: T }
  | { ok: false; message: string; problems?: ThemeProblem[] }

function themesOnline(): boolean {
  return (
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine)
  )
}

function messageOf(error: unknown): string {
  if (error instanceof NetworkError) return 'No connection to the server.'
  if (error instanceof Error) return error.message
  return String(error)
}

class ThemesAdminState {
  loading = $state(false)
  loaded = $state(false)
  error = $state('')
  notice = $state('')
  installations = $state<ThemeInstallation[]>([])
  indexes = $state<ThemeIndex[]>([])
  store = $state<ThemeStoreIndex[] | null>(null)
  updates = $state<AvailableThemeUpdate[]>([])
  storeLoading = $state(false)
  storeError = $state('')
  lastCheckedAt = $state<number | null>(null)
  busy = $state<string | null>(null)
}

export const themesAdminState = new ThemesAdminState()

let storeGeneration = 0

function replaceInstallation(installation: ThemeInstallation): void {
  const index = themesAdminState.installations.findIndex(
    (entry) => entry.id === installation.id,
  )
  let next =
    index === -1
      ? [...themesAdminState.installations, installation]
      : themesAdminState.installations.map((entry, idx) =>
          idx === index ? installation : entry,
        )
  // Maintain single workspace default invariant locally without extra fetch.
  if (installation.is_workspace_default) {
    next = next.map((entry) =>
      entry.id === installation.id
        ? entry
        : { ...entry, is_workspace_default: false },
    )
  }
  themesAdminState.installations = next
}

/** Loads workspace theme installations and configured store index sources. */
export async function loadThemesAdmin(): Promise<void> {
  if (!themesOnline()) {
    themesAdminState.error = THEMES_OFFLINE_MESSAGE
    return
  }
  themesAdminState.loading = true
  themesAdminState.error = ''
  try {
    const [list, indexes] = await Promise.all([
      themesApi.installations(),
      themesApi.indexes(),
    ])
    themesAdminState.installations = list.installations
    themesAdminState.indexes = indexes
    themesAdminState.loaded = true
  } catch (error) {
    themesAdminState.error = messageOf(error)
  } finally {
    themesAdminState.loading = false
  }
}

/** Fetches all configured theme store indexes and checks for SemVer updates (`FR-THEME-012`). */
export async function loadThemeStore(): Promise<void> {
  if (!themesOnline()) {
    themesAdminState.storeError = THEMES_OFFLINE_MESSAGE
    return
  }
  const generation = ++storeGeneration
  themesAdminState.storeLoading = true
  themesAdminState.storeError = ''
  try {
    const response = await themesApi.store()
    if (generation !== storeGeneration) return
    themesAdminState.store = response.indexes
    themesAdminState.updates = response.updates
    themesAdminState.lastCheckedAt = Date.now()
    const byId = new Map(response.indexes.map((entry) => [entry.id, entry]))
    themesAdminState.indexes = themesAdminState.indexes.map((index) => {
      const fresh = byId.get(index.id)
      if (!fresh) return index
      return {
        ...index,
        name: fresh.name || index.name,
        last_error: fresh.error,
      }
    })
  } catch (error) {
    if (generation !== storeGeneration) return
    themesAdminState.storeError = messageOf(error)
  } finally {
    if (generation === storeGeneration) {
      themesAdminState.storeLoading = false
    }
  }
}

/** Opens the admin theme management surfaces: loads installations, indexes, and store. */
export async function loadThemesAdminPage(): Promise<void> {
  await Promise.all([loadThemesAdmin(), loadThemeStore()])
}

/** Adds a theme store source by URL only (`FR-THEME-011`). Returns error message or `null`. */
export async function addThemeIndex(url: string): Promise<string | null> {
  themesAdminState.busy = 'index'
  try {
    const index = await themesApi.addIndex(url.trim())
    storeGeneration += 1
    themesAdminState.indexes = [...themesAdminState.indexes, index]
    if (themesAdminState.store?.length === 0) {
      themesAdminState.store = null
    }
    themesAdminState.notice = `Added theme source ${index.name || index.url}.`
    void loadThemeStore()
    return null
  } catch (error) {
    return messageOf(error)
  } finally {
    themesAdminState.busy = null
  }
}

/** Removes a theme store source while preserving installed themes (`FR-THEME-011`). */
export function removeThemeIndex(
  index: ThemeIndex,
  onRemoved?: () => void,
): void {
  requestConfirm({
    title: 'Remove this theme store source?',
    message: `The store stops listing themes from ${index.name || index.url}. Themes already installed from it remain installed.`,
    confirmLabel: 'Remove source',
    action: async () => {
      try {
        await themesApi.removeIndex(index.id)
        storeGeneration += 1
        themesAdminState.storeLoading = false
        themesAdminState.indexes = themesAdminState.indexes.filter(
          (entry) => entry.id !== index.id,
        )
        if (themesAdminState.store) {
          themesAdminState.store = themesAdminState.store.filter(
            (entry) => entry.id !== index.id,
          )
        }
        themesAdminState.updates = themesAdminState.updates.filter(
          (entry) => entry.index_id !== index.id,
        )
        themesAdminState.notice = `Removed theme source ${index.name || index.url}.`
        onRemoved?.()
        if (themesAdminState.indexes.length > 0) {
          void loadThemeStore()
        } else {
          themesAdminState.store = []
          themesAdminState.updates = []
        }
      } catch (error) {
        themesAdminState.error = messageOf(error)
      }
    },
  })
}

/** Inspects a store theme version (signature, manifest, WCAG contrast) before installing (`FR-THEME-013`). */
export function inspectThemeVersion(payload: {
  index_id: string
  theme_id: string
  version: string
  expected_public_key?: string
}): Promise<ThemeInspection> {
  return themesApi.inspect(payload)
}

/** Inspects an available update and returns its compatibility diff (`FR-THEME-015`). */
export function inspectThemeUpdate(
  id: string,
  payload: { index_id: string; version: string },
): Promise<ThemeUpdateInspection> {
  return themesApi.inspectUpdate(id, payload)
}

/** Installs a store theme or imports a `.planrstheme.json` manifest (`FR-THEME-013`, `014`). */
export async function installTheme(
  payload: InstallThemePayload,
): Promise<ThemeActionResult> {
  themesAdminState.busy = 'install'
  themesAdminState.error = ''
  try {
    const installed = await themesApi.install(payload)
    replaceInstallation(installed)
    themesAdminState.notice = `Installed theme ${installed.name}.`
    void refreshThemeCatalog()
    if (themesAdminState.indexes.length > 0) void loadThemeStore()
    return { ok: true, value: installed }
  } catch (error) {
    if (error instanceof ThemeProblemsError) {
      return { ok: false, message: error.message, problems: error.problems }
    }
    return { ok: false, message: messageOf(error) }
  } finally {
    themesAdminState.busy = null
  }
}

/** Direct JSON import helper for administrators (`FR-THEME-014`). */
export function importThemeManifest(
  manifest: ThemeManifest,
  options?: { name?: string; is_workspace_default?: boolean },
): Promise<ThemeActionResult> {
  return installTheme({
    manifest,
    name: options?.name ?? manifest.name,
    enabled: true,
    is_workspace_default: options?.is_workspace_default ?? false,
  })
}

/** Updates display name, enabled state, or workspace default status (`FR-THEME-016`). */
export async function updateThemeInstallation(
  id: string,
  payload: UpdateThemePayload,
): Promise<ThemeActionResult> {
  themesAdminState.busy = id
  themesAdminState.error = ''
  try {
    const updated = await themesApi.update(id, payload)
    replaceInstallation(updated)
    if (payload.is_workspace_default === true) {
      themesAdminState.notice = `${updated.name} is now the workspace default theme.`
    } else if (payload.is_workspace_default === false) {
      themesAdminState.notice = `Cleared workspace default theme.`
    } else if (payload.enabled !== undefined) {
      themesAdminState.notice = `${updated.name} is ${updated.enabled ? 'enabled' : 'disabled'}.`
    } else if (payload.name !== undefined) {
      themesAdminState.notice = `Renamed theme to ${updated.name}.`
    }
    void refreshThemeCatalog()
    return { ok: true, value: updated }
  } catch (error) {
    if (error instanceof ThemeProblemsError) {
      return { ok: false, message: error.message, problems: error.problems }
    }
    const msg = messageOf(error)
    themesAdminState.error = msg
    return { ok: false, message: msg }
  } finally {
    themesAdminState.busy = null
  }
}

/** Upgrades an installed store theme in place (`FR-THEME-015`). */
export async function upgradeThemeInstallation(
  id: string,
  payload: { index_id: string; version: string; acknowledge_breaking?: boolean },
): Promise<ThemeActionResult> {
  themesAdminState.busy = id
  themesAdminState.error = ''
  try {
    const upgraded = await themesApi.upgrade(id, payload)
    replaceInstallation(upgraded)
    themesAdminState.updates = themesAdminState.updates.filter(
      (entry) => entry.installation_id !== id,
    )
    themesAdminState.notice = `Updated ${upgraded.name} to v${upgraded.version}.`
    void refreshThemeCatalog()
    void loadThemeStore()
    return { ok: true, value: upgraded }
  } catch (error) {
    if (error instanceof ThemeProblemsError) {
      return { ok: false, message: error.message, problems: error.problems }
    }
    return { ok: false, message: messageOf(error) }
  } finally {
    themesAdminState.busy = null
  }
}

/** Removes an installed workspace theme (`FR-THEME-016`). */
export function removeThemeInstallation(
  installation: ThemeInstallation,
  onRemoved?: () => void,
): void {
  requestConfirm({
    title: `Remove ${installation.name}?`,
    message: `Members using ${installation.name} will fall back to the workspace default or Default theme.`,
    confirmLabel: 'Remove theme',
    action: async () => {
      themesAdminState.busy = installation.id
      try {
        await themesApi.remove(installation.id)
        themesAdminState.installations = themesAdminState.installations.filter(
          (entry) => entry.id !== installation.id,
        )
        themesAdminState.updates = themesAdminState.updates.filter(
          (entry) => entry.installation_id !== installation.id,
        )
        themesAdminState.notice = `Removed theme ${installation.name}.`
        onRemoved?.()
        void refreshThemeCatalog()
        if (themesAdminState.indexes.length > 0) void loadThemeStore()
      } catch (error) {
        themesAdminState.error = messageOf(error)
      } finally {
        themesAdminState.busy = null
      }
    },
  })
}

export function resetThemesAdminState(): void {
  storeGeneration += 1
  themesAdminState.loading = false
  themesAdminState.loaded = false
  themesAdminState.error = ''
  themesAdminState.notice = ''
  themesAdminState.installations = []
  themesAdminState.indexes = []
  themesAdminState.store = null
  themesAdminState.updates = []
  themesAdminState.storeLoading = false
  themesAdminState.storeError = ''
  themesAdminState.lastCheckedAt = null
  themesAdminState.busy = null
}

export function validateThemeName(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return 'Enter a display name.'
  if (trimmed.length > MAX_THEME_NAME_CHARS) {
    return `Name must be at most ${MAX_THEME_NAME_CHARS} characters.`
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) {
      return 'Name cannot contain control characters.'
    }
  }
  return null
}
