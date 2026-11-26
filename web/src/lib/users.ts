import type { UserDirectoryEntry, UserSummary } from './types'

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
