import { isDeletedUser } from '@/lib/models/workspace/users'
import { authState } from './auth.svelte'
import { coreLifecycle } from './lifecycle'

export function automationUserNames(): Record<string, string> {
  const names: Record<string, string> = {}
  for (const user of coreLifecycle.getUserDirectory()) {
    const username = user.username?.trim()
    if (user.id && username) names[user.id] = username
  }
  const current = authState.currentUserSummary
  if (current?.id && current.username?.trim() && !names[current.id]) {
    names[current.id] = current.username.trim()
  }
  return names
}

export function automationGroupMembers(): Record<string, string[]> {
  const byGroup = new Map<string, Set<string>>()
  const addGroup = (groupName: string, userId: string) => {
    let set = byGroup.get(groupName)
    if (!set) {
      set = new Set()
      byGroup.set(groupName, set)
    }
    set.add(userId)
  }
  const add = (
    userId: string | undefined,
    groups: readonly string[] | undefined,
  ) => {
    if (!userId) return
    addGroup('member', userId)
    if (!groups) return
    for (const raw of groups) {
      const name = raw.trim().toLowerCase()
      if (!name) continue
      addGroup(name, userId)
    }
  }
  for (const user of coreLifecycle.getUserDirectory()) {
    if (isDeletedUser(user)) continue
    add(user.id, user.groups)
  }
  const session = authState.session
  if (session?.user_id) {
    add(session.user_id, session.groups)
  }
  const result: Record<string, string[]> = {}
  for (const [name, ids] of byGroup) {
    result[name] = [...ids].sort()
  }
  return result
}
