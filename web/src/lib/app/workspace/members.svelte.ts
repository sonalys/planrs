import { forgetUserLocalData } from '@/lib/api/cleanup'
import { api } from '@/lib/api/client'
import { graphqlMe } from '@/lib/api/graphql'
import { cacheJson, isNetworkError } from '@/lib/api/offline'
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
  isDeletedUser,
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
import {
  connectionState,
  requireOnline,
  workspace,
} from '@/lib/app/core/connection.svelte'
import { requestConfirm } from '@/lib/app/core/dialogs.svelte'
import { loadPageWriters } from '@/lib/app/core/documents.svelte'
import { showNotice } from '@/lib/app/core/notices.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { refreshCollaborationIdentity } from '@/lib/app/page/pageDocument.svelte'
import { endsMemberSession } from '@/lib/app/core/session.svelte'
import { closeSettings } from './settings.svelte'
import { closeShare } from './share.svelte'
import { refreshUserDirectory } from './workspaceLoad'

class MembersState {
  managedUsers = $state<UserSummary[]>([])
  userDirectory = $state<UserDirectoryEntry[]>([])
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

  groupBusy = $state<GroupAction | null>(null)
  groupsError = $state('')
  groupNotice = $state('')
}

export const membersState = new MembersState()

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

export function resetGuestUserDirectory(): void {
  membersState.userDirectory = []
  membersState.managedUsers = []
  membersState.groups = []
}

const SIGNED_OUT_REASON = 'You are signed out. Sign in and try again.'

function accountOnline(): boolean {
  return (
    connectionState.networkOnline &&
    (typeof navigator === 'undefined' || navigator.onLine)
  )
}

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
  saveLocalAuth(password)
  return null
}

export async function saveProfileDisplayName(name: {
  first_name: string | null
  last_name: string | null
}): Promise<string | null> {
  if (!authState.session) return SIGNED_OUT_REASON
  if (!accountOnline()) return 'Changing your name needs a connection.'
  let updated: UserSummary
  try {
    updated = await api.updateUser(authState.session.user_id, {
      first_name: name.first_name,
      last_name: name.last_name,
    })
  } catch (error) {
    if (handleUnauthorized(error)) return SIGNED_OUT_REASON
    return errorText(error)
  }
  applyUserSummary(updated)
  void refreshUserDirectory()
  return null
}

export async function saveProfileAvatarUrl(
  avatarUrl: string | null,
): Promise<string | null> {
  if (!authState.session) return SIGNED_OUT_REASON
  if (!accountOnline()) return 'Changing your avatar needs a connection.'
  let updated: UserSummary
  try {
    updated = await api.updateUser(authState.session.user_id, {
      avatar_url: avatarUrl,
    })
  } catch (error) {
    if (handleUnauthorized(error)) return SIGNED_OUT_REASON
    return errorText(error)
  }
  applyUserSummary(updated)
  void refreshUserDirectory()
  return null
}

export async function uploadProfileAvatar(file: File): Promise<string | null> {
  if (!authState.session) return SIGNED_OUT_REASON
  if (!accountOnline()) return 'Uploading an avatar needs a connection.'
  let updated: UserSummary
  try {
    updated = await api.uploadAvatar(file)
  } catch (error) {
    if (handleUnauthorized(error)) return SIGNED_OUT_REASON
    return errorText(error)
  }
  applyUserSummary(updated)
  void refreshUserDirectory()
  return null
}

export async function removeProfileAvatar(): Promise<string | null> {
  if (!authState.session) return SIGNED_OUT_REASON
  if (!accountOnline()) return 'Removing your avatar needs a connection.'
  let updated: UserSummary
  try {
    updated = await api.removeAvatar()
  } catch (error) {
    if (handleUnauthorized(error)) return SIGNED_OUT_REASON
    return errorText(error)
  }
  applyUserSummary(updated)
  void refreshUserDirectory()
  return null
}

function cachedUserSummaries(
  entries: readonly UserDirectoryEntry[],
): UserSummary[] {
  const summaries: UserSummary[] = []
  for (const entry of entries) {
    if (entry.groups === undefined) continue
    summaries.push({
      id: entry.id,
      username: entry.username,
      groups: [...entry.groups],
      first_name: entry.first_name ?? null,
      last_name: entry.last_name ?? null,
      avatar_url: entry.avatar_url ?? null,
      ...(entry.deleted_at ? { deleted_at: entry.deleted_at } : {}),
    })
  }
  return summaries
}

