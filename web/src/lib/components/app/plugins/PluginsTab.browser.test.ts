import { render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { page as browserPage, userEvent } from 'vitest/browser'

vi.mock('@/lib/api/plugins', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/plugins')>()
  return {
    ...actual,
    pluginsApi: {
      ...actual.pluginsApi,
      installations: vi.fn(),
      store: vi.fn(),
    },
  }
})

vi.mock('@/lib/api/repositories', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/api/repositories')>()
  return {
    ...actual,
    repositoriesApi: {
      ...actual.repositoriesApi,
      list: vi.fn(),
      status: vi.fn(),
      add: vi.fn(),
      remove: vi.fn(),
    },
  }
})

import { pluginsApi } from '@/lib/api/plugins'
import { repositoriesApi } from '@/lib/api/repositories'
import { closeConfirm } from '@/lib/app/core/dialogs.svelte'
import { pluginsState } from '@/lib/app/plugins/plugins.svelte'
import {
  repositoriesState,
  resetRepositoriesState,
} from '@/lib/app/repositories/repositories.svelte'
import PluginsTabConfirmHarness from '@/test/PluginsTabConfirmHarness.svelte'
import SettingsRepositoriesConfirmHarness from '@/test/SettingsRepositoriesConfirmHarness.svelte'

beforeEach(async () => {
  await browserPage.viewport(1280, 800)
  pluginsState.off = false
  pluginsState.error = ''
  pluginsState.notice = ''
  pluginsState.loading = false
  pluginsState.loaded = true
  pluginsState.storeLoading = false
  pluginsState.storeError = ''
  pluginsState.lastCheckedAt = null
  pluginsState.installations = []
  pluginsState.store = []
  pluginsState.updates = []
  resetRepositoriesState()
  vi.mocked(pluginsApi.installations).mockReset()
  vi.mocked(pluginsApi.store).mockReset()
  vi.mocked(repositoriesApi.list).mockReset()
  vi.mocked(repositoriesApi.status).mockReset()
  vi.mocked(repositoriesApi.add).mockReset()
  vi.mocked(repositoriesApi.remove).mockReset()
  vi.mocked(pluginsApi.store).mockResolvedValue({
    repositories: [],
    updates: [],
  })
  vi.mocked(repositoriesApi.list).mockResolvedValue([])
  vi.mocked(repositoriesApi.status).mockResolvedValue([])
})

afterEach(() => {
  closeConfirm()
})

describe('Repositories and PluginsTab real-browser focus handoff', () => {
  it('restores focus to the repository URL input after ConfirmDialog closes on last-repository removal', async () => {
    repositoriesState.loaded = true
    repositoriesState.items = [
      {
        id: 'repo-1',
        url: 'https://repo.example.com/repository/index.json',
        name: 'Examples',
        last_error: null,
      },
    ]
    repositoriesState.statuses = {
      'repo-1': {
        id: 'repo-1',
        url: 'https://repo.example.com/repository/index.json',
        name: 'Examples',
        description: '',
        added_at: '2026-12-04T10:00:00Z',
        last_error: null,
        plugin_count: 1,
        theme_count: 2,
      },
    }
    vi.mocked(repositoriesApi.remove).mockResolvedValueOnce(undefined)

    render(SettingsRepositoriesConfirmHarness, {})

    const removeBtn = screen.getByRole('button', {
      name: /Remove the repository Examples/,
    })
    removeBtn.focus()
    expect(document.activeElement).toBe(removeBtn)

    await userEvent.keyboard('{Enter}')
    const cancelBtn = await screen.findByRole('button', { name: 'Cancel' })
    const confirmBtn = screen.getByRole('button', { name: 'Remove repository' })
    expect(document.querySelector('dialog.confirm-dialog')).toBeInTheDocument()
    expect(document.activeElement).toBe(cancelBtn)

    await userEvent.tab()
    expect(document.activeElement).toBe(confirmBtn)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      expect(document.querySelector('dialog.confirm-dialog')).toBeNull()
      expect(
        screen.queryByRole('button', {
          name: /Remove the repository Examples/,
        }),
      ).toBeNull()
    })
    const urlInput = screen.getByLabelText('Repository URL')
    await waitFor(() => {
      expect(document.activeElement).toBe(urlInput)
    })
  })
  it('keeps header height stable and moves real-browser focus to the active tab when a focused Refresh button unmounts', async () => {
    repositoriesState.loaded = true
    repositoriesState.items = [
      {
        id: 'repo-1',
        url: 'https://repo.example.com/repository/index.json',
        name: 'Examples',
        last_error: null,
      },
    ]
    pluginsState.store = [
      {
        id: 'repo-1',
        url: 'https://repo.example.com/repository/index.json',
        name: 'Examples',
        error: null,
        plugins: [],
      },
    ]
    vi.mocked(pluginsApi.installations).mockResolvedValueOnce({
      secret_key: false,
      installations: [],
    })
    vi.mocked(repositoriesApi.list).mockResolvedValueOnce([])
    vi.mocked(pluginsApi.store).mockResolvedValueOnce({
      repositories: [],
      updates: [],
    })

    render(PluginsTabConfirmHarness, {})

    const toolbar = document.querySelector<HTMLElement>('.plugins-toolbar')
    const refreshBtn = screen.getByRole('button', { name: 'Refresh' })
    if (!toolbar) throw new Error('plugins-toolbar missing')

    const withRepoHeight = toolbar.getBoundingClientRect().height
    const refreshRect = refreshBtn.getBoundingClientRect()
    expect(refreshRect.height).toBeGreaterThanOrEqual(24)
    expect(refreshRect.width).toBeGreaterThanOrEqual(24)

    refreshBtn.focus()
    expect(document.activeElement).toBe(refreshBtn)
    await userEvent.keyboard('{Enter}')
    await waitFor(() => {
      expect(
        screen.queryByRole('button', {
          name: /Refresh|Checking repositories and updates/i,
        }),
      ).toBeNull()
    })
    expect(document.activeElement).toBe(
      screen.getByRole('heading', { name: 'Plugins' }),
    )
    expect(
      Math.abs(toolbar.getBoundingClientRect().height - withRepoHeight),
    ).toBeLessThanOrEqual(1)
  })
})
