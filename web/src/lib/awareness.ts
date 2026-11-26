import { COLLAB_COLORS } from './avatar'
import { tryUserId } from './ids'
import type { UserId } from './ids'

export interface AwarenessPresence {
  clientId: number
  id?: UserId
  name: string
  color: string
}

/**
 * Split remote awareness states into the topbar presence list and the
 * section-level focus map. A text editor has its own y-prosemirror caret, so
 * its section is not also outlined as a coarse focus marker.
 */
export function collectAwarenessPresence(
  states: Iterable<readonly [number, Record<string, unknown>]>,
  selfClientId: number,
): {
  users: AwarenessPresence[]
  focused: Record<string, AwarenessPresence[]>
} {
  const seen = new Set<string>()
  const users: AwarenessPresence[] = []
  const focused: Record<string, AwarenessPresence[]> = {}
  for (const [clientId, state] of states) {
    if (clientId === selfClientId) continue
    const user = state.user as
      | { id?: unknown; name?: unknown; color?: unknown }
      | undefined
    const name = typeof user?.name === 'string' ? user.name.trim() : ''
    if (name === '') continue
    const id = tryUserId(user?.id)
    const presence: AwarenessPresence = {
      clientId,
      ...(id ? { id } : {}),
      name,
      color:
        typeof user?.color === 'string' ? user.color : COLLAB_COLORS[0]!,
    }
    const focus = state.focus as { key?: unknown } | null | undefined
    const focusKey = typeof focus?.key === 'string' ? focus.key.trim() : ''
    const hasTextCursor = Object.entries(state).some(
      ([field, value]) => field.startsWith('cursor:') && value != null,
    )
    if (focusKey !== '' && !hasTextCursor) {
      focused[focusKey] = [...(focused[focusKey] ?? []), presence]
    }
    const dedupeKey = name.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    users.push(presence)
  }
  users.sort((left, right) => left.name.localeCompare(right.name))
  return { users: users.slice(0, 8), focused }
}
