import { COLLAB_COLORS } from '@/lib/utils/avatar'
import {
  tryCanvasObjectId,
  tryDocumentId,
  tryUserId,
} from '@/lib/models/ids'
import type { CanvasObjectId, DocumentId, UserId } from '@/lib/models/ids'
import { safeAvatarUrl } from '@/lib/models/workspace/users'

/**
 * The identity a client publishes in its awareness `user` field: the
 * member's id and shown name (FR-PRESENCE-018). No picture: a peer could
 * publish any address and make every viewer load it, so pictures come from
 * the member directory by id instead.
 */
export interface AwarenessUser {
  id?: UserId
  name: string
  color: string
}

/** The picture the member directory has for a member, if any. */
export type PictureOf = (id: UserId) => string | null | undefined

export interface AwarenessPresence {
  clientId: number
  id?: UserId
  name: string
  color: string
  /** An absolute http(s) picture URL; absent when the member has none. */
  avatar?: string
}

/**
 * Who a client belongs to: its user id, or for a client without one, such as
 * a guest, its lower-cased name (FR-PRESENCE-002). Empty when the client has
 * neither, so it is not shown.
 */
export function awarenessMemberKey(user: unknown): string {
  if (!user || typeof user !== 'object') return ''
  const { id, name } = user as { id?: unknown; name?: unknown }
  const userId = tryUserId(id)
  if (userId) return `id:${userId}`
  const trimmed = typeof name === 'string' ? name.trim() : ''
  return trimmed === '' ? '' : `name:${trimmed.toLowerCase()}`
}

/** The single awareness field that carries a client's continuous selection. */
export const SELECTION_FIELD = 'selection'
export const CELL_FOCUS_FIELD = 'cellFocus'
/** FR-CANVAS-060: where a client's pointer is inside a canvas block. */
export const POINTER_FIELD = 'pointer'
/** FR-CANVAS-062: the objects a client has selected inside a canvas block. */
export const CANVAS_SELECTION_FIELD = 'canvasSelection'
/** More selected objects than this are not published. */
export const MAX_CANVAS_SELECTION = 200
/** FR-CANVAS-064: where a client is looking inside a canvas block. */
export const CANVAS_VIEW_FIELD = 'canvasView'
/** FR-AUTO-235: where a client's pointer is inside an automation flow canvas. */
export const FLOW_POINTER_FIELD = 'flowPointer'
/** FR-AUTO-235: the nodes a client has selected inside an automation flow canvas. */
export const FLOW_SELECTION_FIELD = 'flowSelection'
/** More selected flow nodes than this are not published. */
export const MAX_FLOW_SELECTION = 64
/** FR-AUTO-235: where a client is looking inside an automation flow canvas. */
export const FLOW_VIEW_FIELD = 'flowView'
const MAX_FLOW_ID_LENGTH = 128
const MIN_FLOW_COORD = -100_000
const MAX_FLOW_COORD = 100_000
const MIN_FLOW_ZOOM = 0.05
const MAX_FLOW_ZOOM = 8
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control characters in untrusted awareness keys
const FLOW_CONTROL_CHARS = /[\u0000-\u001f\u007f]/
export const MAX_SELECTION_TEXT = 280
export const MAX_SELECTION_CONTEXT = 48
export const MAX_SELECTION_PARTS = 64
const MAX_SELECTION_REFERENCES = 32

/** Identity of an inline reference or mention inside one content block. */
export interface AwarenessOpaqueReference {
  kind: 'document' | 'user'
  /** Ordinal among all inline references in the block, in document order. */
  index: number
  docId?: DocumentId
  section?: string
  property?: string
  userId?: UserId
}

/**
 * One block's slice of a continuous selection. `block` is a stable block key
 * (section id, `checklist:<item>`, table cell key), never a page-wide offset.
 */
export interface AwarenessTextSelectionPart {
  block: string
  kind: 'text'
  /** Block-relative start and end, in document order. */
  anchor: number
  head: number
  /** Selected text, truncated for the awareness payload. Empty when private. */
  text: string
  /** Text immediately before the range, used to relocate it after edits. */
  prefix: string
  /** Text immediately after the range, used to relocate it after edits. */
  suffix: string
  /**
   * A block-owned payload. Collaborative editors publish Yjs relative
   * positions scoped to their fragment here; other blocks rely on offsets.
   */
  payload?: Record<string, unknown>
}

