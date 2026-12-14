import { beforeEach, describe, expect, it } from 'vitest'
import { userId } from '@/lib/models/ids'
import { authState } from '@/lib/app/core/auth.svelte'
import {
  resetWorkspaceSortState,
  setWorkspaceSort,
  workspaceSortState,
} from './workspaceSort.svelte'

describe('workspace sidebar sort preference', () => {
  beforeEach(() => {
    localStorage.clear()
    authState.session = null
    resetWorkspaceSortState()
  })

  it('defaults to manual and scopes saved preferences per user id and guest', () => {
    expect(workspaceSortState.current).toEqual({
      sortBy: 'manual',
      sortDir: 'asc',
    })

    setWorkspaceSort('name')
    expect(workspaceSortState.current).toEqual({
      sortBy: 'name',
      sortDir: 'asc',
    })

    const ada = userId('0190a000-0000-7000-8000-000000000aa1')
    const grace = userId('0190a000-0000-7000-8000-000000000aa2')

    authState.session = { user_id: ada, username: 'ada', groups: ['member'] }
    expect(workspaceSortState.current).toEqual({
      sortBy: 'manual',
      sortDir: 'asc',
    })

    setWorkspaceSort('activity')
    expect(workspaceSortState.current).toEqual({
      sortBy: 'activity',
      sortDir: 'desc',
    })

    authState.session = {
      user_id: grace,
      username: 'grace',
      groups: ['member'],
    }
    expect(workspaceSortState.current).toEqual({
      sortBy: 'manual',
      sortDir: 'asc',
    })
    setWorkspaceSort('type', 'desc')
    expect(workspaceSortState.current).toEqual({
      sortBy: 'type',
      sortDir: 'desc',
    })

    resetWorkspaceSortState()
    expect(workspaceSortState.current).toEqual({
      sortBy: 'type',
      sortDir: 'desc',
    })

    authState.session = { user_id: ada, username: 'ada', groups: ['member'] }
    expect(workspaceSortState.current).toEqual({
      sortBy: 'activity',
      sortDir: 'desc',
    })

    authState.session = null
    expect(workspaceSortState.current).toEqual({
      sortBy: 'name',
      sortDir: 'asc',
    })
  })
})
