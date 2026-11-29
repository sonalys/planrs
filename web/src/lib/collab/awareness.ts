import { COLLAB_COLORS } from '@/lib/utils/avatar'
import { tryUserId } from '@/lib/models/ids'
import type { UserId } from '@/lib/models/ids'

export interface AwarenessPresence {
  clientId: number
  id?: UserId
  name: string
  color: string
}

/** A remote text selection inside a plain input or content element. */
export interface AwarenessSelection extends AwarenessPresence {
  anchor: number
  head: number
  /** The selected text, truncated for the awareness payload. */
  text: string
  /** Text immediately before the range, used to relocate it after edits. */
  prefix: string
  /** Text immediately after the range, used to relocate it after edits. */
  suffix: string
}

export interface AwarenessPresenceResult {
  users: AwarenessPresence[]
  focused: Record<string, AwarenessPresence[]>
  selections: Record<string, AwarenessSelection[]>
  cells: Record<string, AwarenessPresence[]>
}

const SELECTION_FIELD_PREFIX = 'selection:'
export const CELL_FOCUS_FIELD = 'cellFocus'
export const MAX_SELECTION_TEXT = 280
export const MAX_SELECTION_CONTEXT = 48

/** Awareness field used to publish a selection inside `key`. */
export function selectionField(key: string): string {
  return `${SELECTION_FIELD_PREFIX}${key}`
}

/**
 * Fields that describe where a writer is. When a new caret or selection becomes
 * active, the older ones must be cleared so the user does not appear in two
 * places while their previous selection stays retained together with presence.
 */
export function clearOtherTextAwarenessFields(
  state: Record<string, unknown> | null,
  keep: string,
): string[] {
  if (!state) return []
  return Object.keys(state).filter(
    (field) =>
      field !== keep &&
      (field.startsWith('cursor:') || field.startsWith(SELECTION_FIELD_PREFIX)),
  )
}

/** Read the target key out of a `focus`/`cellFocus` awareness payload. */
export function awarenessFocusKey(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (!value || typeof value !== 'object') return ''
  const key = (value as { key?: unknown }).key
  return typeof key === 'string' ? key.trim() : ''
}

function integerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.trunc(value)
    : null
}

/** Validate and normalize an awareness selection payload. */
export function normalizeTextSelection(
  value: unknown,
): {
  anchor: number
  head: number
  text: string
  prefix: string
  suffix: string
} | null {
  if (!value || typeof value !== 'object') return null
  const record = value as {
    anchor?: unknown
    head?: unknown
    text?: unknown
    prefix?: unknown
    suffix?: unknown
  }
  const anchor = integerOrNull(record.anchor)
  const head = integerOrNull(record.head)
  if (anchor === null || head === null) return null
  return {
    anchor: Math.max(0, anchor),
    head: Math.max(0, head),
    text:
      typeof record.text === 'string'
        ? record.text.slice(0, MAX_SELECTION_TEXT)
        : '',
    prefix:
      typeof record.prefix === 'string'
        ? record.prefix.slice(-MAX_SELECTION_CONTEXT)
        : '',
    suffix:
      typeof record.suffix === 'string'
        ? record.suffix.slice(0, MAX_SELECTION_CONTEXT)
        : '',
  }
}

function nearestOccurrence(
  text: string,
  needle: string,
  hint: number,
  from = 0,
): number {
  if (needle === '') return -1
  let best = -1
  let bestDistance = Number.POSITIVE_INFINITY
  for (
    let index = text.indexOf(needle, Math.max(0, from));
    index !== -1;
    index = text.indexOf(needle, index + 1)
  ) {
    const distance = Math.abs(index - hint)
    if (distance < bestDistance) {
      best = index
      bestDistance = distance
    }
  }
  return best
}

/**
 * Map a remote character range onto the locally rendered text. When the text
 * changed underneath the selection, fall back to the selected snippet so the
 * highlight still lands on the right words.
 */
