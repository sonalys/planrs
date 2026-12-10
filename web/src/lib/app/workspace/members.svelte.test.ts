import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listGroups: vi.fn(),
      createGroup: vi.fn(),
      deleteGroup: vi.fn(),
    },
  }
})

import { ApiError, api } from '@/lib/api/client'
import { documentId, userId } from '@/lib/models/ids'
import type { GroupSummary } from '@/lib/models/types'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { dialogsState } from '@/lib/app/core/dialogs.svelte'
import { loadPageActivity, userLabel, userUsername } from '@/lib/app/core/documents.svelte'
import { registerCoreLifecycle } from '@/lib/app/core/lifecycle'
import {
  createGroup,
  deleteGroup,
  groupMemberCounts,
  membersState,
  mergeKnownActivityPeople,
  resetGuestUserDirectory,
} from './members.svelte'

/*
 * Requirements: an administrator creates a custom group with a valid, unused
 * name and deletes a custom group nobody holds; the server's refusals are
 * shown, and the group list counts members across all groups each user holds.
 */

const admin: GroupSummary = { name: 'admin', builtin: true }
const member: GroupSummary = { name: 'member', builtin: true }
const editors: GroupSummary = { name: 'editors', builtin: false }

beforeEach(() => {
  vi.mocked(api.listGroups).mockReset()
  vi.mocked(api.createGroup).mockReset()
  vi.mocked(api.deleteGroup).mockReset()
  // A refresh after a change answers with what the client already shows.
  vi.mocked(api.listGroups).mockImplementation(async () => membersState.groups)
  connectionState.networkOnline = true
  membersState.groups = [admin, member, editors]
  membersState.groupsError = ''
  membersState.groupNotice = ''
  membersState.groupBusy = null
  membersState.inviteGroupsDraft = ['member']
  dialogsState.confirmDialog = null
})

async function confirmDialog(): Promise<void> {
  const dialog = dialogsState.confirmDialog
  if (!dialog) throw new Error('No confirmation was requested')
  await dialog.action()
}

describe('group member counts', () => {
  // FR-MEMBER-011, FR-MEMBER-012
  it('counts every group each member belongs to', () => {
    const counts = groupMemberCounts([
      {
        id: userId('0190a000-0000-7000-8000-000000000501'),
        username: 'a',
        groups: ['admin', 'editors'],
      },
      {
        id: userId('0190a000-0000-7000-8000-000000000502'),
        username: 'b',
        groups: ['member', 'editors'],
      },
      {
        id: userId('0190a000-0000-7000-8000-000000000503'),
        username: 'c',
        groups: ['editors'],
      },
    ])
    expect(counts.get('admin')).toBe(1)
    expect(counts.get('member')).toBe(1)
    expect(counts.get('editors')).toBe(3)
    expect(counts.get('design')).toBeUndefined()
  })
})

describe('createGroup', () => {
  // FR-MEMBER-008
  it.each([
    ['', 'Enter a group name.'],
    ['Editors', 'Use lowercase letters, numbers, hyphens, and underscores.'],
    ['two words', 'Use lowercase letters, numbers, hyphens, and underscores.'],
    ['public', 'The name public is reserved.'],
    ['editors', 'Group already exists.'],
  ])('refuses %j without asking the server', async (name, reason) => {
    await expect(createGroup(name)).resolves.toBe(false)
    expect(membersState.groupsError).toBe(reason)
    expect(api.createGroup).not.toHaveBeenCalled()
  })

  // FR-MEMBER-008
  it('creates a valid group and lists it', async () => {
    const created: GroupSummary = { name: 'auditors_2', builtin: false }
    vi.mocked(api.createGroup).mockResolvedValue(created)

    await expect(createGroup(' auditors_2 ')).resolves.toBe(true)
    expect(api.createGroup).toHaveBeenCalledWith('auditors_2')
    expect(membersState.groups).toContainEqual(created)
    expect(membersState.groupNotice).toBe('Created the auditors_2 group.')
    expect(membersState.groupsError).toBe('')
    expect(membersState.groupBusy).toBeNull()
    expect(api.listGroups).toHaveBeenCalled()
  })

  // FR-MEMBER-008
  it("shows the server's refusal", async () => {
    vi.mocked(api.createGroup).mockRejectedValue(
      new ApiError(409, 'Group already exists'),
    )

    await expect(createGroup('reviewers')).resolves.toBe(false)
    expect(membersState.groupsError).toBe('Group already exists')
    expect(membersState.groups).not.toContainEqual(
      expect.objectContaining({ name: 'reviewers' }),
    )
    expect(membersState.groupBusy).toBeNull()
  })

  // FR-MEMBER-011
  it('needs a connection', async () => {
    connectionState.networkOnline = false

    await expect(createGroup('reviewers')).resolves.toBe(false)
    expect(membersState.groupsError).toBe('Creating a group needs a connection.')
    expect(api.createGroup).not.toHaveBeenCalled()
  })
})

