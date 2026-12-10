import { forgetUserLocalData } from '@/lib/api/cleanup'
import { api } from '@/lib/api/client'
import { graphqlMe, graphqlShareUsers } from '@/lib/api/graphql'
import { cacheJson, isNetworkError, readJsonArray } from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import type {
  ActivityPerson,
  CreatedInvitation,
  GroupSummary,
  InvitationSummary,
  UserDirectoryEntry,
  UserSummary,
} from '@/lib/models/types'
import {
  ADMIN_GROUP,
  formatGroupList,
  type GroupAction,
  hasAdminGroup,
  MEMBER_GROUP,
  replaceDirectoryUser,
  replaceManagedUser,
  sameGroupSet,
  sortGroups,
  updatedProfile,
  type UserEditState,
  validUsername,
} from '@/lib/models/workspace/users'
import { invitationLink } from '@/lib/navigation/router'
import { copyTextFallback } from '@/lib/utils/clipboard'
import { refreshAccessRelations } from '@/lib/app/core/access.svelte'
import {
  authState,
  handleUnauthorized,
  saveLocalAuth,
  updateLocalAuthIdentity,
  USERNAME_RULE,
} from '@/lib/app/core/auth.svelte'
import { connectionState, requireOnline } from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { showNotice } from '@/lib/app/core/notices.svelte'
import { refreshCollaborationIdentity } from '@/lib/app/page/pageDocument.svelte'
import { endsMemberSession } from '@/lib/app/core/session.svelte'
import { closeSettings } from './settings.svelte'
import { closeShare } from './share.svelte'
import { refreshUserDirectory } from './workspaceLoad'

class MembersState {
  // Cached local storage may come from an older build or another browser
  // profile. Treat a non-array value as empty rather than letting a component
  // crash while rendering the share dialog.
  // Keep the last member list so the share dialog still lists people offline.
  managedUsers = $state<UserSummary[]>(
    readJsonArray<UserSummary>('userSummaries'),
  )
  userDirectory = $state<UserDirectoryEntry[]>(
    readJsonArray<UserDirectoryEntry>('users'),
  )
  usersLoading = $state(false)
  usersError = $state('')
  groups = $state<GroupSummary[]>([])
  inviteGroupsDraft = $state<string[]>([MEMBER_GROUP])
  inviteUsernameDraft = $state('')
  pinInviteUsername = $state(false)
  creatingInvitation = $state(false)
  invitations = $state<InvitationSummary[]>([])
  invitationsLoading = $state(false)
  invitationsError = $state('')
  invitationNotice = $state('')
  archivingInvitationId = $state<string | null>(null)
  createdInvitation = $state<CreatedInvitation | null>(null)
  createdInvitationLink = $state('')
  editingUser = $state<UserEditState | null>(null)
  savingUser = $state(false)
  /** The group request in flight; every group action waits for it. */
  groupBusy = $state<GroupAction | null>(null)
  groupsError = $state('')
  groupNotice = $state('')
}

export const membersState = new MembersState()

/**
 * FR-AUTH-019: merge user identities already disclosed by a readable document's
 * activity (author, last editor, deleted-by) into the in-memory directory
 * without overwriting richer member records or persisting to local storage.
 */
export function mergeKnownActivityPeople(
  people: ReadonlyArray<ActivityPerson | null | undefined>,
): void {
  let next: UserDirectoryEntry[] | null = null
  for (const person of people) {
    if (!person || person.id === '*') continue
    const username = person.username?.trim() ?? ''
    if (username === '') continue
    const list: UserDirectoryEntry[] = next ?? membersState.userDirectory
    const index = list.findIndex((entry) => entry.id === person.id)
    if (index === -1) {
      next = [...list, { id: person.id, username }]
    } else if (list[index].username.trim() === '') {
      next = list.map((entry, current) =>
        current === index ? { ...entry, username } : entry,
      )
    }
  }
  if (next) membersState.userDirectory = next
}

/**
 * FR-AUTH-019: drop guest-resolved activity identities when leaving public mode
 * while restoring any cached workspace directory held for offline sign-in.
 */
export function resetGuestUserDirectory(): void {
  membersState.userDirectory = readJsonArray<UserDirectoryEntry>('users')
}

