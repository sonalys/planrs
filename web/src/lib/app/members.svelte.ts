import { forgetUserLocalData } from '@/lib/api/cleanup'
import { api } from '@/lib/api/client'
import { graphqlMe, graphqlShareUsers } from '@/lib/api/graphql'
import { cacheJson, isNetworkError, readJsonArray } from '@/lib/api/offline'
import { errorText } from '@/lib/api/wasm'
import type {
  CreatedInvitation,
  InvitationSummary,
  RoleSummary,
  UserDirectoryEntry,
  UserSummary,
} from '@/lib/models/types'
import {
  replaceDirectoryUser,
  replaceManagedUser,
  type UserEditState,
  validUsername,
} from '@/lib/models/users'
import { invitationLink } from '@/lib/navigation/router'
import { copyTextFallback } from '@/lib/utils/clipboard'
import {
  authState,
  handleUnauthorized,
  saveLocalAuth,
  updateLocalAuthIdentity,
  USERNAME_RULE,
} from './auth.svelte'
import { connectionState, requireOnline } from './connection.svelte'
import { requestConfirm } from './dialogs.svelte'
import { showNotice } from './notices.svelte'
import { refreshCollaborationIdentity } from './pageDocument.svelte'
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
  roles = $state<RoleSummary[]>([])
  inviteRoleDraft = $state('member')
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
}

export const membersState = new MembersState()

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
    authState.session = { ...authState.session, username: updated.username }
    cacheJson('session', authState.session)
    updateLocalAuthIdentity()
    refreshCollaborationIdentity()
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
      if (fresh) {
        authState.session = fresh
        cacheJson('session', fresh)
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
        role: '',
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
      if (fresh) {
        authState.session = fresh
        cacheJson('session', fresh)
      }
    }
    if (authState.isAdmin) {
      // Admins may share with accounts that are not workspace members yet;
      // merge the full user list in the background without blocking the
      // dialog's first render.
      void api
        .listUsers()
        .then((users) => setManagedUsers(users))
        .catch(() => {
          // The GraphQL directory already rendered; keep it.
        })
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

async function loadRoles(): Promise<void> {
  if (!connectionState.networkOnline) return
  try {
    membersState.roles = await api.listRoles()
    const available = new Set([
      'admin',
      'member',
      ...membersState.roles.map((role) => role.name),
    ])
    if (!available.has(membersState.inviteRoleDraft)) {
      membersState.inviteRoleDraft = available.has('member')
        ? 'member'
        : [...available][0]
    }
  } catch (error) {
    if (handleUnauthorized(error)) {
      closeSettings()
      return
    }
    // Role options fall back to admin/member; invitations still validate
    // the role on the server.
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
  void Promise.all([loadUsers(), loadRoles(), loadInvitations()])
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
      membersState.inviteRoleDraft,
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
      : `Invitation link ready for the ${created.invitation.role} role.`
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
    title: `Cancel the ${invitation.role} invitation?`,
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
    role: user.role,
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
  if (!requireOnline('Updating a user')) {
    membersState.usersError = 'Updating a user needs a connection.'
    return
  }
  membersState.savingUser = true
  membersState.usersError = ''
  try {
    const roleChange =
      edit.id !== authState.session?.user_id &&
      edit.role !==
        membersState.managedUsers.find((user) => user.id === edit.id)?.role
    const updated = await api.updateUser(edit.id, {
      username,
      ...(edit.password !== '' ? { password: edit.password } : {}),
      ...(roleChange ? { role: edit.role } : {}),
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