/** A binary opaque part: the reference is either absent or fully selected. */
export interface AwarenessOpaqueSelectionPart {
  block: string
  kind: 'opaque'
  reference: AwarenessOpaqueReference
  /** Editor-owned position payload, used to draw the atom without its label. */
  payload?: Record<string, unknown>
}

export type AwarenessSelectionPart =
  | AwarenessTextSelectionPart
  | AwarenessOpaqueSelectionPart

export interface AwarenessSelectionReport {
  parts: AwarenessSelectionPart[]
  /** True when the native selection anchor sits after its focus. */
  backward?: boolean
}

/** A remote report grouped under one stable block key. */
export interface AwarenessBlockSelection extends AwarenessPresence {
  ranges: AwarenessTextSelectionPart[]
  references: AwarenessOpaqueReference[]
  /** True when a live collaborative editor draws this block's parts itself. */
  editorOwned?: boolean
  /** True for the first block of the report; only it shows the name label. */
  topmost?: boolean
}

/** A pointer inside a canvas block, in that canvas's own coordinates. */
export interface AwarenessPointer extends AwarenessPresence {
  x: number
  y: number
}

/** The objects another person has selected inside a canvas block. */
export interface AwarenessCanvasSelection extends AwarenessPresence {
  ids: CanvasObjectId[]
}

/**
 * Where another person is looking inside a canvas block: the canvas point at
 * the centre of their view, and their zoom.
 */
export interface AwarenessCanvasView extends AwarenessPresence {
  x: number
  y: number
  zoom: number
}

/** FR-AUTO-235, FR-AUTO-265: a pointer inside an automation flow canvas, in flow coordinates. */
export interface AwarenessFlowPointer extends AwarenessPresence {
  x: number
  y: number
  /** Active `map_list` scope ID (`undefined` = root canvas). */
  scope?: string
}

/** FR-AUTO-235: the nodes another person has selected inside an automation flow canvas. */
export interface AwarenessFlowSelection extends AwarenessPresence {
  nodeIds: string[]
}

/**
 * FR-AUTO-235, FR-AUTO-265: where another person is looking inside an automation flow canvas:
 * the flow point at the centre of their view, their zoom, and optional active map scope.
 */
export interface AwarenessFlowView extends AwarenessPresence {
  x: number
  y: number
  zoom: number
  /** Active `map_list` scope ID (`undefined` = root canvas). */
  scope?: string
}

function safeFlowKey(value: unknown): string | null {
  if (typeof value !== 'string') return null
  if (value.length === 0 || value.length > MAX_FLOW_ID_LENGTH) return null
  if (FLOW_CONTROL_CHARS.test(value)) return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function normalizeFlowPointer(
  value: unknown,
): { automation: string; x: number; y: number; scope?: string } | null {
  if (!value || typeof value !== 'object') return null
  const { automation, x, y, scope } = value as Record<string, unknown>
  const key = safeFlowKey(automation)
  if (!key) return null
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    x < MIN_FLOW_COORD ||
    x > MAX_FLOW_COORD
  ) {
    return null
  }
  if (
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    y < MIN_FLOW_COORD ||
    y > MAX_FLOW_COORD
  ) {
    return null
  }
  const cleanScope = scope === undefined || scope === null ? null : safeFlowKey(scope)
  return {
    automation: key,
    x,
    y,
    ...(cleanScope ? { scope: cleanScope } : {}),
  }
}

function normalizeFlowSelection(
  value: unknown,
): { automation: string; nodeIds: string[] } | null {
  if (!value || typeof value !== 'object') return null
  const { automation, nodeIds } = value as Record<string, unknown>
  const key = safeFlowKey(automation)
  if (!key || !Array.isArray(nodeIds)) return null
  const valid = nodeIds
    .slice(0, MAX_FLOW_SELECTION)
    .map((id) => safeFlowKey(id))
    .filter((id): id is string => id !== null)
  return valid.length > 0 ? { automation: key, nodeIds: [...new Set(valid)] } : null
}

