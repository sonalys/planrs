import type {
  InvitationSummary,
  UserDirectoryEntry,
  UserSummary,
} from './types'
import type { UserId } from './ids'

export interface UserEditState {
  id: UserId
  username: string
  password: string
  role: string
}

/**
 * What the signed-in user's own profile needs to change their account. Each
 * save resolves to `null` on success or to the reason it was rejected.
 */
export interface AccountControls {
  role: string
  online: boolean
  onSaveUsername: (username: string) => Promise<string | null>
  onSavePassword: (password: string) => Promise<string | null>
}

/** Whether a routed profile belongs to the signed-in user. */
export function isOwnProfile(
  sessionUserId: UserId | null | undefined,
  profileUserId: UserId | null | undefined,
): boolean {
  return (
    sessionUserId != null &&
    sessionUserId !== '' &&
    sessionUserId === profileUserId
  )
}

/**
 * Replace one user in a management list and keep the list sorted by username.
 * Used after a rename so the admin list updates without a reload.
 */
export function replaceManagedUser(
  users: UserSummary[],
  updated: UserSummary,
): UserSummary[] {
  return users
    .map((user) => (user.id === updated.id ? updated : user))
    .sort((left, right) => left.username.localeCompare(right.username))
}

/** Replace one user in the cached directory used by mentions and profiles. */
export function replaceDirectoryUser(
  users: UserDirectoryEntry[],
  updated: UserDirectoryEntry,
): UserDirectoryEntry[] {
  return users.map((user) =>
    user.id === updated.id
      ? { id: updated.id, username: updated.username }
      : user,
  )
}

export function userInitial(user: UserSummary): string {
  const name = user.username.trim()
  return (name.slice(0, 1) || '?').toUpperCase()
}

export function roleLabel(role: string): string {
  const label = role.trim()
  return label === ''
    ? 'Member'
    : label.charAt(0).toUpperCase() + label.slice(1)
}

export function invitationStatus(invitation: InvitationSummary): string {
  if (invitation.used_at) return 'Used'
  if (invitation.revoked_at) return 'Cancelled'
  if (Date.parse(invitation.expires_at) <= Date.now()) return 'Expired'
  return 'Active'
}

export function validUsername(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value)
}
