import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/api/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/client')>()
  return {
    ...actual,
    api: {
      ...actual.api,
      listRoles: vi.fn(),
      createRole: vi.fn(),
      updateRole: vi.fn(),
      deleteRole: vi.fn(),
    },
  }
})

import { ApiError, api } from '@/lib/api/client'
import { documentId, userId } from '@/lib/models/ids'
import type { RoleSummary } from '@/lib/models/types'
import { connectionState, workspace } from '@/lib/app/core/connection.svelte'
import { dialogsState } from '@/lib/app/core/dialogs.svelte'
import { loadPageActivity, userLabel, userUsername } from '@/lib/app/core/documents.svelte'
import { registerCoreLifecycle } from '@/lib/app/core/lifecycle'
import {
  createRole,
  deleteRole,
  membersState,
  mergeKnownActivityPeople,
  resetGuestUserDirectory,
  roleMemberCounts,
  setRoleLevel,
} from './members.svelte'

/*
 * Requirements: an administrator creates a role with a valid, unused name at
 * level admin or member, changes the level of a role that is not built in,
 * and deletes a role nobody holds; the server's refusals are shown, and the
 * role list counts the members holding each role.
 */

const admin: RoleSummary = { name: 'admin', is_admin: true, builtin: true }
const member: RoleSummary = { name: 'member', is_admin: false, builtin: true }
const editors: RoleSummary = { name: 'editors', is_admin: false, builtin: false }

beforeEach(() => {
  vi.mocked(api.listRoles).mockReset()
  vi.mocked(api.createRole).mockReset()
  vi.mocked(api.updateRole).mockReset()
  vi.mocked(api.deleteRole).mockReset()
  // A refresh after a change answers with what the client already shows.
  vi.mocked(api.listRoles).mockImplementation(async () => membersState.roles)
  connectionState.networkOnline = true
  membersState.roles = [admin, member, editors]
  membersState.rolesError = ''
  membersState.roleNotice = ''
  membersState.roleBusy = null
  membersState.inviteRoleDraft = 'member'
  dialogsState.confirmDialog = null
})

async function confirmDialog(): Promise<void> {
  const dialog = dialogsState.confirmDialog
  if (!dialog) throw new Error('No confirmation was requested')
  await dialog.action()
}

describe('role member counts', () => {
  // FR-MEMBER-011
  it('counts the members holding each role', () => {
    const counts = roleMemberCounts([
      { id: userId('0190a000-0000-7000-8000-000000000501'), username: 'a', role: 'admin' },
      { id: userId('0190a000-0000-7000-8000-000000000502'), username: 'b', role: 'editors' },
      { id: userId('0190a000-0000-7000-8000-000000000503'), username: 'c', role: 'editors' },
    ])
    expect(counts.get('admin')).toBe(1)
    expect(counts.get('editors')).toBe(2)
    expect(counts.get('member')).toBeUndefined()
  })
})

