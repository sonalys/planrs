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

export interface GroupAction {
  kind: 'create' | 'delete'
  name: string
}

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

export function sortGroups(groups: readonly string[]): string[] {
  const unique = [
    ...new Set(
      groups.map((group) => group.trim()).filter((group) => group !== ''),
    ),
  ]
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

export function formatGroupList(groups?: readonly string[] | null): string {
  const ordered = sortGroups(groups ?? [])
  return ordered.length > 0 ? ordered.join(', ') : MEMBER_GROUP
}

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

export function replaceManagedUser(
  users: UserSummary[],
  updated: UserSummary,
): UserSummary[] {
  return users
    .map((user) => (user.id === updated.id ? updated : user))
    .sort((left, right) => left.username.localeCompare(right.username))
}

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

interface NamedMember extends MemberProfile {
  username?: string | null
}

export function memberDisplayName(user: NamedMember): string {
  const fullName = [user.first_name, user.last_name]
    .map((part) => part?.trim() ?? '')
    .filter((part) => part !== '')
    .join(' ')
  return fullName || (user.username?.trim() ?? '')
}

export function hasFullName(user: NamedMember): boolean {
  return memberDisplayName(user) !== (user.username?.trim() ?? '')
}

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

export function memberMatchesQuery(user: NamedMember, query: string): boolean {
  const text = query.trim().toLowerCase()
  if (text === '') return true
  return [user.username ?? '', memberDisplayName(user)].some((field) =>
    field.toLowerCase().includes(text),
  )
}

export interface MentionUser extends MemberProfile {
  id: UserId
  username: string
}

export function userMentionOptions<User extends MentionUser>(
  users: readonly User[],
  query: string,
  currentUser: User | null,
  {
    writerFirst = false,
    ids = true,
  }: { writerFirst?: boolean; ids?: boolean } = {},
): User[] {
  const text = query.trim().toLowerCase()
  const matches = (user: User): boolean =>
    memberMatchesQuery(user, text) ||
    (ids && user.id.toLowerCase().includes(text))
  const found = users.filter(matches)
  if (currentUser && (text === 'me' || (writerFirst && matches(currentUser)))) {
    return [
      currentUser,
      ...found.filter((user) => user.id !== currentUser.id),
    ].slice(0, 8)
  }
  return found.slice(0, 8)
}

export function userInitial(user: NamedMember): string {
  return nameInitial(memberDisplayName(user))
}

export function nameInitial(name: string): string {
  return (Array.from(name.trim())[0] ?? '?').toUpperCase()
}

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
