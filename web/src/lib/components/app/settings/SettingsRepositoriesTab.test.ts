import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
import { connectionState } from '@/lib/app/core/connection.svelte'
import { closeConfirm, runConfirm } from '@/lib/app/core/dialogs.svelte'
import {
  repositoriesState,
  resetRepositoriesState,
} from '@/lib/app/repositories/repositories.svelte'
import SettingsRepositoriesTab from './SettingsRepositoriesTab.svelte'

beforeEach(() => {
  connectionState.networkOnline = true
  resetRepositoriesState()
  vi.mocked(repositoriesApi.list).mockReset()
  vi.mocked(repositoriesApi.status).mockReset()
  vi.mocked(repositoriesApi.add).mockReset()
  vi.mocked(repositoriesApi.remove).mockReset()
})

afterEach(() => {
  closeConfirm()
  resetRepositoriesState()
})

describe('SettingsRepositoriesTab', () => {
  it('lists configured repositories with plugin and theme counts, adds a new URL, and displays read errors', async () => {
    const user = userEvent.setup()
    repositoriesState.loaded = true
    repositoriesState.items = [
      {
        id: 'repo-1',
        url: 'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
        name: 'planrs',
        last_error: null,
      },
      {
        id: 'repo-bad',
        url: 'https://bad.example.com/index.json',
        name: 'Broken Repo',
        last_error: 'the server answered 500',
      },
    ]
    repositoriesState.statuses = {
      'repo-1': {
        id: 'repo-1',
        url: 'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
        name: 'planrs',
        description: 'Official planrs repository of plugins and themes.',
        last_error: null,
        plugin_count: 2,
        theme_count: 1,
      },
      'repo-bad': {
        id: 'repo-bad',
        url: 'https://bad.example.com/index.json',
        name: 'Broken Repo',
        description: '',
        last_error: 'the server answered 500',
        plugin_count: 0,
        theme_count: 0,
      },
    }

    vi.mocked(repositoriesApi.add).mockResolvedValueOnce({
      id: 'repo-2',
      url: 'https://community.example.com/repository/index.json',
      name: 'Community',
      last_error: null,
    })
    vi.mocked(repositoriesApi.status).mockResolvedValueOnce([
      repositoriesState.statuses['repo-1'],
      repositoriesState.statuses['repo-bad'],
      {
        id: 'repo-2',
        url: 'https://community.example.com/repository/index.json',
        name: 'Community',
        description: 'Community packages',
        last_error: null,
        plugin_count: 1,
        theme_count: 2,
      },
    ])

    render(SettingsRepositoriesTab, { online: true })

    expect(screen.getByText('planrs')).toBeInTheDocument()
    expect(screen.getByText('2 plugins')).toBeInTheDocument()
    expect(screen.getByText('1 theme')).toBeInTheDocument()
    expect(screen.getByText('Unavailable')).toBeInTheDocument()
    expect(
      screen.getByText('the server answered 500'),
    ).toBeInTheDocument()

    const urlInput = screen.getByLabelText('Repository URL')
    await user.type(urlInput, 'https://community.example.com/repository/index.json')
    await user.click(screen.getByRole('button', { name: 'Add repository' }))

    expect(repositoriesApi.add).toHaveBeenCalledWith(
      'https://community.example.com/repository/index.json',
    )
    expect(await screen.findByText('Community')).toBeInTheDocument()
    expect(screen.getByText('1 plugin')).toBeInTheDocument()
    expect(screen.getByText('2 themes')).toBeInTheDocument()
  })

  it('removes repositories and restores focus to the neighboring Remove button or URL input', async () => {
    const user = userEvent.setup()
    repositoriesState.loaded = true
    repositoriesState.items = [
      {
        id: 'repo-1',
        url: 'https://first.example.com/index.json',
        name: 'First',
        last_error: null,
      },
      {
        id: 'repo-2',
        url: 'https://second.example.com/index.json',
        name: 'Second',
        last_error: null,
      },
    ]
    repositoriesState.statuses = {
      'repo-1': {
        ...repositoriesState.items[0],
        description: '',
        plugin_count: 1,
        theme_count: 0,
      },
      'repo-2': {
        ...repositoriesState.items[1],
        description: '',
        plugin_count: 0,
        theme_count: 1,
      },
    }

    render(SettingsRepositoriesTab, { online: true })

    vi.mocked(repositoriesApi.remove).mockResolvedValueOnce(undefined)
    await user.click(
      screen.getByRole('button', { name: /Remove the repository First/ }),
    )
    await runConfirm()

    const secondRemoveBtn = screen.getByRole('button', {
      name: /Remove the repository Second/,
    })
    await waitFor(() => expect(secondRemoveBtn).toHaveFocus())

    vi.mocked(repositoriesApi.remove).mockResolvedValueOnce(undefined)
    await user.click(secondRemoveBtn)
    await runConfirm()

    const urlInput = screen.getByLabelText('Repository URL')
    await waitFor(() => expect(urlInput).toHaveFocus())
    expect(
      screen.getByText(/No repositories configured\./),
    ).toBeInTheDocument()
  })

  it('validates the URL field on submit and shows offline state cleanly', async () => {
    const user = userEvent.setup()
    repositoriesState.loaded = false
    repositoriesState.items = []
    repositoriesState.error = 'Repositories need a connection.'

    const { rerender } = render(SettingsRepositoriesTab, { online: false })
    expect(
      screen.getByRole('heading', { name: 'Repositories need a connection' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled()

    repositoriesState.loaded = true
    repositoriesState.error = ''
    await rerender({ online: true })

    await user.click(screen.getByRole('button', { name: 'Add repository' }))
    const urlInput = screen.getByLabelText('Repository URL')
    expect(urlInput).toHaveFocus()
    expect(urlInput).toHaveAttribute('aria-invalid', 'true')
    expect(repositoriesApi.add).not.toHaveBeenCalled()
  })
})
