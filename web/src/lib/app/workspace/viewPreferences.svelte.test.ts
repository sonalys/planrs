import { beforeEach, describe, expect, it, vi } from 'vitest'
import { userId } from '@/lib/models/ids'
import type { UserViewPreference } from '@/lib/models/types'

const { myViewPreferencesMock, setMyViewPreferenceMock } = vi.hoisted(() => ({
  myViewPreferencesMock: vi.fn<() => Promise<UserViewPreference[]>>(
    async () => [],
  ),
  setMyViewPreferenceMock: vi.fn(async (pref: UserViewPreference) => ({
    ...pref,
  })),
}))

vi.mock('@/lib/app/core/connection.svelte', () => ({
  workspace: {
    myViewPreferences: myViewPreferencesMock,
    setMyViewPreference: setMyViewPreferenceMock,
  },
}))

import { authState } from '@/lib/app/core/auth.svelte'
import {
  clearViewPreferencesState,
  getViewPreference,
  loadViewPreferences,
  updateViewPreference,
} from './viewPreferences.svelte'

describe('viewPreferences state', () => {
  beforeEach(() => {
    localStorage.clear()
    clearViewPreferencesState()
    myViewPreferencesMock.mockReset()
    setMyViewPreferenceMock.mockClear()
  })

  it('syncs per-scope folder and collection preferences via workspace GraphQL for signed-in members', async () => {
    authState.session = {
      user_id: userId('0190a000-0000-7000-8000-000000000aaa'),
      username: 'ada',
      groups: ['member'],
    }
    myViewPreferencesMock.mockResolvedValue([
      {
        scope_key: 'folder:f1',
        view_mode: 'card',
        sort_by: 'name',
        sort_dir: 'asc',
        group_by: 'name',
      },
    ])

    await loadViewPreferences(true)
    expect(getViewPreference('folder:f1', false)).toEqual({
      scope_key: 'folder:f1',
      view_mode: 'card',
      sort_by: 'name',
      sort_dir: 'asc',
      group_by: 'name',
    })
    expect(getViewPreference('collection:c1', true).sort_by).toBe('updated_at')

    await updateViewPreference(
      'collection:c1',
      { view_mode: 'grid', sort_by: 'created_at', sort_dir: 'desc' },
      true,
    )
    expect(setMyViewPreferenceMock).toHaveBeenCalledWith({
      scope_key: 'collection:c1',
      view_mode: 'grid',
      sort_by: 'created_at',
      sort_dir: 'desc',
      group_by: 'none',
    })
  })

  it('stores guest view preferences in device-local storage without calling server GraphQL', async () => {
    authState.session = null
    await loadViewPreferences(false)
    await updateViewPreference(
      'folder:public-1',
      { view_mode: 'grid', sort_by: 'name', sort_dir: 'asc' },
      false,
    )
    expect(setMyViewPreferenceMock).not.toHaveBeenCalled()

    clearViewPreferencesState()
    await loadViewPreferences(false)
    expect(getViewPreference('folder:public-1', false)).toMatchObject({
      view_mode: 'grid',
      sort_by: 'name',
      sort_dir: 'asc',
    })
  })
})