export function resolveTextSelection(
  text: string,
  selection: {
    anchor: number
    head: number
    text: string
    prefix?: string
    suffix?: string
  },
): { start: number; end: number } | null {
  const clamp = (value: number): number =>
    Math.min(Math.max(value, 0), text.length)
  const snippet = selection.text
  const prefix = selection.prefix ?? ''
  const suffix = selection.suffix ?? ''
  const hintStart = Math.min(clamp(selection.anchor), clamp(selection.head))
  const hintEnd = Math.max(clamp(selection.anchor), clamp(selection.head))

  // Fast path: the range still points at the same characters *and* the
  // surrounding context. Context matters when the selected text repeats, for
  // example when someone inserts the same word just before the selection.
  if (snippet !== '') {
    const exactEnd = hintStart + snippet.length
    const prefixMatches =
      prefix === '' ||
      text.slice(Math.max(0, hintStart - prefix.length), hintStart) ===
        prefix
    const suffixMatches =
      suffix === '' || text.slice(exactEnd, exactEnd + suffix.length) === suffix
    if (
      text.slice(hintStart, exactEnd) === snippet &&
      prefixMatches &&
      suffixMatches
    ) {
      return { start: hintStart, end: exactEnd }
    }
  } else if (prefix === '' && suffix === '') {
    // Offsets alone still describe the range. Table cells use this so their
    // selected text never crosses the awareness relay to unreadable clients.
    return { start: hintStart, end: hintEnd }
  }

  // Plain page sections and table cells are CRDT map strings, not Y.Text, so
  // they cannot publish Yjs relative positions. The surrounding characters
  // act as stable boundaries instead: edits before, after, or inside the
  // selection move the resolved range with the text.
  const prefixIndex =
    prefix !== ''
      ? nearestOccurrence(
          text,
          prefix,
          Math.max(0, hintStart - prefix.length),
        )
      : -1
  const start = prefixIndex === -1 ? hintStart : prefixIndex + prefix.length
  const suffixIndex =
    suffix !== ''
      ? nearestOccurrence(
          text,
          suffix,
          Math.max(start, hintEnd - suffix.length),
          start,
        )
      : -1

  if (suffixIndex !== -1 && suffixIndex >= start) {
    if (prefixIndex === -1) {
      if (snippet === '') {
        return { start: suffixIndex, end: suffixIndex }
      }
      const before = suffixIndex - snippet.length
      if (before >= 0 && text.slice(before, suffixIndex) === snippet) {
        return { start: before, end: suffixIndex }
      }
      const found = nearestOccurrence(
        text,
        snippet,
        Math.max(0, suffixIndex - snippet.length),
      )
      if (found !== -1 && found + snippet.length <= suffixIndex) {
        return { start: found, end: found + snippet.length }
      }
    }
    return { start, end: suffixIndex }
  }

  if (prefixIndex !== -1) {
    if (snippet === '') return { start, end: start }
    if (text.slice(start, start + snippet.length) === snippet) {
      return { start, end: start + snippet.length }
    }
    const found = nearestOccurrence(text, snippet, start, start)
    if (found !== -1) return { start: found, end: found + snippet.length }
    return {
      start,
      end: Math.min(text.length, start + snippet.length),
    }
  }

  if (snippet !== '') {
    const found = nearestOccurrence(text, snippet, hintStart)
    if (found === -1) return null
    return { start: found, end: found + snippet.length }
  }

  return { start: hintStart, end: hintStart }
}

/**
 * Split remote awareness states into the topbar presence list, the
 * section-level focus map, the table-cell focus map, and the text-selection
 * map. A focused cell supersedes its section marker, and a text editor has its
 * own selection field, so neither also appears as a coarse focus outline.
 */
export function collectAwarenessPresence(
  states: Iterable<readonly [number, Record<string, unknown>]>,
  selfClientId: number,
): AwarenessPresenceResult {
  const seen = new Set<string>()
  const users: AwarenessPresence[] = []
  const focused: Record<string, AwarenessPresence[]> = {}
  const selections: Record<string, AwarenessSelection[]> = {}
  const cells: Record<string, AwarenessPresence[]> = {}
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
        typeof user?.color === 'string'
          ? user.color
          : (COLLAB_COLORS[0] ?? 'var(--accent)'),
    }
    for (const [field, value] of Object.entries(state)) {
      if (!field.startsWith(SELECTION_FIELD_PREFIX)) continue
      const key = field.slice(SELECTION_FIELD_PREFIX.length).trim()
      const selection = normalizeTextSelection(value)
      if (key === '' || !selection) continue
      selections[key] = [
        ...(selections[key] ?? []),
        { ...presence, ...selection },
      ]
    }
    const focusKey = awarenessFocusKey(state.focus)
    const cellFocusKey = awarenessFocusKey(state[CELL_FOCUS_FIELD])
    const hasTextSelection = Object.entries(state).some(
      ([field, value]) =>
        (field.startsWith('cursor:') ||
          field.startsWith(SELECTION_FIELD_PREFIX)) &&
        value != null,
    )
    if (cellFocusKey !== '' && !hasTextSelection) {
      cells[cellFocusKey] = [...(cells[cellFocusKey] ?? []), presence]
    }
    // A focused cell says more than the section-level marker, and an editing
    // caret/selection already marks the cell, so the coarse outline stays off.
    if (focusKey !== '' && !hasTextSelection && cellFocusKey === '') {
      focused[focusKey] = [...(focused[focusKey] ?? []), presence]
    }
    const dedupeKey = name.toLowerCase()
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    users.push(presence)
  }
  users.sort((left, right) => left.name.localeCompare(right.name))
  return { users: users.slice(0, 8), focused, selections, cells }
}