describe('createRole', () => {
  // FR-MEMBER-008
  it.each([
    ['', 'Enter a role name.'],
    ['Editors', 'Use lowercase letters, numbers, hyphens, and underscores.'],
    ['two words', 'Use lowercase letters, numbers, hyphens, and underscores.'],
    ['public', 'The name public is reserved.'],
    ['editors', 'Role already exists.'],
  ])('refuses %j without asking the server', async (name, reason) => {
    await expect(createRole(name, false)).resolves.toBe(false)
    expect(membersState.rolesError).toBe(reason)
    expect(api.createRole).not.toHaveBeenCalled()
  })

  // FR-MEMBER-008
  it('creates a valid role and lists it', async () => {
    const created = { name: 'auditors_2', is_admin: true, builtin: false }
    vi.mocked(api.createRole).mockResolvedValue(created)

    await expect(createRole(' auditors_2 ', true)).resolves.toBe(true)
    expect(api.createRole).toHaveBeenCalledWith('auditors_2', true)
    expect(membersState.roles).toContainEqual(created)
    expect(membersState.roleNotice).toBe('Created the auditors_2 role.')
    expect(membersState.rolesError).toBe('')
    expect(membersState.roleBusy).toBeNull()
    expect(api.listRoles).toHaveBeenCalled()
  })

  // FR-MEMBER-008
  it("shows the server's refusal", async () => {
    vi.mocked(api.createRole).mockRejectedValue(
      new ApiError(409, 'Role already exists'),
    )

    await expect(createRole('reviewers', false)).resolves.toBe(false)
    expect(membersState.rolesError).toBe('Role already exists')
    expect(membersState.roles).not.toContainEqual(
      expect.objectContaining({ name: 'reviewers' }),
    )
    expect(membersState.roleBusy).toBeNull()
  })

  // FR-MEMBER-011
  it('needs a connection', async () => {
    connectionState.networkOnline = false

    await expect(createRole('reviewers', false)).resolves.toBe(false)
    expect(membersState.rolesError).toBe('Creating a role needs a connection.')
    expect(api.createRole).not.toHaveBeenCalled()
  })
})

describe('setRoleLevel', () => {
  // FR-MEMBER-009
  it('changes the level of a role that is not built in', async () => {
    vi.mocked(api.updateRole).mockResolvedValue({ ...editors, is_admin: true })

    await setRoleLevel(editors, true)
    expect(api.updateRole).toHaveBeenCalledWith('editors', true)
    expect(membersState.roles).toContainEqual({ ...editors, is_admin: true })
    expect(membersState.roleNotice).toBe(
      'The editors role now administers the workspace.',
    )
  })

  // FR-MEMBER-009
  it('does not change a built-in role', async () => {
    await setRoleLevel(admin, false)
    expect(membersState.rolesError).toBe('Built-in roles cannot be changed.')
    expect(api.updateRole).not.toHaveBeenCalled()
  })

  // FR-MEMBER-007, FR-MEMBER-009
  it("shows the server's refusal and keeps the level", async () => {
    const lead = { name: 'lead', is_admin: true, builtin: false }
    membersState.roles = [admin, member, lead]
    vi.mocked(api.updateRole).mockRejectedValue(
      new ApiError(400, 'At least one admin is required'),
    )

    await setRoleLevel(lead, false)
    expect(membersState.rolesError).toBe('At least one admin is required')
    expect(membersState.roles).toContainEqual(lead)
  })
})

describe('deleteRole', () => {
  // FR-MEMBER-010
  it('deletes a role after a confirmation', async () => {
    membersState.inviteRoleDraft = 'editors'
    vi.mocked(api.deleteRole).mockResolvedValue()

    deleteRole(editors)
    expect(dialogsState.confirmDialog?.title).toBe('Delete the editors role?')
    expect(api.deleteRole).not.toHaveBeenCalled()
    await confirmDialog()
    expect(api.deleteRole).toHaveBeenCalledWith('editors')
    expect(membersState.roles.map((role) => role.name)).toEqual([
      'admin',
      'member',
    ])
    expect(membersState.inviteRoleDraft).toBe('member')
    expect(membersState.roleNotice).toBe('Deleted the editors role.')
  })

  // FR-MEMBER-010
  it("shows the server's refusal for a role in use", async () => {
    vi.mocked(api.deleteRole).mockRejectedValue(
      new ApiError(
        409,
        'The role is still held by a member or an active invitation',
      ),
    )

    deleteRole(editors)
    await confirmDialog()
    expect(membersState.rolesError).toBe(
      'The role is still held by a member or an active invitation',
    )
    expect(membersState.roles).toContainEqual(editors)
  })

  // FR-MEMBER-010
  it('does not offer to delete a built-in role', () => {
    deleteRole(member)
    expect(dialogsState.confirmDialog).toBeNull()
    expect(membersState.rolesError).toBe('Built-in roles cannot be deleted.')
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