describe('deleteGroup', () => {
  // FR-MEMBER-010
  it('deletes a custom group after confirmation and keeps valid invite groups', async () => {
    membersState.inviteGroupsDraft = ['editors']
    vi.mocked(api.deleteGroup).mockResolvedValue()

    deleteGroup(editors)
    expect(dialogsState.confirmDialog?.title).toBe('Delete the editors group?')
    expect(api.deleteGroup).not.toHaveBeenCalled()
    await confirmDialog()
    expect(api.deleteGroup).toHaveBeenCalledWith('editors')
    expect(membersState.groups.map((group) => group.name)).toEqual([
      'admin',
      'member',
    ])
    expect(membersState.inviteGroupsDraft).toEqual(['member'])
    expect(membersState.groupNotice).toBe('Deleted the editors group.')
  })

  // FR-MEMBER-010
  it("shows the server's refusal for a group in use", async () => {
    vi.mocked(api.deleteGroup).mockRejectedValue(
      new ApiError(
        409,
        'The group is still held by a member or an active invitation',
      ),
    )

    deleteGroup(editors)
    await confirmDialog()
    expect(membersState.groupsError).toBe(
      'The group is still held by a member or an active invitation',
    )
    expect(membersState.groups).toContainEqual(editors)
  })

  // FR-MEMBER-010
  it('does not offer to delete a built-in group', () => {
    deleteGroup(member)
    expect(dialogsState.confirmDialog).toBeNull()
    expect(membersState.groupsError).toBe('Built-in groups cannot be deleted.')
  })
})

describe('guest activity user resolution (FR-AUTH-019)', () => {
  const adminId = userId('0190a000-0000-7000-8000-000000000601')
  const editorId = userId('0190a000-0000-7000-8000-000000000602')
  const pageId = documentId('0190a000-0000-7000-8000-000000000609')
  let restoreLifecycle: (() => void) | null = null

  beforeEach(() => {
    localStorage.clear()
    membersState.userDirectory = []
    restoreLifecycle = registerCoreLifecycle({
      getUserDirectory: () => membersState.userDirectory,
      mergeKnownActivityPeople,
    })
  })

  afterEach(() => {
    restoreLifecycle?.()
    restoreLifecycle = null
  })

  // FR-AUTH-019
  it('merges author and editor identities from readable document activity without caching', async () => {
    vi.spyOn(workspace, 'documentActivity').mockResolvedValue({
      author: { id: adminId, username: 'admin' },
      author_at: '2026-12-01T00:00:00Z',
      last_editor: { id: editorId, username: 'carol' },
      last_editor_at: '2026-12-02T00:00:00Z',
      deleted_by: null,
      deleted_at: null,
    })

    await loadPageActivity(pageId)

    expect(userUsername(adminId)).toBe('admin')
    expect(userLabel(adminId)).toBe('admin')
    expect(userUsername(editorId)).toBe('carol')
    // Must never persist guest-resolved identities to localStorage.
    expect(localStorage.getItem('planrs:offline:users')).toBeNull()

    // Richer directory entries already present are never overwritten.
    membersState.userDirectory = [
      {
        id: adminId,
        username: 'admin',
        first_name: 'Ada',
        last_name: 'Lovelace',
      },
    ]
    mergeKnownActivityPeople([{ id: adminId, username: 'admin' }])
    expect(membersState.userDirectory[0]?.first_name).toBe('Ada')

    // Leaving public mode drops guest-resolved identities.
    resetGuestUserDirectory()
    expect(membersState.userDirectory).toEqual([])
  })
})