const SIGNED_OUT_REASON = 'You are signed out. Sign in and try again.'

function accountOnline(): boolean {
  return (
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine)
  )
}

/**
 * Own-profile account saves resolve to `null` on success or to the reason
 * shown in the change form; they never throw (FR-PROFILE-041).
 */
export async function saveProfileName(
  username: string,
): Promise<string | null> {
  if (!authState.session) return SIGNED_OUT_REASON
  if (!accountOnline()) return 'Changing your username needs a connection.'
  let updated: UserSummary
  try {
    updated = await api.updateUser(authState.session.user_id, { username })
  } catch (error) {
    if (handleUnauthorized(error)) return SIGNED_OUT_REASON
    return errorText(error)
  }
  // The server accepted the change; a local refresh problem is not a
  // rejection.
  applyUserSummary(updated)
  void refreshUserDirectory()
  return null
}

export async function saveProfilePassword(
  password: string,
): Promise<string | null> {
  if (!authState.session) return SIGNED_OUT_REASON
  if (!accountOnline()) return 'Changing your password needs a connection.'
  try {
    await api.updateUser(authState.session.user_id, { password })
  } catch (error) {
    if (handleUnauthorized(error)) return SIGNED_OUT_REASON
    return errorText(error)
  }
  // FR-PROFILE-034: the offline sign-in follows the new password.
  saveLocalAuth(password)
  return null
}

function setManagedUsers(next: UserSummary[]): void {
  membersState.managedUsers = next
  cacheJson('userSummaries', next)
}

/// Keep every cached representation of the user in sync after a rename so the
/// profile route, mentions, and management list update without a reload.
function applyUserSummary(updated: UserSummary): void {
  setManagedUsers(replaceManagedUser(membersState.managedUsers, updated))
  membersState.userDirectory = replaceDirectoryUser(
    membersState.userDirectory,
    updated,
  )
  cacheJson('users', membersState.userDirectory)
  if (authState.session?.user_id === updated.id) {
    const groupsChanged = !sameGroupSet(
      authState.session.groups ?? [],
      updated.groups,
    )
    authState.session = {
      ...authState.session,
      username: updated.username,
      groups: updated.groups,
      ...updatedProfile(updated, authState.session),
    }
    cacheJson('session', authState.session)
    updateLocalAuthIdentity()
    refreshCollaborationIdentity()
    if (groupsChanged) {
      void refreshAccessRelations(true)
    }
  }
}

async function loadUsers(): Promise<void> {
  if (!connectionState.networkOnline) {
    membersState.usersError = 'User management needs a connection.'
    return
  }
  membersState.usersLoading = true
  membersState.usersError = ''
  try {
    setManagedUsers(await api.listUsers())
    if (
      !membersState.managedUsers.some(
        (user) => user.id === authState.session?.user_id,
      )
    ) {
      const fresh = await graphqlMe()
      // FR-SESSION-010: no account, or another one, ended this member's session.
      if (!endsMemberSession(fresh) && fresh) {
        authState.session = fresh
        cacheJson('session', fresh)
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
      }
    }
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return
    }
    membersState.usersError = isNetworkError(error)
      ? 'User management needs a connection.'
      : errorText(error)
  } finally {
    membersState.usersLoading = false
  }
}

/**
 * Share dialogs are available to document owners as well as admins. The REST
 * user list is admin-only, so owners use the authenticated GraphQL directory,
 * which also carries the workspace role the dialog displays.
 */
