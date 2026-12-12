/**
 * HTTP client for Workspace Themes, Theme Store, Catalog, and Synced User
 * Appearance Preferences (`src/controller/themes.spec.md`, DR-0105).
 */
import {
  ApiError,
  httpErrorMessage,
  NetworkError,
  UnexpectedResponseError,
} from './client'
import type {
  ThemeCatalog,
  ThemeIndex,
  ThemeInspection,
  ThemeInstallation,
  ThemeManifest,
  ThemeOptionValues,
  ThemeProblem,
  ThemeSelection,
  ThemeStoreResponse,
  ThemeUpdateInspection,
  UserAppearance,
} from '@/lib/models/theme/schema'

export class ThemeProblemsError extends Error {
  readonly problems: ThemeProblem[]
  readonly status: number

  constructor(problems: ThemeProblem[], status = 422) {
    super(
      problems.map((p) => p.message).join(' ') || 'Theme validation failed.',
    )
    this.name = 'ThemeProblemsError'
    this.problems = problems
    this.status = status
  }
}

export interface InstallThemePayload {
  index_id?: string
  theme_id?: string
  version?: string
  expected_public_key?: string
  manifest?: ThemeManifest
  name?: string
  enabled?: boolean
  is_workspace_default?: boolean
}

export interface UpdateThemePayload {
  name?: string
  enabled?: boolean
  is_workspace_default?: boolean
}

export interface UpdateAppearancePayload {
  theme_selection?: ThemeSelection
  theme_installation_id?: string | null
  theme_options?: Record<string, ThemeOptionValues>
  custom_theme?: ThemeManifest | null
}

async function requestJson<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  let response: Response
  try {
    response = await fetch(path, {
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers ?? {}),
      },
      ...options,
    })
  } catch (error) {
    throw new NetworkError(
      error instanceof Error ? error.message : 'Network error',
    )
  }

  if (response.status === 204) {
    return undefined as T
  }

  const text = await response.text()
  let data: unknown = null
  if (text.trim() !== '') {
    try {
      data = JSON.parse(text)
    } catch {
      if (!response.ok) {
        throw new ApiError(response.status, httpErrorMessage(response, text))
      }
      throw new UnexpectedResponseError('Expected JSON response from server.')
    }
  }

  if (!response.ok) {
    if (
      data &&
      typeof data === 'object' &&
      'problems' in data &&
      Array.isArray((data as { problems: unknown }).problems)
    ) {
      throw new ThemeProblemsError(
        (data as { problems: ThemeProblem[] }).problems,
        response.status,
      )
    }
    const message =
      data &&
      typeof data === 'object' &&
      'error' in data &&
      typeof (data as { error: unknown }).error === 'string'
        ? (data as { error: string }).error
        : httpErrorMessage(response, text)
    throw new ApiError(response.status, message)
  }

  return data as T
}

export const themesApi = {
  /** Public or signed-in enabled theme catalog (FR-THEME-020). */
  catalog(): Promise<ThemeCatalog> {
    return requestJson<ThemeCatalog>('/api/themes/catalog')
  },

  /** Signed-in user's synced appearance preferences (FR-THEME-021). */
  getMyAppearance(): Promise<UserAppearance> {
    return requestJson<UserAppearance>('/api/me/appearance')
  },

  /** Update signed-in user's synced appearance preferences (FR-THEME-021). */
  updateMyAppearance(
    payload: UpdateAppearancePayload,
  ): Promise<UserAppearance> {
    return requestJson<UserAppearance>('/api/me/appearance', {
      method: 'PATCH',
      body: JSON.stringify(payload),
    })
  },

  /** Admin: list all workspace theme installations (FR-THEME-016). */
  installations(): Promise<{ installations: ThemeInstallation[] }> {
    return requestJson<{ installations: ThemeInstallation[] }>(
      '/api/admin/themes',
    )
  },

  /** Admin: list theme store index sources (FR-THEME-011). */
  indexes(): Promise<ThemeIndex[]> {
    return requestJson<ThemeIndex[]>('/api/admin/themes/indexes')
  },

  /** Admin: add theme store index by URL only (FR-THEME-011). */
  addIndex(url: string): Promise<ThemeIndex> {
    return requestJson<ThemeIndex>('/api/admin/themes/indexes', {
      method: 'POST',
      body: JSON.stringify({ url }),
    })
  },

  /** Admin: remove theme store index (FR-THEME-011). */
  removeIndex(id: string): Promise<void> {
    return requestJson<void>(
      `/api/admin/themes/indexes/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    )
  },

  /** Admin: load all theme store indexes & detect updates (FR-THEME-012). */
  store(): Promise<ThemeStoreResponse> {
    return requestJson<ThemeStoreResponse>('/api/admin/themes/store')
  },

  /** Admin: inspect a store theme version before installing (FR-THEME-013). */
  inspect(payload: {
    index_id: string
    theme_id: string
    version: string
    expected_public_key?: string
  }): Promise<ThemeInspection> {
    return requestJson<ThemeInspection>('/api/admin/themes/inspect', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  /** Admin: install from signed store OR import a `.planrstheme.json` manifest (FR-THEME-013, 014). */
  install(payload: InstallThemePayload): Promise<ThemeInstallation> {
    return requestJson<ThemeInstallation>('/api/admin/themes', {
      method: 'POST',
      body: JSON.stringify(payload),
    })
  },

  /** Admin: rename, enable/disable, or toggle workspace default (FR-THEME-016). */
  update(id: string, payload: UpdateThemePayload): Promise<ThemeInstallation> {
    return requestJson<ThemeInstallation>(
      `/api/admin/themes/${encodeURIComponent(id)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    )
  },

  /** Admin: remove an installed workspace theme (FR-THEME-016). */
  remove(id: string): Promise<void> {
    return requestJson<void>(`/api/admin/themes/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  },

  /** Admin: inspect an available update & breaking diff (FR-THEME-015). */
  inspectUpdate(
    id: string,
    payload: { index_id: string; version: string },
  ): Promise<ThemeUpdateInspection> {
    return requestJson<ThemeUpdateInspection>(
      `/api/admin/themes/${encodeURIComponent(id)}/inspect-update`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    )
  },

  /** Admin: upgrade an installed store theme in place (FR-THEME-015). */
  upgrade(
    id: string,
    payload: {
      index_id: string
      version: string
      acknowledge_breaking?: boolean
    },
  ): Promise<ThemeInstallation> {
    return requestJson<ThemeInstallation>(
      `/api/admin/themes/${encodeURIComponent(id)}/upgrade`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    )
  },
}