function normalizeFlowView(
  value: unknown,
): { automation: string; x: number; y: number; zoom: number; scope?: string } | null {
  const point = normalizeFlowPointer(value)
  if (!point) return null
  const { zoom } = value as Record<string, unknown>
  if (
    typeof zoom !== 'number' ||
    !Number.isFinite(zoom) ||
    zoom < MIN_FLOW_ZOOM ||
    zoom > MAX_FLOW_ZOOM
  ) {
    return null
  }
  return { ...point, zoom }
}

function normalizeCanvasView(
  value: unknown,
): { block: string; x: number; y: number; zoom: number } | null {
  const point = normalizePointer(value)
  if (!point) return null
  const { zoom } = value as Record<string, unknown>
  if (typeof zoom !== 'number' || !Number.isFinite(zoom) || zoom <= 0) {
    return null
  }
  return { ...point, zoom }
}

function normalizeCanvasSelection(
  value: unknown,
): { block: string; ids: CanvasObjectId[] } | null {
  if (!value || typeof value !== 'object') return null
  const { block, ids } = value as Record<string, unknown>
  if (typeof block !== 'string' || block === '' || !Array.isArray(ids)) {
    return null
  }
  const valid = ids
    .slice(0, MAX_CANVAS_SELECTION)
    .map((id) => tryCanvasObjectId(id))
    .filter((id): id is CanvasObjectId => id !== null)
  return valid.length > 0 ? { block, ids: [...new Set(valid)] } : null
}

function normalizePointer(
  value: unknown,
): { block: string; x: number; y: number } | null {
  if (!value || typeof value !== 'object') return null
  const { block, x, y } = value as Record<string, unknown>
  if (typeof block !== 'string' || block === '') return null
  if (typeof x !== 'number' || !Number.isFinite(x)) return null
  if (typeof y !== 'number' || !Number.isFinite(y)) return null
  return { block, x, y }
}

export interface AwarenessPresenceResult {
  users: AwarenessPresence[]
  focused: Record<string, AwarenessPresence[]>
  selections: Record<string, AwarenessBlockSelection[]>
  cells: Record<string, AwarenessPresence[]>
  /** Pointers inside canvas blocks, by block; one per person. */
  pointers: Record<string, AwarenessPointer[]>
  /** FR-CANVAS-063: selections inside canvas blocks, by block; one per person. */
  canvasSelections: Record<string, AwarenessCanvasSelection[]>
  /** FR-CANVAS-064: views of canvas blocks, by block; one per person. */
  canvasViews: Record<string, AwarenessCanvasView[]>
  /** FR-AUTO-235: pointers inside automation flow canvases, by automation id; one per person. */
  flowPointers: Record<string, AwarenessFlowPointer[]>
  /** FR-AUTO-235: selections inside automation flow canvases, by automation id; one per person. */
  flowSelections: Record<string, AwarenessFlowSelection[]>
  /** FR-AUTO-235: views of automation flow canvases, by automation id; one per person. */
  flowViews: Record<string, AwarenessFlowView[]>
}

/**
 * FR-PRESENCE-017: what one awareness change means for this client: whether
 * the page's view of the others is rebuilt, and whose states are sent on. A
 * remote update, or another client's state timing out here, changes what the
 * page shows; a change made here is sent.
 */
export function awarenessChangePlan(
  changes: { added: number[]; updated: number[]; removed: number[] },
  origin: unknown,
  selfClientId: number,
): { refresh: boolean; send: number[] } {
  if (origin === 'remote') return { refresh: true, send: [] }
  const send = [...changes.added, ...changes.updated, ...changes.removed]
  return { refresh: send.some((id) => id !== selfClientId), send }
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

function plainPayload(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined
  }
  return value as Record<string, unknown>
}

