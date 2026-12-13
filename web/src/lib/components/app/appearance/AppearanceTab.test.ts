import { fireEvent, render, screen } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/themes')>()
  return {
    ...actual,
    themesApi: {
      catalog: vi.fn(),
      getMyAppearance: vi.fn(),
      updateMyAppearance: vi.fn(),
      installations: vi.fn(),
      indexes: vi.fn(),
      addIndex: vi.fn(),
      removeIndex: vi.fn(),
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

import AppearanceTab from './AppearanceTab.svelte'
import ThemeCustomizerView from './ThemeCustomizerView.svelte'
import ThemeDetailView from './ThemeDetailView.svelte'
import ThemeInstallView from './ThemeInstallView.svelte'
import { themesApi } from '@/lib/api/themes'
import { workspace } from '@/lib/app/core/connection.svelte'
import {
  loadThemes,
  resetThemeStateForSignOut,
  themeState,
} from '@/lib/app/core/theme.svelte'
import { themesAdminState } from '@/lib/app/themes/themes.svelte'
import type { CatalogTheme } from '@/lib/models/theme/schema'

const SAMPLE_THEME: CatalogTheme = {
  id: '0190a000-0000-7000-8000-000000009901',
  name: 'Apple Glass',
  theme_id: 'planrs-examples.apple-glass',
  version: '1.0.0',
  summary: 'Translucent Liquid Glass shell',
  publisher: 'planrs Examples',
  icon: null,
  schemes: 'both',
  tags: ['glass'],
  preview: {
    light: {
      shell: '#dfe9f5',
      sidebar: 'rgba(255, 255, 255, 0.55)',
      page: 'rgba(255, 255, 255, 0.78)',
      text: '#1c2430',
      accent: '#007aff',
      border: 'rgba(255, 255, 255, 0.65)',
    },
    dark: {
      shell: '#0d1322',
      sidebar: 'rgba(28, 32, 44, 0.55)',
      page: 'rgba(22, 26, 36, 0.78)',
      text: '#f1f5f9',
      accent: '#4da3ff',
      border: 'rgba(255, 255, 255, 0.16)',
    },
  },
  is_workspace_default: false,
  revision: 1,
  manifest: {
    schema: 'planrs:theme@1',
    id: 'planrs-examples.apple-glass',
    name: 'Apple Glass',
    version: '1.0.0',
    schemes: 'both',
    variants: {
      light: { tokens: { '--accent': '#007aff', '--shell-padding': '10px' } },
      dark: { tokens: { '--accent': '#4da3ff', '--shell-padding': '10px' } },
    },
    options: [
      {
        key: 'frost',
        label: 'Glass frost',
        kind: 'choice',
        default: 'balanced',
        choices: [
          {
            value: 'subtle',
            label: 'Subtle',
            tokens: { '--sidebar-backdrop': 'blur(14px) saturate(150%)' },
          },
          {
            value: 'balanced',
            label: 'Balanced',
            tokens: { '--sidebar-backdrop': 'blur(24px) saturate(180%)' },
          },
        ],
      },
    ],
  },
  contrast: { passed: true, issues: [] },
}

let updateAppearanceSpy: ReturnType<typeof vi.spyOn>

beforeEach(async () => {
  localStorage.clear()
  resetThemeStateForSignOut()
  themesAdminState.installations = []
  themesAdminState.indexes = []
  themesAdminState.store = null
  themesAdminState.updates = []
  themesAdminState.error = ''
  themesAdminState.notice = ''
  vi.spyOn(workspace, 'themeCatalog').mockResolvedValue({
    workspace_default_id: null,
    themes: [SAMPLE_THEME],
  })
  vi.spyOn(workspace, 'myAppearance').mockResolvedValue({
    theme_selection: 'default',
    theme_installation_id: null,
    theme_options: {},
    custom_theme: null,
  })
  updateAppearanceSpy = vi
    .spyOn(workspace, 'updateMyAppearance')
    .mockImplementation(async (patch) => ({
      theme_selection:
        patch.theme_selection ?? themeState.appearance.theme_selection,
      theme_installation_id:
        patch.theme_installation_id !== undefined
          ? patch.theme_installation_id
          : themeState.appearance.theme_installation_id,
      theme_options: patch.theme_options ?? themeState.appearance.theme_options,
      custom_theme:
        patch.custom_theme !== undefined
          ? patch.custom_theme
          : themeState.appearance.custom_theme,
    }))
  await loadThemes({ signedIn: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('AppearanceTab (FR-THEME-030–033)', () => {
  // FR-THEME-030, FR-THEME-031
  it('hides admin Store/Sources tabs for members and applies an installed theme + option', async () => {
    const user = userEvent.setup()
    render(AppearanceTab, { isAdmin: false, online: true })

    expect(screen.getByRole('tab', { name: 'Themes' })).toBeVisible()
    expect(screen.getByRole('tab', { name: 'Customize' })).toBeVisible()
    expect(screen.queryByRole('tab', { name: 'Store' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Sources' })).toBeNull()

    expect(screen.getByRole('heading', { name: 'Apple Glass' })).toBeVisible()

    // Live preview from gallery card (FR-THEME-030)
    await user.click(
      screen.getByRole('button', { name: /Preview Apple Glass/i }),
    )
    expect(themeState.previewing).toBe(true)
    await user.click(
      screen.getByRole('button', { name: /Stop preview Apple Glass/i }),
    )
    expect(themeState.previewing).toBe(false)

    await user.click(screen.getByRole('button', { name: /Apply Apple Glass/i }))
    expect(updateAppearanceSpy).toHaveBeenCalledWith({
      theme_selection: 'installed',
      theme_installation_id: SAMPLE_THEME.id,
    })

    // Declarative options appear once Apple Glass is active
    expect(screen.getByText('Glass frost')).toBeVisible()
    await user.click(screen.getByRole('button', { name: 'Subtle' }))
    expect(updateAppearanceSpy).toHaveBeenLastCalledWith({
      theme_options: { [SAMPLE_THEME.id]: { frost: 'subtle' } },
    })
  })

  // FR-THEME-032, FR-THEME-033
  it('shows Store and Sources sub-tabs for administrators and adds a URL-only source', async () => {
    const user = userEvent.setup()
    vi.mocked(themesApi.addIndex).mockResolvedValue({
      id: 'idx-1',
      url: 'https://themes.test/index.json',
      name: 'Official Themes',
      added_at: '2026-12-12T00:00:00Z',
      last_error: null,
    })
    vi.mocked(themesApi.store).mockResolvedValue({ indexes: [], updates: [] })

    render(AppearanceTab, { isAdmin: true, online: true })

    expect(screen.getByRole('tab', { name: 'Store' })).toBeVisible()
    expect(screen.getByRole('tab', { name: 'Sources' })).toBeVisible()

    await user.click(screen.getByRole('tab', { name: 'Sources' }))
    const input = screen.getByLabelText('Theme store source URL')
    await user.type(input, 'https://themes.test/index.json')
    await user.click(screen.getByRole('button', { name: 'Add source' }))

    expect(themesApi.addIndex).toHaveBeenCalledWith(
      'https://themes.test/index.json',
    )
    expect(screen.getByText('Official Themes')).toBeVisible()
  })

  // FR-THEME-031
  it('lets a member fork Default in Theme Studio, preview live, and save a personal custom theme', async () => {
    const user = userEvent.setup()
    render(AppearanceTab, { isAdmin: false, online: true })

    await user.click(screen.getByRole('tab', { name: 'Customize' }))
    await user.click(
      screen.getByRole('button', { name: 'Start from Default' }),
    )
    expect(themeState.previewing).toBe(true)
    expect(screen.getByText('WCAG AA Contrast Pass')).toBeVisible()

    await user.click(screen.getByRole('button', { name: /Save & Apply/i }))
    expect(updateAppearanceSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        theme_selection: 'custom',
        custom_theme: expect.objectContaining({
          schema: 'planrs:theme@1',
          name: 'My Custom Theme',
        }),
      }),
    )
    expect(themeState.previewing).toBe(false)
  })

  // FR-THEME-013, FR-THEME-015
  it('blocks install when signature is unverified and enforces breaking-change acknowledgement on upgrade', async () => {
    const user = userEvent.setup()
    vi.mocked(themesApi.inspect).mockResolvedValue({
      sha256: 'deadbeef00001111',
      public_key: 'pub',
      public_key_fingerprint: 'aa:bb',
      signature_verified: false,
      manifest: SAMPLE_THEME.manifest,
      preview: SAMPLE_THEME.preview,
      contrast: { passed: true, issues: [] },
      problems: [{ field: 'signature', message: 'Signature invalid.' }],
    })

    const installView = render(ThemeInstallView, {
      props: {
        target: {
          kind: 'install',
          indexId: 'idx-1',
          theme: {
            id: SAMPLE_THEME.theme_id,
            name: SAMPLE_THEME.name,
            summary: SAMPLE_THEME.summary,
            publisher: SAMPLE_THEME.publisher,
            homepage: '',
            license: 'MIT',
            public_key: 'pub',
            public_key_fingerprint: 'aa:bb',
            icon: null,
            schemes: 'both',
            tags: ['glass'],
            preview: SAMPLE_THEME.preview,
            versions: [
              {
                version: '1.0.0',
                sha256: 'deadbeef00001111',
                size: 100,
                schema: 'planrs:theme@1',
                signature: 'sig',
              },
            ],
            installed: [],
          },
          version: '1.0.0',
        },
        online: true,
        oncancel: vi.fn(),
        ondone: vi.fn(),
      },
    })

    expect(await screen.findByText('Verification failed')).toBeVisible()
    expect(screen.getByText('signature: Signature invalid.')).toBeVisible()
    expect(
      screen.getByRole('button', { name: 'Install theme' }),
    ).toBeDisabled()
    installView.unmount()

    // Upgrade with breaking change requires explicit acknowledgement
    vi.mocked(themesApi.inspectUpdate).mockResolvedValue({
      sha256: 'cafebabe00002222',
      public_key: 'pub',
      public_key_fingerprint: 'aa:bb',
      signature_verified: true,
      manifest: { ...SAMPLE_THEME.manifest, version: '2.0.0' },
      preview: SAMPLE_THEME.preview,
      contrast: { passed: true, issues: [] },
      compatibility: {
        from_version: '1.0.0',
        to_version: '2.0.0',
        has_breaking: true,
        changes: [
          {
            severity: 'breaking',
            category: 'options',
            code: 'option_removed',
            subject: 'frost',
            message: 'Option `frost` was removed.',
          },
        ],
      },
      problems: [],
    })
    vi.mocked(themesApi.upgrade).mockResolvedValue({
      ...SAMPLE_THEME,
      theme_name: SAMPLE_THEME.name,
      index_id: 'idx-1',
      sha256: 'cafebabe00002222',
      public_key: 'pub',
      public_key_fingerprint: 'aa:bb',
      enabled: true,
      version: '2.0.0',
      created_at: '2026-12-12T00:00:00Z',
      updated_at: '2026-12-12T00:00:00Z',
    })

    const ondone = vi.fn()
    render(ThemeInstallView, {
      props: {
        target: {
          kind: 'update',
          installation: {
            ...SAMPLE_THEME,
            theme_name: SAMPLE_THEME.name,
            index_id: 'idx-1',
            sha256: 'abc',
            public_key: 'pub',
            public_key_fingerprint: 'aa:bb',
            enabled: true,
            created_at: '2026-12-12T00:00:00Z',
            updated_at: '2026-12-12T00:00:00Z',
          },
          update: {
            installation_id: SAMPLE_THEME.id,
            name: SAMPLE_THEME.name,
            theme_id: SAMPLE_THEME.theme_id,
            current_version: '1.0.0',
            latest_version: '2.0.0',
            index_id: 'idx-1',
            index_name: 'Official',
            major_bump: true,
            schema_changed: false,
            schema_unsupported: false,
            key_mismatch: false,
          },
        },
        online: true,
        oncancel: vi.fn(),
        ondone,
      },
    })

    expect(await screen.findByText('Signed & verified')).toBeVisible()
    const submitBtn = screen.getByRole('button', { name: 'Install update' })
    expect(submitBtn).toBeDisabled()
    await user.click(
      screen.getByRole('checkbox', {
        name: /understand this update includes breaking changes/i,
      }),
    )
    expect(submitBtn).toBeEnabled()
    await user.click(submitBtn)
    expect(themesApi.upgrade).toHaveBeenCalledWith(SAMPLE_THEME.id, {
      index_id: 'idx-1',
      version: '2.0.0',
      acknowledge_breaking: true,
    })
    expect(ondone).toHaveBeenCalledOnce()
  })

  // FR-THEME-016
  it('preserves unsaved rename draft in ThemeDetailView across enabled toggles', async () => {
    const user = userEvent.setup()
    const baseInst = {
      ...SAMPLE_THEME,
      theme_name: SAMPLE_THEME.name,
      index_id: 'idx-1',
      sha256: 'abc1234567890',
      public_key: 'pub',
      public_key_fingerprint: 'aa:bb',
      enabled: true,
      created_at: '2026-12-12T00:00:00Z',
      updated_at: '2026-12-12T00:00:00Z',
    }
    const view = render(ThemeDetailView, {
      installation: baseInst,
      online: true,
      onReviewUpdate: vi.fn(),
      onRemoved: vi.fn(),
    })
    const input = screen.getByLabelText('Display name')
    await user.clear(input)
    await user.type(input, 'Liquid Glass Custom')
    await view.rerender({
      installation: { ...baseInst, enabled: false },
      online: true,
      onReviewUpdate: vi.fn(),
      onRemoved: vi.fn(),
    })
    expect(input).toHaveValue('Liquid Glass Custom')
  })

  // FR-THEME-031, FR-THEME-034
  it('allows configuring the allowlisted Map basemap preset in Theme Studio', async () => {
    const user = userEvent.setup()
    updateAppearanceSpy.mockResolvedValue({
      theme_selection: 'custom',
      theme_installation_id: null,
      theme_options: {},
      custom_theme: SAMPLE_THEME.manifest,
    })

    render(ThemeCustomizerView, {
      props: {
        online: true,
      },
    })

    await user.click(
      screen.getByRole('button', { name: 'Start from Default' }),
    )
    const mapSelect = await screen.findByRole('combobox', { name: 'Map basemap' })
    await user.selectOptions(mapSelect, 'liberty')

    const saveBtn = screen.getByRole('button', { name: /Save & apply/i })
    await user.click(saveBtn)

    expect(updateAppearanceSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        theme_selection: 'custom',
        custom_theme: expect.objectContaining({
          variants: expect.objectContaining({
            light: expect.objectContaining({
              tokens: expect.objectContaining({
                '--map-style': 'liberty',
              }),
            }),
          }),
        }),
      }),
    )
  })

  // DR-0108, FR-THEME-035, FR-THEME-001
  it('renders inline Default options with accent presets, continuous hue slider, surface tint, corners, and layout, and resets cleanly', async () => {
    const user = userEvent.setup()
    render(AppearanceTab, { isAdmin: false, online: true })

    // Built-in Default is active -> "Default options" renders inline automatically.
    expect(screen.getByRole('heading', { name: 'Default options' })).toBeVisible()
    expect(screen.getByRole('button', { name: 'Emerald' })).toBeVisible()
    const hueSlider = screen.getByLabelText('Accent color hue') as HTMLInputElement
    expect(hueSlider).toHaveAttribute('min', '0')
    expect(hueSlider).toHaveAttribute('max', '360')

    // Picking an accent preset persists under theme_options.default and compiles CSS.
    await user.click(screen.getByRole('button', { name: 'Emerald' }))
    expect(updateAppearanceSpy).toHaveBeenLastCalledWith({
      theme_options: { default: { accent: 'emerald' } },
    })

    // Scrubbing the hue slider previews live without showing the unsaved
    // preview banner (which would shift layout mid-drag), then commits on change.
    await fireEvent.input(hueSlider, { target: { value: '285' } })
    expect(themeState.previewing).toBe(true)
    expect(themeState.previewBanner).toBe(false)
    expect(screen.queryByText(/Live preview is active/i)).toBeNull()
    await fireEvent.change(hueSlider, { target: { value: '285' } })
    expect(themeState.previewing).toBe(false)
    expect(updateAppearanceSpy).toHaveBeenLastCalledWith({
      theme_options: { default: { accent: 'hue:285' } },
    })

    // Scrubbing away and returning to the starting hue before pointerup cancels
    // the silent live preview instead of leaving a stale previewOverride.
    await fireEvent.input(hueSlider, { target: { value: '120' } })
    expect(themeState.previewing).toBe(true)
    await fireEvent.input(hueSlider, { target: { value: '285' } })
    await fireEvent.pointerUp(hueSlider)
    expect(themeState.previewing).toBe(false)

    // Picking a surface tint and floating layout updates Default options.
    await user.click(screen.getByRole('button', { name: 'Subtle tint' }))
    expect(updateAppearanceSpy).toHaveBeenLastCalledWith({
      theme_options: {
        default: { accent: 'hue:285', surface_tint: 'subtle' },
      },
    })

    // Reset clears theme_options.default back to clean defaults.
    await user.click(
      screen.getByRole('button', { name: 'Reset theme options' }),
    )
    expect(updateAppearanceSpy).toHaveBeenLastCalledWith({
      theme_options: {},
    })
  })
})
