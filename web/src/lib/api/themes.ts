import {
  ApiError,
  graphqlErrorStatus,
  NetworkError,
  UnexpectedResponseError,
} from './errors'
import { graphqlRequest } from './graphql'
import type {
  ThemeIndex,
  ThemeInspection,
  ThemeInstallation,
  ThemeManifest,
  ThemeOptionValues,
  ThemeProblem,
  ThemeSelection,
  ThemeStoreResponse,
  ThemeUpdateInspection,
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

async function themeGraphql<T>(
  query: string,
  variables: Record<string, unknown> = {},
): Promise<T> {
  try {
    return await graphqlRequest<T>(query, variables)
  } catch (error) {
    if (error instanceof UnexpectedResponseError) throw error
    if (error instanceof ApiError) {
      const status = graphqlErrorStatus(error.code, error.message, error.status)
      if (error.problems && error.problems.length > 0) {
        throw new ThemeProblemsError(
          error.problems.map((problem) => ({
            field: problem.field,
            message: problem.message,
          })),
          status >= 400 ? status : 422,
        )
      }
      throw new ApiError(status, error.message, error.code, error.problems)
    }
    throw new NetworkError(error)
  }
}

function parseThemeJson<T>(raw: unknown): T {
  if (typeof raw !== 'string') {
    throw new UnexpectedResponseError('Expected JSON response from server.')
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    throw new UnexpectedResponseError('Expected JSON response from server.')
  }
}

export const themesApi = {
  async installations(): Promise<{ installations: ThemeInstallation[] }> {
    const data = await themeGraphql<{ adminThemes: string }>(
      `query AdminThemes { adminThemes }`,
    )
    return parseThemeJson<{ installations: ThemeInstallation[] }>(
      data.adminThemes,
    )
  },

  async indexes(): Promise<ThemeIndex[]> {
    const data = await themeGraphql<{ adminThemeIndexes: string }>(
      `query AdminThemeIndexes { adminThemeIndexes }`,
    )
    return parseThemeJson<ThemeIndex[]>(data.adminThemeIndexes)
  },

  async addIndex(url: string): Promise<ThemeIndex> {
    const data = await themeGraphql<{ addThemeIndex: string }>(
      `mutation AddThemeIndex($url: String!) { addThemeIndex(url: $url) }`,
      { url },
    )
    return parseThemeJson<ThemeIndex>(data.addThemeIndex)
  },

  async removeIndex(id: string): Promise<void> {
    await themeGraphql<{ removeThemeIndex: boolean }>(
      `mutation RemoveThemeIndex($id: String!) { removeThemeIndex(id: $id) }`,
      { id },
    )
  },

  async store(): Promise<ThemeStoreResponse> {
    const data = await themeGraphql<{ adminThemeStore: string }>(
      `query AdminThemeStore { adminThemeStore }`,
    )
    return parseThemeJson<ThemeStoreResponse>(data.adminThemeStore)
  },

  async inspect(payload: {
    index_id: string
    theme_id: string
    version: string
    expected_public_key?: string
  }): Promise<ThemeInspection> {
    const data = await themeGraphql<{ inspectTheme: string }>(
      `mutation InspectTheme($inputJson: String!) {
        inspectTheme(inputJson: $inputJson)
      }`,
      { inputJson: JSON.stringify(payload) },
    )
    return parseThemeJson<ThemeInspection>(data.inspectTheme)
  },

  async install(payload: InstallThemePayload): Promise<ThemeInstallation> {
    const data = await themeGraphql<{ installTheme: string }>(
      `mutation InstallTheme($inputJson: String!) {
        installTheme(inputJson: $inputJson)
      }`,
      { inputJson: JSON.stringify(payload) },
    )
    return parseThemeJson<ThemeInstallation>(data.installTheme)
  },

  async update(
    id: string,
    payload: UpdateThemePayload,
  ): Promise<ThemeInstallation> {
    const data = await themeGraphql<{ updateTheme: string }>(
      `mutation UpdateTheme($id: String!, $patchJson: String!) {
        updateTheme(id: $id, patchJson: $patchJson)
      }`,
      { id, patchJson: JSON.stringify(payload) },
    )
    return parseThemeJson<ThemeInstallation>(data.updateTheme)
  },

  async remove(id: string): Promise<void> {
    await themeGraphql<{ removeTheme: boolean }>(
      `mutation RemoveTheme($id: String!) { removeTheme(id: $id) }`,
      { id },
    )
  },

  async inspectUpdate(
    id: string,
    payload: { index_id: string; version: string },
  ): Promise<ThemeUpdateInspection> {
    const data = await themeGraphql<{ inspectThemeUpdate: string }>(
      `mutation InspectThemeUpdate($id: String!, $inputJson: String!) {
        inspectThemeUpdate(id: $id, inputJson: $inputJson)
      }`,
      { id, inputJson: JSON.stringify(payload) },
    )
    return parseThemeJson<ThemeUpdateInspection>(data.inspectThemeUpdate)
  },

  async upgrade(
    id: string,
    payload: {
      index_id: string
      version: string
      acknowledge_breaking?: boolean
    },
  ): Promise<ThemeInstallation> {
    const data = await themeGraphql<{ upgradeTheme: string }>(
      `mutation UpgradeTheme($id: String!, $inputJson: String!) {
        upgradeTheme(id: $id, inputJson: $inputJson)
      }`,
      { id, inputJson: JSON.stringify(payload) },
    )
    return parseThemeJson<ThemeInstallation>(data.upgradeTheme)
  },
}