function normalizeOpaqueReference(
  value: unknown,
): AwarenessOpaqueReference | null {
  if (!value || typeof value !== 'object') return null
  const record = value as {
    kind?: unknown
    index?: unknown
    docId?: unknown
    section?: unknown
    property?: unknown
    userId?: unknown
  }
  const kind =
    record.kind === 'document'
      ? 'document'
      : record.kind === 'user'
        ? 'user'
        : null
  const index = integerOrNull(record.index)
  if (!kind || index === null || index < 0) return null
  const section =
    typeof record.section === 'string' && record.section.trim() !== ''
      ? record.section.trim()
      : undefined
  const property =
    typeof record.property === 'string' && record.property.trim() !== ''
      ? record.property.trim()
      : undefined
  if (kind === 'document') {
    const docId = tryDocumentId(record.docId)
    if (!docId) return null
    return {
      kind,
      index,
      docId,
      ...(section ? { section } : {}),
      ...(property ? { property } : {}),
    }
  }
  const userId = tryUserId(record.userId)
  if (!userId) return null
  return { kind, index, userId }
}

/** Validate and normalize one block part of a selection report. */
export function normalizeSelectionPart(
  value: unknown,
): AwarenessSelectionPart | null {
  if (!value || typeof value !== 'object') return null
  const record = value as {
    block?: unknown
    kind?: unknown
    anchor?: unknown
    head?: unknown
    text?: unknown
    prefix?: unknown
    suffix?: unknown
    payload?: unknown
    reference?: unknown
  }
  const block =
    typeof record.block === 'string' ? record.block.trim().slice(0, 200) : ''
  if (block === '') return null
  if (record.kind === 'opaque') {
    const reference = normalizeOpaqueReference(record.reference)
    if (!reference) return null
    const payload = plainPayload(record.payload)
    return {
      block,
      kind: 'opaque',
      reference,
      ...(payload ? { payload } : {}),
    }
  }
  if (record.kind !== 'text') return null
  const anchor = integerOrNull(record.anchor)
  const head = integerOrNull(record.head)
  if (anchor === null || head === null) return null
  const payload = plainPayload(record.payload)
  return {
    block,
    kind: 'text',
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
    ...(payload ? { payload } : {}),
  }
}