export async function loadShareUsers(): Promise<void> {
  if (!connectionState.networkOnline) {
    membersState.usersError = 'Sharing needs a connection.'
    return
  }
  membersState.usersLoading = true
  membersState.usersError = ''
  if (
    membersState.managedUsers.length === 0 &&
    membersState.userDirectory.length > 0
  ) {
    // The boot directory has names even before the share-specific request
    // finishes, so the dialog never opens with an apparently empty list.
    setManagedUsers(
      membersState.userDirectory.map((user) => ({
        id: user.id,
        username: user.username,
        groups: [],
        first_name: user.first_name ?? null,
        last_name: user.last_name ?? null,
        avatar_url: user.avatar_url ?? null,
      })),
    )
  }
  try {
    // Use the authenticated GraphQL directory for everyone. It works for
    // document owners and admins alike, and avoids the admin-only REST list
    // that can be unavailable behind a deployment's route policy.
    setManagedUsers(await graphqlShareUsers())
    if (
      !membersState.managedUsers.some(
        (user) => user.id === authState.session?.user_id,
      )
    ) {
      const fresh = await graphqlMe()
      // FR-SESSION-010: no account, or another one, ended this member's session.
      if (!endsMemberSession(fresh) && fresh) {
        authState.session = fresh
        cacheJson('session', fresh)
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
      }
    }
    if (authState.isAdmin) {
      // Admins may share with accounts or custom groups that are not yet
      // reflected in the member directory; refresh both in the background.
      void api
        .listUsers()
        .then((users) => setManagedUsers(users))
        .catch(() => {
          // The GraphQL directory already rendered; keep it.
        })
      void loadGroups()
    }
  } catch (error) {
    if (authState.isAdmin) {
      try {
        setManagedUsers(await api.listUsers())
        return
      } catch {
        // Fall through to the original error.
      }
    }
    if (handleUnauthorized(error)) {
      closeShare()
      return
    }
    membersState.usersError = isNetworkError(error)
      ? 'Sharing needs a connection.'
      : errorText(error)
  } finally {
    membersState.usersLoading = false
  }
}

/// Show a group list and keep the invitation form on groups that still exist.
function setGroups(next: GroupSummary[]): void {
  membersState.groups = next
  const available = new Set([
    ADMIN_GROUP,
    MEMBER_GROUP,
    ...membersState.groups.map((group) => group.name),
  ])
  const kept = sortGroups(
    membersState.inviteGroupsDraft.filter((group) => available.has(group)),
  )
  membersState.inviteGroupsDraft = kept.length > 0 ? kept : [MEMBER_GROUP]
}

export async function loadGroups(): Promise<void> {
  if (!connectionState.networkOnline) return
  try {
    setGroups(await api.listGroups())
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return
    }
    // Group options fall back to admin/member; invitations still validate
    // groups on the server.
  }
}

async function loadInvitations(): Promise<void> {
  if (!connectionState.networkOnline) {
    membersState.invitationsError = 'Invitations need a connection.'
    return
  }
  membersState.invitationsLoading = true
  membersState.invitationsError = ''
  try {
    membersState.invitations = await api.listInvitations()
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return
    }
    membersState.invitationsError = isNetworkError(error)
      ? 'Invitations need a connection.'
      : errorText(error)
  } finally {
    membersState.invitationsLoading = false
  }
}

export function loadMembers(): void {
  void Promise.all([loadUsers(), loadGroups(), loadInvitations()])
}

/**
 * How many loaded members belong to each group, for the settings group list
 * (FR-MEMBER-011).
 */
export function groupMemberCounts(
  users: readonly UserSummary[],
): Map<string, number> {
  const counts = new Map<string, number>()
  for (const user of users) {
    for (const group of new Set(user.groups ?? [])) {
      counts.set(group, (counts.get(group) ?? 0) + 1)
    }
  }
  return counts
}

const GROUP_NAME_RULE =
  'Use lowercase letters, numbers, hyphens, and underscores.'

/** Why the server would refuse a new group name, or `null` (FR-MEMBER-008). */
function newGroupProblem(name: string): string | null {
  if (name === '') return 'Enter a group name.'
  if (!/^[a-z0-9_-]+$/.test(name)) return GROUP_NAME_RULE
  if (name === 'public') return 'The name public is reserved.'
  if (membersState.groups.some((group) => group.name === name)) {
    return 'Group already exists.'
  }
  return null
}

/**
 * Run one group request at a time, online only, and show its rejection in the
 * group list. Resolves to whether the server accepted it.
 */
async function runGroupAction(
  action: GroupAction,
  verb: string,
  request: () => Promise<void>,
): Promise<boolean> {
  if (membersState.groupBusy) return false
  membersState.groupNotice = ''
  if (!requireOnline(verb)) {
    membersState.groupsError = `${verb} needs a connection.`
    return false
  }
  membersState.groupBusy = action
  membersState.groupsError = ''
  try {
    await request()
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return false
    }
    membersState.groupsError = isNetworkError(error)
      ? `${verb} needs a connection.`
      : errorText(error)
    return false
  } finally {
    membersState.groupBusy = null
  }
  // The server's list may also hold groups single sign-on created meanwhile.
  void loadGroups()
  return true
}

