import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/themes')>()
  return {
    ...actual,
    themesApi: {
      installations: vi.fn(),
      store: vi.fn(),
      inspect: vi.fn(),
      install: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      inspectUpdate: vi.fn(),
      upgrade: vi.fn(),
    },
  }
})
vi.mock('@/lib/api/repositories', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/repositories')>()
  return {
    ...actual,
    repositoriesApi: {
      list: vi.fn(),
      status: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
    },
  }
})

import { repositoriesApi } from '@/lib/api/repositories'
import { themesApi } from '@/lib/api/themes'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import {
  addRepository,
  repositoriesState,
  resetRepositoriesState,
} from '@/lib/app/repositories/repositories.svelte'
import {
  installTheme,
  loadThemesAdminPage,
  resetThemesAdminState,
  themesAdminState,
  updateThemeInstallation,
  validateThemeName,
} from './themes.svelte'
import type { ThemeInstallation } from '@/lib/models/theme/schema'

function makeInstallation(
  id: string,
  name: string,
  isDefault = false,
): ThemeInstallation {
  return {
    id,
    name,
    theme_name: name,
    repository_id: null,
    theme_id: `planrs-test.${id}`,
    summary: 'Test',
    version: '1.0.0',
    sha256: 'abc',
    public_key: null,
    public_key_fingerprint: null,
    icon: null,
    schemes: 'both',
    tags: [],
    preview: {},
    enabled: true,
    is_workspace_default: isDefault,
    revision: 1,
    manifest: {
      schema: 'planrs:theme@1',
      id: `planrs-test.${id}`,
      name,
      version: '1.0.0',
      schemes: 'both',
      variants: { light: { tokens: {} }, dark: { tokens: {} } },
    },
    contrast: { passed: true, issues: [] },
    created_at: '2026-12-12T00:00:00Z',
    updated_at: '2026-12-12T00:00:00Z',
  }
}

beforeEach(() => {
  connectionState.networkOnline = true
  resetThemesAdminState()
  resetRepositoriesState()
  vi.spyOn(workspace, 'themeCatalog').mockResolvedValue({
    workspace_default_id: null,
    themes: [],
  })
  vi.mocked(repositoriesApi.list).mockResolvedValue([])
  vi.mocked(repositoriesApi.status).mockResolvedValue([])
  vi.mocked(themesApi.store).mockResolvedValue({
    repositories: [],
    updates: [],
  })
})

describe('themesAdminState store manager (FR-THEME-011–016)', () => {
  it('loads admin installations, reacts to added repositories, and maintains single workspace default', async () => {
    const first = makeInstallation('t1', 'First', true)
    const second = makeInstallation('t2', 'Second', false)
    vi.mocked(themesApi.installations).mockResolvedValue({
      installations: [first],
    })
    await loadThemesAdminPage()
    expect(themesAdminState.loaded).toBe(true)
    expect(themesAdminState.installations).toHaveLength(1)

    vi.mocked(repositoriesApi.add).mockResolvedValue({
      id: 'repo-1',
      url: 'https://themes.test/index.json',
      name: 'Test Repository',
      added_at: '2026-12-12T00:00:00Z',
      last_error: null,
    })
    expect(await addRepository('https://themes.test/index.json')).toBeNull()
    expect(repositoriesState.items).toHaveLength(1)

    vi.mocked(themesApi.install).mockResolvedValue(second)
    const installed = await installTheme({
      manifest: second.manifest,
      name: 'Second',
    })
    expect(installed.ok).toBe(true)
    expect(themesAdminState.installations).toHaveLength(2)

    vi.mocked(themesApi.update).mockResolvedValue({
      ...second,
      is_workspace_default: true,
    })
    const promoted = await updateThemeInstallation('t2', {
      is_workspace_default: true,
    })
    expect(promoted.ok).toBe(true)
    expect(
      themesAdminState.installations.find((i) => i.id === 't1')
        ?.is_workspace_default,
    ).toBe(false)
    expect(
      themesAdminState.installations.find((i) => i.id === 't2')
        ?.is_workspace_default,
    ).toBe(true)
  })
  it('validates display names and clears admin theme state on sign-out reset', () => {
    expect(validateThemeName('Apple Glass')).toBeNull()
    expect(validateThemeName('   ')).not.toBeNull()
    expect(validateThemeName('a'.repeat(81))).not.toBeNull()
    expect(validateThemeName('Bad\nName')).not.toBeNull()

    themesAdminState.loaded = true
    themesAdminState.installations = [makeInstallation('t1', 'First')]
    resetThemesAdminState()
    expect(themesAdminState.loaded).toBe(false)
    expect(themesAdminState.installations).toEqual([])
    expect(themesAdminState.store).toBeNull()
  })
})