/** Validate and normalize an awareness selection report. */
export function normalizeSelectionReport(
  value: unknown,
): AwarenessSelectionReport | null {
  if (!value || typeof value !== 'object') return null
  const record = value as { parts?: unknown; backward?: unknown }
  if (!Array.isArray(record.parts)) return null
  const parts: AwarenessSelectionPart[] = []
  for (const valuePart of record.parts.slice(0, MAX_SELECTION_PARTS)) {
    const part = normalizeSelectionPart(valuePart)
    if (part) parts.push(part)
  }
  if (parts.length === 0) return null
  return record.backward === true ? { parts, backward: true } : { parts }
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
 * section-level focus map, the table-cell focus map, and the per-block
 * selection map. The single ordered selection report is grouped by stable block
 * key; a focused cell supersedes its section marker, and an active selection
 * suppresses both coarse outlines.
 */
export function collectAwarenessPresence(
  states: Iterable<readonly [number, Record<string, unknown>]>,
  selfClientId: number,
  updatedAt?: (clientId: number) => number,
  pictureOf?: PictureOf,
): AwarenessPresenceResult {
  const seen = new Set<string>()
  const users: AwarenessPresence[] = []
  const focused: Record<string, AwarenessPresence[]> = {}
  const selections: Record<string, AwarenessBlockSelection[]> = {}
  const cells: Record<string, AwarenessPresence[]> = {}
  // One person with several tabs shows one pointer: the latest to move.
  const pointerOf = new Map<
    string,
    { block: string; pointer: AwarenessPointer; updatedAt: number }
  >()
  // One person with several tabs shows one selection: the latest to change.
  const canvasSelectionOf = new Map<
    string,
    { block: string; selection: AwarenessCanvasSelection; updatedAt: number }
  >()
  // One person with several tabs is followed in the tab that moved last.
  const canvasViewOf = new Map<
    string,
    { block: string; view: AwarenessCanvasView; updatedAt: number }
  >()
  // FR-AUTO-235: one flow pointer, selection, and view per person across tabs.
  const flowPointerOf = new Map<
    string,
    { automation: string; pointer: AwarenessFlowPointer; updatedAt: number }
  >()
  const flowSelectionOf = new Map<
    string,
    { automation: string; selection: AwarenessFlowSelection; updatedAt: number }
  >()
  const flowViewOf = new Map<
    string,
    { automation: string; view: AwarenessFlowView; updatedAt: number }
  >()
  const entries = [...states]
  // One user can have several connected clients (tabs). Render the newest
  // selection report only, so the name tag appears once per person.
  const reportOwner = new Map<string, { clientId: number; updatedAt: number }>()
  for (const [clientId, state] of entries) {
    if (clientId === selfClientId) continue
    const user = state.user as { name?: unknown } | undefined
    const name = typeof user?.name === 'string' ? user.name.trim() : ''
    if (name === '') continue
    if (!normalizeSelectionReport(state[SELECTION_FIELD])) continue
    const key = awarenessMemberKey(user)
    const updated = updatedAt?.(clientId) ?? 0
    const current = reportOwner.get(key)
    if (!current || updated > current.updatedAt) {
      reportOwner.set(key, { clientId, updatedAt: updated })
    }
  }
  for (const [clientId, state] of entries) {
    if (clientId === selfClientId) continue
    const user = state.user as
      | { id?: unknown; name?: unknown; color?: unknown }
      | undefined
    const name = typeof user?.name === 'string' ? user.name.trim() : ''
    if (name === '') continue
    const dedupeKey = awarenessMemberKey(user)
    const id = tryUserId(user?.id)
    // FR-PRESENCE-018: the directory's picture for the member, never an
    // address the peer published.
    const avatar = id && pictureOf ? safeAvatarUrl(pictureOf(id)) : null
    const presence: AwarenessPresence = {
      clientId,
      ...(id ? { id } : {}),
      name,
      color:
        typeof user?.color === 'string'
          ? user.color
          : (COLLAB_COLORS[0] ?? 'var(--accent)'),
      ...(avatar ? { avatar } : {}),
    }
    const report = normalizeSelectionReport(state[SELECTION_FIELD])
    const showReport =
      report !== null && reportOwner.get(dedupeKey)?.clientId === clientId
    if (report && showReport) {
      // One client can touch several blocks in one gesture. Group the ordered
      // parts by stable block key so each block resolves only its own slice.
      const topBlock = report.parts[0]?.block ?? ''
      const grouped = new Map<string, AwarenessBlockSelection>()
      for (const part of report.parts) {
        let entry = grouped.get(part.block)
        if (!entry) {
          entry = {
            ...presence,
            ranges: [],
            references: [],
            topmost: part.block === topBlock,
          }
          grouped.set(part.block, entry)
        }
        if (part.payload) entry.editorOwned = true
        if (part.kind === 'text') {
          entry.ranges.push(part)
          continue
        }
        if (entry.references.length >= MAX_SELECTION_REFERENCES) continue
        entry.references.push(part.reference)
      }
      for (const [block, entry] of grouped) {
        selections[block] = [...(selections[block] ?? []), entry]
      }
    }
    const pointer = normalizePointer(state[POINTER_FIELD])
    if (pointer) {
      const moved = updatedAt?.(clientId) ?? 0
      const current = pointerOf.get(dedupeKey)
      if (!current || moved > current.updatedAt) {
        pointerOf.set(dedupeKey, {
          block: pointer.block,
          pointer: { ...presence, x: pointer.x, y: pointer.y },
          updatedAt: moved,
        })
      }
    }
    const canvasSelection = normalizeCanvasSelection(
      state[CANVAS_SELECTION_FIELD],
    )
    if (canvasSelection) {
      const changed = updatedAt?.(clientId) ?? 0
      const current = canvasSelectionOf.get(dedupeKey)
      if (!current || changed > current.updatedAt) {
        canvasSelectionOf.set(dedupeKey, {
          block: canvasSelection.block,
          selection: { ...presence, ids: canvasSelection.ids },
          updatedAt: changed,
        })
      }
    }
    const canvasView = normalizeCanvasView(state[CANVAS_VIEW_FIELD])
    if (canvasView) {
      const changed = updatedAt?.(clientId) ?? 0
      const current = canvasViewOf.get(dedupeKey)
      if (!current || changed > current.updatedAt) {
        const { block, ...view } = canvasView
        canvasViewOf.set(dedupeKey, {
          block,
          view: { ...presence, ...view },
          updatedAt: changed,
        })
      }
    }
    const flowPointer = normalizeFlowPointer(state[FLOW_POINTER_FIELD])
    if (flowPointer) {
      const moved = updatedAt?.(clientId) ?? 0
      const current = flowPointerOf.get(dedupeKey)
      if (!current || moved > current.updatedAt) {
        flowPointerOf.set(dedupeKey, {
          automation: flowPointer.automation,
          pointer: {
            ...presence,
            x: flowPointer.x,
            y: flowPointer.y,
            ...(flowPointer.scope ? { scope: flowPointer.scope } : {}),
          },
          updatedAt: moved,
        })
      }
    }
    const flowSelection = normalizeFlowSelection(state[FLOW_SELECTION_FIELD])
    if (flowSelection) {
      const changed = updatedAt?.(clientId) ?? 0
      const current = flowSelectionOf.get(dedupeKey)
      if (!current || changed > current.updatedAt) {
        flowSelectionOf.set(dedupeKey, {
          automation: flowSelection.automation,
          selection: { ...presence, nodeIds: flowSelection.nodeIds },
          updatedAt: changed,
        })
      }
    }
    const flowView = normalizeFlowView(state[FLOW_VIEW_FIELD])
    if (flowView) {
      const changed = updatedAt?.(clientId) ?? 0
      const current = flowViewOf.get(dedupeKey)
      if (!current || changed > current.updatedAt) {
        const { automation, ...view } = flowView
        flowViewOf.set(dedupeKey, {
          automation,
          view: { ...presence, ...view },
          updatedAt: changed,
        })
      }
    }
    const focusKey = awarenessFocusKey(state.focus)
    const cellFocusKey = awarenessFocusKey(state[CELL_FOCUS_FIELD])
    const hasTextSelection = report !== null
    if (cellFocusKey !== '' && !hasTextSelection) {
      cells[cellFocusKey] = [...(cells[cellFocusKey] ?? []), presence]
    }
    // A focused cell says more than the section-level marker, and an editing
    // caret/selection already marks the cell, so the coarse outline stays off.
    if (focusKey !== '' && !hasTextSelection && cellFocusKey === '') {
      focused[focusKey] = [...(focused[focusKey] ?? []), presence]
    }
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    users.push(presence)
  }
  users.sort((left, right) => left.name.localeCompare(right.name))
  const pointers: Record<string, AwarenessPointer[]> = {}
  for (const { block, pointer } of pointerOf.values()) {
    pointers[block] = [...(pointers[block] ?? []), pointer]
  }
  const canvasSelections: Record<string, AwarenessCanvasSelection[]> = {}
  for (const { block, selection } of canvasSelectionOf.values()) {
    canvasSelections[block] = [...(canvasSelections[block] ?? []), selection]
  }
  const canvasViews: Record<string, AwarenessCanvasView[]> = {}
  for (const { block, view } of canvasViewOf.values()) {
    canvasViews[block] = [...(canvasViews[block] ?? []), view]
  }
  const flowPointers: Record<string, AwarenessFlowPointer[]> = {}
  for (const { automation, pointer } of flowPointerOf.values()) {
    flowPointers[automation] = [...(flowPointers[automation] ?? []), pointer]
  }
  const flowSelections: Record<string, AwarenessFlowSelection[]> = {}
  for (const { automation, selection } of flowSelectionOf.values()) {
    flowSelections[automation] = [
      ...(flowSelections[automation] ?? []),
      selection,
    ]
  }
  const flowViews: Record<string, AwarenessFlowView[]> = {}
  for (const { automation, view } of flowViewOf.values()) {
    flowViews[automation] = [...(flowViews[automation] ?? []), view]
  }
  return {
    users: users.slice(0, 8),
    focused,
    selections,
    cells,
    pointers,
    canvasSelections,
    canvasViews,
    flowPointers,
    flowSelections,
    flowViews,
  }
}