/** FR-MEMBER-008: resolves to whether the group was created. */
export async function createGroup(rawName: string): Promise<boolean> {
  const name = rawName.trim()
  const problem = newGroupProblem(name)
  if (problem) {
    membersState.groupNotice = ''
    membersState.groupsError = problem
    return false
  }
  return runGroupAction(
    { kind: 'create', name },
    'Creating a group',
    async () => {
      const created = await api.createGroup(name)
      setGroups([
        ...membersState.groups.filter((group) => group.name !== created.name),
        created,
      ])
      membersState.groupNotice = `Created the ${created.name} group.`
    },
  )
}

/** FR-MEMBER-010: delete a custom group nobody holds, after a confirmation. */
export function deleteGroup(group: GroupSummary): void {
  if (group.builtin) {
    membersState.groupsError = 'Built-in groups cannot be deleted.'
    return
  }
  requestConfirm({
    title: `Delete the ${group.name} group?`,
    message:
      'Pages shared with this group lose that access. Removed members and past invitations that only named it will keep member instead.',
    confirmLabel: 'Delete group',
    action: async () => {
      await runGroupAction(
        { kind: 'delete', name: group.name },
        'Deleting a group',
        async () => {
          await api.deleteGroup(group.name)
          setGroups(
            membersState.groups.filter((entry) => entry.name !== group.name),
          )
          membersState.groupNotice = `Deleted the ${group.name} group.`
        },
      )
    },
  })
}

export async function createInvitation(): Promise<void> {
  if (!authState.isAdmin) {
    membersState.invitationsError = 'Only admins can invite members.'
    return
  }
  if (!requireOnline('Creating an invitation')) {
    membersState.invitationsError = 'Creating an invitation needs a connection.'
    return
  }
  const groups = sortGroups(membersState.inviteGroupsDraft)
  if (groups.length === 0) {
    membersState.invitationsError = 'Select at least one group.'
    return
  }
  const username = membersState.inviteUsernameDraft.trim()
  if (membersState.pinInviteUsername && username === '') {
    membersState.invitationsError = 'Enter a username before pinning it.'
    return
  }
  if (username !== '' && !validUsername(username)) {
    membersState.invitationsError = USERNAME_RULE
    return
  }
  membersState.creatingInvitation = true
  membersState.invitationsError = ''
  membersState.invitationNotice = ''
  membersState.createdInvitation = null
  membersState.createdInvitationLink = ''
  try {
    const created = await api.createInvitation(
      groups,
      username === '' ? null : username,
      membersState.pinInviteUsername,
    )
    membersState.inviteUsernameDraft = ''
    membersState.pinInviteUsername = false
    membersState.createdInvitation = created
    membersState.createdInvitationLink = invitationLink(
      created.code,
      location.origin,
    )
    membersState.invitationNotice = created.invitation.username
      ? `Invitation link ready with username ${created.invitation.username}.`
      : `Invitation link ready for ${formatGroupList(created.invitation.groups)}.`
    await loadInvitations()
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return
    }
    membersState.invitationsError = errorText(error)
  } finally {
    membersState.creatingInvitation = false
  }
}

export async function copyCreatedInvitation(): Promise<void> {
  if (!membersState.createdInvitationLink) return
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(membersState.createdInvitationLink)
    } else {
      copyTextFallback(membersState.createdInvitationLink)
    }
    membersState.invitationNotice = 'Invitation link copied.'
  } catch {
    membersState.invitationsError =
      'Could not copy the link. Select it and copy manually.'
  }
}

export function cancelInvitation(invitation: InvitationSummary): void {
  requestConfirm({
    title: `Cancel the ${formatGroupList(invitation.groups)} invitation?`,
    message:
      'The link will stop working immediately. This cannot be undone; create a new link to invite someone.',
    confirmLabel: 'Cancel invitation',
    action: async () => {
      try {
        await api.revokeInvitation(invitation.id)
        membersState.invitations = membersState.invitations.filter(
          (entry) => entry.id !== invitation.id,
        )
        if (membersState.createdInvitation?.invitation.id === invitation.id) {
          membersState.createdInvitation = null
          membersState.createdInvitationLink = ''
        }
        membersState.invitationNotice = 'Invitation cancelled.'
      } catch (error) {
        if (handleUnauthorized(error)) {
          closeSettings()
          return
        }
        membersState.invitationsError = errorText(error)
      }
    },
  })
}

