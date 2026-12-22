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

export const MAX_PROFILE_NAME_CHARS = 100
const MAX_AVATAR_URL_BYTES = 2048
const MAX_AVATAR_BYTES = 5 * 1024 * 1024

export const AVATAR_ACCEPT =
  'image/png,image/jpeg,image/gif,image/webp,image/avif'

const ALLOWED_AVATAR_MEDIA_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])

const UPLOADED_AVATAR_PATH =
  /^\/api\/avatars\/[0-9a-f]{64}\.(png|jpg|gif|webp|avif)$/

export interface AccountControls {
  groups: string[]
  online: boolean
  oidcManaged?: boolean
  ssoName?: string | null
  onSaveUsername: (username: string) => Promise<string | null>
  onSavePassword: (password: string) => Promise<string | null>
  onSaveName?: (name: {
    first_name: string | null
    last_name: string | null
  }) => Promise<string | null>
  onSaveAvatarUrl?: (avatarUrl: string | null) => Promise<string | null>
  onUploadAvatar?: (file: File) => Promise<string | null>
  onRemoveAvatar?: () => Promise<string | null>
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

export function isDeletedUser(
  user: { deleted_at?: string | null } | null | undefined,
): boolean {
  return typeof user?.deleted_at === 'string' && user.deleted_at.trim() !== ''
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
          ...(updated.groups !== undefined
            ? { groups: updated.groups }
            : user.groups !== undefined
              ? { groups: user.groups }
              : {}),
          ...updatedProfile(updated, user),
          ...(updated.deleted_at !== undefined
            ? { deleted_at: updated.deleted_at }
            : user.deleted_at !== undefined
              ? { deleted_at: user.deleted_at }
              : {}),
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

export function memberSearchOption(user: UserDirectoryEntry): {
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

const GROUP_MENTION_PREFIX = 'group:'

function isGroupMentionId(id: string): boolean {
  return (
    id.startsWith(GROUP_MENTION_PREFIX) &&
    id.length > GROUP_MENTION_PREFIX.length
  )
}

export function groupNameFromMentionId(id: string): string | null {
  if (!isGroupMentionId(id)) return null
  const name = id.slice(GROUP_MENTION_PREFIX.length).trim()
  return name === '' ? null : name
}

const ALL_GROUP_ALIAS = 'all'

function canonicalGroupName(name: string): string {
  const normalized = name.trim().toLowerCase()
  return normalized === ALL_GROUP_ALIAS ? MEMBER_GROUP : normalized
}

export function groupMentionId(groupName: string): string {
  return `${GROUP_MENTION_PREFIX}${canonicalGroupName(groupName)}`
}

export function isSelfOrMemberGroupMention(
  mentionId: string,
  currentUser: MentionUser | null | undefined,
  users: readonly MentionUser[] = [],
): boolean {
  if (!mentionId || !currentUser?.id) return false
  if (mentionId === currentUser.id) return true
  const groupName = groupNameFromMentionId(mentionId)
  if (!groupName) return false
  const needle = canonicalGroupName(groupName)
  if (needle === MEMBER_GROUP) return true
  const groups =
    currentUser.groups && currentUser.groups.length > 0
      ? currentUser.groups
      : (users.find((user) => user.id === currentUser.id)?.groups ?? [])
  return groups.some((group) => group.trim().toLowerCase() === needle)
}

export function groupMentionMembers(
  groupName: string,
  users: readonly MentionUser[],
): MentionUser[] {
  const needle = canonicalGroupName(groupName)
  if (!needle) return []
  const byId = new Map<string, MentionUser>()
  for (const user of users) {
    if (isDeletedUser(user)) continue
    if (
      needle === MEMBER_GROUP ||
      (user.groups ?? []).some((group) => group.trim().toLowerCase() === needle)
    ) {
      if (!byId.has(user.id)) byId.set(user.id, user)
    }
  }
  return [...byId.values()].sort((left, right) =>
    memberDisplayName(left).localeCompare(memberDisplayName(right)),
  )
}

export interface MentionUser extends MemberProfile {
  id: UserId
  username: string
  groups?: readonly string[]
  deleted_at?: string | null
}

export interface MentionGroup {
  name: string
  builtin?: boolean
}

export type MentionOption =
  | { kind: 'user'; user: MentionUser }
  | { kind: 'group'; name: string; memberCount: number }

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
    !isDeletedUser(user) &&
    (memberMatchesQuery(user, text) ||
      (ids && user.id.toLowerCase().includes(text)))
  const found = users.filter(matches)
  if (
    currentUser &&
    !isDeletedUser(currentUser) &&
    (text === 'me' || (writerFirst && matches(currentUser)))
  ) {
    return [
      currentUser,
      ...found.filter((user) => user.id !== currentUser.id),
    ].slice(0, 8)
  }
  return found.slice(0, 8)
}

export function mentionOptions(
  users: readonly MentionUser[],
  groups: readonly MentionGroup[],
  query: string,
  currentUser: MentionUser | null,
): MentionOption[] {
  const text = query.trim().toLowerCase()
  const userItems: MentionOption[] = userMentionOptions(
    users,
    query,
    currentUser,
  ).map((user) => ({ kind: 'user', user }))
  if (groups.length === 0) return userItems
  const seen = new Set<string>()
  const counts = new Map<string, number>()
  const uniqueUsers = new Set<string>()
  for (const user of users) {
    if (isDeletedUser(user)) continue
    uniqueUsers.add(user.id)
    for (const group of user.groups ?? []) {
      const normalized = group.trim().toLowerCase()
      if (normalized) counts.set(normalized, (counts.get(normalized) ?? 0) + 1)
    }
  }
  counts.set(MEMBER_GROUP, uniqueUsers.size)
  const groupItems: MentionOption[] = []
  for (const group of groups) {
    const name = group.name.trim().toLowerCase()
    if (!name || seen.has(name)) continue
    seen.add(name)
    const matchesAlias =
      name === MEMBER_GROUP && text !== '' && ALL_GROUP_ALIAS.includes(text)
    if (
      text === '' ||
      name.includes(text) ||
      groupLabel(name).toLowerCase().includes(text) ||
      matchesAlias
    ) {
      groupItems.push({
        kind: 'group',
        name,
        memberCount: counts.get(name) ?? 0,
      })
    }
  }
  const allAliasMatch =
    text !== '' && ALL_GROUP_ALIAS.startsWith(text) && text.length >= 2
  groupItems.sort((a, b) => {
    if (a.kind !== 'group' || b.kind !== 'group') return 0
    if (allAliasMatch) {
      if (a.name === MEMBER_GROUP) return -1
      if (b.name === MEMBER_GROUP) return 1
    }
    return a.name.localeCompare(b.name)
  })
  const limitedGroups = groupItems.slice(0, 6)
  if (
    text === ALL_GROUP_ALIAS &&
    limitedGroups[0]?.kind === 'group' &&
    limitedGroups[0].name === MEMBER_GROUP
  ) {
    return [limitedGroups[0], ...userItems, ...limitedGroups.slice(1)]
  }
  return [...userItems, ...limitedGroups]
}

export function userInitial(user: NamedMember): string {
  return nameInitial(memberDisplayName(user))
}

export function nameInitial(name: string): string {
  return (Array.from(name.trim())[0] ?? '?').toUpperCase()
}

export function isUploadedAvatarUrl(value: unknown): boolean {
  return typeof value === 'string' && UPLOADED_AVATAR_PATH.test(value.trim())
}

export function safeAvatarUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (UPLOADED_AVATAR_PATH.test(trimmed)) return trimmed
  try {
    const url = new URL(trimmed)
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.href
      : null
  } catch {
    return null
  }
}

export function validateProfileName(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (/[\p{Cc}]/u.test(trimmed)) {
    return 'Name cannot contain control characters.'
  }
  if (Array.from(trimmed).length > MAX_PROFILE_NAME_CHARS) {
    return `Name can be at most ${MAX_PROFILE_NAME_CHARS} characters.`
  }
  return null
}

export function validateAvatarUrlInput(value: string): string | null {
  const trimmed = value.trim()
  if (trimmed === '') return null
  if (new TextEncoder().encode(trimmed).length > MAX_AVATAR_URL_BYTES) {
    return 'Avatar URL is too long.'
  }
  if (/[\p{Cc}]/u.test(trimmed)) {
    return 'Enter an http or https image URL.'
  }
  try {
    const url = new URL(trimmed)
    if (
      (url.protocol === 'https:' || url.protocol === 'http:') &&
      url.hostname !== ''
    ) {
      return null
    }
  } catch {}
  return 'Enter an http or https image URL.'
}

export function validateAvatarFile(file: File): string | null {
  if (file.size === 0) return 'Choose an image to upload.'
  if (file.size > MAX_AVATAR_BYTES) {
    return 'Choose an image smaller than 5 MiB.'
  }
  const type = file.type.trim().toLowerCase()
  if (type !== '' && !ALLOWED_AVATAR_MEDIA_TYPES.has(type)) {
    return 'Upload a PNG, JPEG, GIF, WebP, or AVIF image.'
  }
  return null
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
