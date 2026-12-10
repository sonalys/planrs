import type {
  ActivityPerson,
  InvitationSummary,
  MemberProfile,
  UserDirectoryEntry,
  UserSummary,
} from '@/lib/models/types'
import type { UserId } from '@/lib/models/ids'

export const ADMIN_GROUP = 'admin'
export const MEMBER_GROUP = 'member'

export interface UserEditState {
  id: UserId
  username: string
  password: string
  groups: string[]
}

/** A group request in flight, for the settings group list (FR-MEMBER-011). */
export interface GroupAction {
  kind: 'create' | 'delete'
  name: string
}

/**
 * What the signed-in user's own profile needs to change their account. Each
 * save resolves to `null` on success or to the reason it was rejected.
 */
export interface AccountControls {
  groups: string[]
  online: boolean
  onSaveUsername: (username: string) => Promise<string | null>
  onSavePassword: (password: string) => Promise<string | null>
}

export function isAdminGroup(group: string): boolean {
  return group === ADMIN_GROUP
}

export function hasAdminGroup(groups?: readonly string[] | null): boolean {
  return Array.isArray(groups) && groups.includes(ADMIN_GROUP)
}

/**
 * Deduplicate and order group names with built-ins first (`admin`, `member`),
 * then custom groups alphabetically.
 */
export function sortGroups(groups: readonly string[]): string[] {
  const unique = [...new Set(groups.map((group) => group.trim()).filter((group) => group !== ''))]
  return unique.sort((left, right) => {
    if (left === right) return 0
    if (left === ADMIN_GROUP) return -1
    if (right === ADMIN_GROUP) return 1
    if (left === MEMBER_GROUP) return -1
    if (right === MEMBER_GROUP) return 1
    return left.localeCompare(right)
  })
}

export function sameGroupSet(
  left: readonly string[],
  right: readonly string[],
): boolean {
  const a = sortGroups(left)
  const b = sortGroups(right)
  if (a.length !== b.length) return false
  return a.every((group, index) => group === b[index])
}

/** Comma-separated display list of group names, falling back to `member`. */
export function formatGroupList(groups?: readonly string[] | null): string {
  const ordered = sortGroups(groups ?? [])
  return ordered.length > 0 ? ordered.join(', ') : MEMBER_GROUP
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
      ? {
          id: updated.id,
          username: updated.username,
          ...updatedProfile(updated, user),
        }
      : user,
  )
}

/**
 * A member's name and picture after an update; a field the update does not
 * carry keeps its previous value, while `null` clears it.
 */
export function updatedProfile(
  next: MemberProfile,
  previous: MemberProfile,
): MemberProfile {
  return {
    first_name:
      next.first_name === undefined ? previous.first_name : next.first_name,
    last_name:
      next.last_name === undefined ? previous.last_name : next.last_name,
    avatar_url:
      next.avatar_url === undefined ? previous.avatar_url : next.avatar_url,
  }
}

/** The fields a member's shown name comes from. */
interface NamedMember extends MemberProfile {
  username?: string | null
}

/**
 * The name the app shows for a member: the first and last name when the
 * account has either, and the username otherwise (FR-PROFILE-060).
 */
export function memberDisplayName(user: NamedMember): string {
  const fullName = [user.first_name, user.last_name]
    .map((part) => part?.trim() ?? '')
    .filter((part) => part !== '')
    .join(' ')
  return fullName || (user.username?.trim() ?? '')
}

/** Whether a member is shown by a full name, so the username shows beside it. */
export function hasFullName(user: NamedMember): boolean {
  return memberDisplayName(user) !== (user.username?.trim() ?? '')
}

/**
 * A people-picker entry for a member: the shown name as the title, the
 * username beside a full name and their groups as the description, and the
 * username as a search keyword (FR-PROFILE-060, FR-PROFILE-062).
 */
export function memberSearchOption(user: UserSummary): {
  id: UserId
  title: string
  description: string
  keywords: string
} {
  const groups = sortGroups(user.groups ?? []).join(', ')
  return {
    id: user.id,
    title: memberDisplayName(user) || user.username,
    description: [hasFullName(user) ? `@${user.username.trim()}` : '', groups]
      .filter((part) => part.trim() !== '')
      .join(' · '),
    keywords: user.username,
  }
}

/**
 * Whether a member matches a people search by username or shown name
 * (FR-PROFILE-060); an empty query matches everyone.
 */
export function memberMatchesQuery(user: NamedMember, query: string): boolean {
  const text = query.trim().toLowerCase()
  if (text === '') return true
  return [user.username ?? '', memberDisplayName(user)].some((field) =>
    field.toLowerCase().includes(text),
  )
}

/** A user a mention picker can list: their id, username, name and picture. */
export interface MentionUser extends MemberProfile {
  id: UserId
  username: string
}

/**
 * The users a mention picker lists for what is typed after `@`, at most 8:
 * those whose username, shown name, or id holds it (FR-PROFILE-060), and the
 * signed-in user first for `me`. `writerFirst` puts the signed-in user first
 * whenever they match, and `ids: false` searches names only (FR-AUTO-109).
 */
export function userMentionOptions<User extends MentionUser>(
  users: readonly User[],
  query: string,
  currentUser: User | null,
  { writerFirst = false, ids = true }: { writerFirst?: boolean; ids?: boolean } = {},
): User[] {
  const text = query.trim().toLowerCase()
  const matches = (user: User): boolean =>
    memberMatchesQuery(user, text) || (ids && user.id.toLowerCase().includes(text))
  const found = users.filter(matches)
  if (currentUser && (text === 'me' || (writerFirst && matches(currentUser)))) {
    return [
      currentUser,
      ...found.filter((user) => user.id !== currentUser.id),
    ].slice(0, 8)
  }
  return found.slice(0, 8)
}

/** The first letter of the member's shown name (FR-PROFILE-061). */
export function userInitial(user: NamedMember): string {
  return nameInitial(memberDisplayName(user))
}

/** The first letter of a name, upper-cased, or `?` for an empty name. */
export function nameInitial(name: string): string {
  return (Array.from(name.trim())[0] ?? '?').toUpperCase()
}

/**
 * A picture URL the app may load: absolute `http` or `https` only, matching
 * what the server stores (FR-OIDC-051). Anything else shows the letter.
 */
export function safeAvatarUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.href
      : null
  } catch {
    return null
  }
}

export function groupLabel(group: string): string {
  const label = group.trim()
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

/**
 * The name page activity shows for a person: their shown name when the
 * directory has them (FR-PROFILE-060), else the activity's username.
 */
export function activityName(
  person: ActivityPerson | null | undefined,
  directory: readonly UserDirectoryEntry[] = [],
): string {
  if (!person) return 'Unknown'
  if (person.id === '*') return 'Guest'
  const known = directory.find((user) => user.id === person.id)
  return (
    (known ? memberDisplayName(known) : '') ||
    person.username?.trim() ||
    `User ${person.id.slice(0, 6)}`
  )
}