export function applyDirectoryUsers(
  next: UserSummary[],
  persist = false,
): void {
  const nextIds = new Set(next.map((entry) => entry.id))
  const preservedActivity = membersState.userDirectory.filter(
    (entry) => !nextIds.has(entry.id) && entry.username.trim() !== '',
  )
  membersState.managedUsers = next.filter((entry) => !isDeletedUser(entry))
  membersState.userDirectory = [...next, ...preservedActivity]
  if (persist) void workspace.syncCachedUsers(next)
}

function applyUserSummary(updated: UserSummary): void {
  const hadManaged = membersState.managedUsers.length > 0
  const nextManaged = replaceManagedUser(membersState.managedUsers, updated)
  const nextDirectory = replaceDirectoryUser(membersState.userDirectory, updated)
  membersState.managedUsers = nextManaged
  membersState.userDirectory = nextDirectory
  if (hadManaged && nextManaged.length > 0) {
    void workspace.syncCachedUsers(cachedUserSummaries(nextDirectory))
  }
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
  membersState.usersLoading = true
  membersState.usersError = ''
  try {
    applyDirectoryUsers(await workspace.listUsers())
    if (
      workspace.kind === 'remote' &&
      !membersState.managedUsers.some(
        (user) => user.id === authState.session?.user_id,
      )
    ) {
      const fresh = await graphqlMe()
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
    membersState.usersError = errorText(error)
  } finally {
    membersState.usersLoading = false
  }
}

export async function loadShareUsers(): Promise<void> {
  membersState.usersLoading = true
  membersState.usersError = ''
  try {
    const [users, groups] = await Promise.all([
      workspace.listUsers(),
      workspace.listGroups(),
    ])
    applyDirectoryUsers(users)
    setGroups(groups)
    if (
      workspace.kind === 'remote' &&
      !membersState.managedUsers.some(
        (user) => user.id === authState.session?.user_id,
      )
    ) {
      const fresh = await graphqlMe()
      if (!endsMemberSession(fresh) && fresh) {
        authState.session = fresh
        cacheJson('session', fresh)
        updateLocalAuthIdentity()
        refreshCollaborationIdentity()
      }
    }
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeShare()
      return
    }
    membersState.usersError = errorText(error)
  } finally {
    membersState.usersLoading = false
  }
}
function setGroups(next: GroupSummary[], persist = false): void {
  membersState.groups = next
  if (persist) void workspace.syncCachedGroups(next)
  const available = new Set([
    ADMIN_GROUP,
    MEMBER_GROUP,
    ...membersState.groups.map((group) => group.name),
  ])
  const kept = sortGroups([
    MEMBER_GROUP,
    ...membersState.inviteGroupsDraft.filter((group) => available.has(group)),
  ])
  membersState.inviteGroupsDraft = kept
}

export async function loadGroups(): Promise<void> {
  try {
    setGroups(await workspace.listGroups())
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return
    }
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

function newGroupProblem(name: string): string | null {
  if (name === '') return 'Enter a group name.'
  if (!/^[a-z0-9_-]+$/.test(name)) return GROUP_NAME_RULE
  if (name === 'public' || name === 'all') {
    return `The name ${name} is reserved.`
  }
  if (membersState.groups.some((group) => group.name === name)) {
    return 'Group already exists.'
  }
  return null
}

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
  void loadGroups()
  return true
}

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
      setGroups(
        [
          ...membersState.groups.filter((group) => group.name !== created.name),
          created,
        ],
        true,
      )
      membersState.groupNotice = `Created the ${created.name} group.`
    },
  )
}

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
            true,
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
  const groups = sortGroups([MEMBER_GROUP, ...membersState.inviteGroupsDraft])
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
    groups: sortGroups([MEMBER_GROUP, ...user.groups]),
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
  const groups = sortGroups([MEMBER_GROUP, ...edit.groups])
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
    if (groupsChanged && routingState.selectedId) {
      void loadPageWriters(routingState.selectedId)
    }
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
        const deletedAt = new Date().toISOString()
        forgetUserLocalData(user.id)
        const nextDirectory = cachedUserSummaries(
          membersState.userDirectory,
        ).map((entry) =>
          entry.id === user.id
            ? { ...entry, groups: [], deleted_at: deletedAt }
            : entry,
        )
        if (!nextDirectory.some((entry) => entry.id === user.id)) {
          nextDirectory.push({
            id: user.id,
            username: user.username,
            groups: [],
            first_name: user.first_name ?? null,
            last_name: user.last_name ?? null,
            avatar_url: user.avatar_url ?? null,
            deleted_at: deletedAt,
          })
        }
        applyDirectoryUsers(nextDirectory, true)
        if (membersState.editingUser?.id === user.id)
          membersState.editingUser = null
        showNotice(`Removed ${user.username}.`)
        void refreshUserDirectory()
        if (routingState.selectedId) {
          void loadPageWriters(routingState.selectedId)
        }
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
