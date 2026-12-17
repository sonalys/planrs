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

import {
  RepositoryProblemsError,
  repositoriesApi,
} from '@/lib/api/repositories'
import { connectionState } from '@/lib/app/core/connection.svelte'
import {
  closeConfirm,
  dialogsState,
  runConfirm,
} from '@/lib/app/core/dialogs.svelte'
import {
  addRepository,
  loadRepositories,
  loadRepositoriesStatus,
  onRepositoriesChanged,
  removeRepository,
  repositoriesState,
  resetRepositoriesState,
  syncRepositoriesStatus,
} from './repositories.svelte'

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

describe('repositoriesState store', () => {
  it('loads repositories and live status counts and notifies subscribers on add/remove', async () => {
    const events: string[] = []
    const unsubscribe = onRepositoriesChanged((event) => {
      events.push(
        event.kind === 'added'
          ? `added:${event.repository.id}`
          : `removed:${event.id}`,
      )
    })

    try {
      vi.mocked(repositoriesApi.list).mockResolvedValueOnce([
        {
          id: 'repo-default',
          url: 'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
          name: 'planrs',
          last_error: null,
        },
      ])
      await loadRepositories()
      expect(repositoriesState.loaded).toBe(true)
      expect(repositoriesState.items).toHaveLength(1)

      vi.mocked(repositoriesApi.status).mockResolvedValueOnce([
        {
          id: 'repo-default',
          url: 'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
          name: 'planrs',
          description: 'Official repository',
          last_error: null,
          plugin_count: 2,
          theme_count: 1,
        },
      ])
      await loadRepositoriesStatus()
      expect(repositoriesState.statuses['repo-default']?.plugin_count).toBe(2)
      expect(repositoriesState.statuses['repo-default']?.theme_count).toBe(1)

      vi.mocked(repositoriesApi.add).mockResolvedValueOnce({
        id: 'repo-2',
        url: 'https://extra.test/repository/index.json',
        name: 'Extra',
        last_error: null,
      })
      vi.mocked(repositoriesApi.status).mockResolvedValueOnce([
        {
          id: 'repo-default',
          url: 'https://raw.githubusercontent.com/sonalys/planrs/main/repository/index.json',
          name: 'planrs',
          description: 'Official repository',
          last_error: null,
          plugin_count: 2,
          theme_count: 1,
        },
        {
          id: 'repo-2',
          url: 'https://extra.test/repository/index.json',
          name: 'Extra',
          description: '',
          last_error: null,
          plugin_count: 0,
          theme_count: 3,
        },
      ])
      expect(
        await addRepository('  https://extra.test/repository/index.json  '),
      ).toBeNull()
      expect(repositoriesApi.add).toHaveBeenCalledWith(
        'https://extra.test/repository/index.json',
      )
      expect(repositoriesState.items).toHaveLength(2)
      expect(events).toEqual(['added:repo-2'])

      const onRemoved = vi.fn()
      vi.mocked(repositoriesApi.remove).mockResolvedValueOnce(undefined)
      removeRepository(repositoriesState.items[0], onRemoved)
      expect(dialogsState.confirmDialog).not.toBeNull()
      await runConfirm()

      expect(repositoriesApi.remove).toHaveBeenCalledWith('repo-default')
      expect(repositoriesState.items.map((r) => r.id)).toEqual(['repo-2'])
      expect(repositoriesState.statuses['repo-default']).toBeUndefined()
      expect(onRemoved).toHaveBeenCalledTimes(1)
      expect(events).toEqual(['added:repo-2', 'removed:repo-default'])
    } finally {
      unsubscribe()
    }
  })

  it('returns field error messages from addRepository and skips onRemoved on delete failure', async () => {
    vi.mocked(repositoriesApi.add).mockRejectedValueOnce(
      new RepositoryProblemsError([
        { field: 'url', message: 'This repository is already added.' },
      ]),
    )
    expect(await addRepository('https://dup.test/index.json')).toBe(
      'This repository is already added.',
    )

    const repo = {
      id: 'repo-err',
      url: 'https://err.test/index.json',
      name: 'Err',
      last_error: null,
    }
    repositoriesState.items = [repo]
    vi.mocked(repositoriesApi.remove).mockRejectedValueOnce(
      new Error('server error'),
    )
    const onRemoved = vi.fn()
    removeRepository(repo, onRemoved)
    await runConfirm()
    expect(onRemoved).not.toHaveBeenCalled()
    expect(repositoriesState.items).toEqual([repo])
    expect(repositoriesState.error).toBe('server error')
  })

  it('skips fetches when offline and updates name/error via syncRepositoriesStatus', async () => {
    connectionState.networkOnline = false
    await loadRepositories()
    await loadRepositoriesStatus()
    expect(repositoriesApi.list).not.toHaveBeenCalled()
    expect(repositoriesApi.status).not.toHaveBeenCalled()
    expect(repositoriesState.error).toBe('Repositories need a connection.')

    repositoriesState.items = [
      {
        id: 'repo-1',
        url: 'https://repo.test/index.json',
        name: 'Old Name',
        last_error: null,
      },
    ]
    syncRepositoriesStatus([
      { id: 'repo-1', name: 'Fresh Name', error: '404' },
    ])
    expect(repositoriesState.items[0].name).toBe('Fresh Name')
    expect(repositoriesState.items[0].last_error).toBe('404')
  })
})
