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