export function archiveInvitation(invitation: InvitationSummary): void {
  requestConfirm({
    title: 'Archive this invitation?',
    message:
      'It will be hidden from this list. The member and their history stay untouched.',
    confirmLabel: 'Archive',
    action: async () => {
      membersState.archivingInvitationId = invitation.id
      try {
        await api.archiveInvitation(invitation.id)
        membersState.invitations = membersState.invitations.filter(
          (entry) => entry.id !== invitation.id,
        )
        membersState.invitationNotice = 'Invitation archived.'
      } catch (error) {
        if (handleUnauthorized(error)) {
          closeSettings()
          return
        }
        membersState.invitationsError = errorText(error)
      } finally {
        membersState.archivingInvitationId = null
      }
    },
  })
}

export function startUserEdit(user: UserSummary): void {
  membersState.editingUser = {
    id: user.id,
    username: user.username,
    password: '',
    groups: sortGroups(user.groups),
  }
  membersState.usersError = ''
}

export function cancelUserEdit(): void {
  membersState.editingUser = null
  membersState.usersError = ''
}

export async function saveUserEdit(): Promise<void> {
  const edit = membersState.editingUser
  if (!edit) return
  const username = edit.username.trim()
  if (username === '') {
    membersState.usersError = 'Username must not be empty.'
    return
  }
  const groups = sortGroups(edit.groups)
  if (groups.length === 0) {
    membersState.usersError = 'Select at least one group.'
    return
  }
  const existing = membersState.managedUsers.find((user) => user.id === edit.id)
  if (
    edit.id === authState.session?.user_id &&
    hasAdminGroup(existing?.groups) &&
    !hasAdminGroup(groups)
  ) {
    membersState.usersError = 'You cannot remove yourself from the admin group.'
    return
  }
  if (!requireOnline('Updating a user')) {
    membersState.usersError = 'Updating a user needs a connection.'
    return
  }
  membersState.savingUser = true
  membersState.usersError = ''
  try {
    const groupsChanged = !sameGroupSet(groups, existing?.groups ?? [])
    const updated = await api.updateUser(edit.id, {
      username,
      ...(edit.password !== '' ? { password: edit.password } : {}),
      ...(groupsChanged ? { groups } : {}),
    })
    applyUserSummary(updated)
    if (authState.session?.user_id === updated.id && edit.password !== '') {
      saveLocalAuth(edit.password)
    }
    void refreshUserDirectory()
    membersState.editingUser = null
    showNotice(`Updated ${updated.username}.`)
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return
    }
    membersState.usersError = errorText(error)
  } finally {
    membersState.savingUser = false
  }
}

export function removeUser(user: UserSummary): void {
  if (!authState.isAdmin) {
    membersState.usersError = 'Only admins can remove users.'
    return
  }
  if (user.id === authState.session?.user_id) {
    membersState.usersError = 'You cannot remove your own user.'
    return
  }
  if (membersState.managedUsers.length <= 1) {
    membersState.usersError = 'At least one user is required.'
    return
  }
  requestConfirm({
    title: `Remove ${user.username}?`,
    message:
      'Their sessions will be signed out. The account is soft-deleted, so its history and document ownership are kept for a future restore.',
    confirmLabel: 'Remove user',
    action: async () => {
      try {
        await api.deleteUser(user.id)
        forgetUserLocalData(user.id)
        setManagedUsers(
          membersState.managedUsers.filter((entry) => entry.id !== user.id),
        )
        if (membersState.editingUser?.id === user.id)
          membersState.editingUser = null
        showNotice(`Removed ${user.username}.`)
        void refreshUserDirectory()
      } catch (error) {
        if (handleUnauthorized(error)) {
          closeSettings()
          return
        }
        membersState.usersError = errorText(error)
      }
    },
  })
}
