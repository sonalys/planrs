import { normalizeChecklistIndents } from '@/lib/models/checklistIndent'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import type { CoreBlock } from '@/lib/models/types'
import { richTextToPlainText } from './richText'

/**
 * Clipboard flavour for copied checklist labels. It keeps the entry boundary
 * of a selection so a paste can recreate one checklist item per copied entry,
 * while each label stays a rich-text value (its inner references are kept).
 */
export const CHECKLIST_CLIPBOARD_MIME = 'application/x-planrs-checklist+json'

/**
 * Dispatched on a checklist with `detail.range` when the page cuts a selection
 * that reaches beyond that checklist; the checklist removes its own part.
 */
export const PAGE_CUT_EVENT = 'planrs-cut-range'

/**
 * Dispatched on a checklist with `detail.range` before the page cuts a
 * selection that reaches beyond that checklist; the checklist answers in
 * `detail.covered` whether the cut would take every entry it has.
 */
export const PAGE_COVERS_EVENT = 'planrs-covers-range'

export interface PageCoversDetail {
  range: Range
  covered: boolean
}

const CHECKLIST_CLIPBOARD_VERSION = 1

export interface ChecklistClipboardEntry {
  html: string
  text: string
  /** Nesting depth of the copied row in its checklist. */
  indent?: number
  /** Whether the copied row was checked. */
  done?: boolean
  /** Existing item document copied or cut from a checklist block. */
  reference?: {
    $ref: string
    label: string
    done: string
  }
  /**
   * DR-0060, FR-CHECK-050: the copied entry, taken whole, pointed at this
   * page, whose properties `label` and `done` gave its label and checked
   * state. A paste points at the same page; the page is not copied.
   */
  page?: {
    $ref: string
    label: string
    done: string
  }
}

/** A `reference` or `page` of an untrusted entry, or undefined. */
function parseEntryTarget(
  value: unknown,
): { $ref: string; label: string; done: string } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const target = value as Record<string, unknown>
  return typeof target.$ref === 'string' &&
    target.$ref !== '' &&
    typeof target.label === 'string' &&
    typeof target.done === 'string'
    ? { $ref: target.$ref, label: target.label, done: target.done }
    : undefined
}

/**
 * Insert copied entries after the entry that received the paste and after its
 * indented descendants. The anchor is matched by target so a reordered list
 * cannot splice at a stale index, and a child of the anchor cannot be
 * re-parented under the pasted rows.
 */
export function insertChecklistEntriesAfter<
  T extends { $ref: string; indent?: number },
>(
  current: readonly T[],
  afterTarget: string | null,
  entries: readonly T[],
): T[] {
  const index =
    afterTarget === null
      ? -1
      : current.findIndex((entry) => entry.$ref === afterTarget)
  let at = index < 0 ? current.length : index + 1
  if (index >= 0) {
    const base = current[index]?.indent ?? 0
    while (at < current.length && (current[at]?.indent ?? 0) > base) at += 1
  }
  return [...current.slice(0, at), ...entries, ...current.slice(at)]
}

/**
 * DR-0060, FR-CHECK-043: the entry blocks copied entries become in a
 * checklist whose entries are blocks of the page, in their order, each with
 * an id of `newId`: the copied label (rich text, or the plain text when the
 * copy has no markup) and checked state, and the copied indent as it was.
 * An entry with no text is left out. Nothing of the entry it came from is
 * named, so the pasted entry is independent of it (FR-CHECK-040), except
 * that an entry copied whole while it pointed at a page points at the same
 * page (FR-CHECK-050).
 */
export function clipboardEntryBlocks(
  entries: readonly ChecklistClipboardEntry[],
  newId: () => string,
): CoreBlock[] {
  const blocks: CoreBlock[] = []
  for (const entry of entries) {
    const label = entry.html.trim() !== '' ? entry.html : entry.text
    // The clipboard is not trusted: only a document id names a page.
    const page = entry.page && tryDocumentId(entry.page.$ref)
    if (richTextToPlainText(label).trim() === '' && !page) continue
    const indent = entry.indent ?? 0
    const indented = indent > 0 ? { indent } : {}
    if (entry.page && page) {
      blocks.push({
        id: newId(),
        type: 'entry',
        page: { ...entry.page, $ref: page },
        ...indented,
      })
      continue
    }
    blocks.push({
      id: newId(),
      type: 'entry',
      checked: entry.done === true,
      label,
      ...indented,
    })
  }
  return blocks
}

/**
 * DR-0060, FR-CHECK-041: the entry blocks of a new checklist made from
 * copied entries (`clipboardEntryBlocks`), indented as a checklist of their
 * own: the first at the top, and each at most one deeper than the one
 * before it.
 */
export function newChecklistEntryBlocks(
  entries: readonly ChecklistClipboardEntry[],
  newId: () => string,
): CoreBlock[] {
  const blocks = clipboardEntryBlocks(entries, newId)
  const indents = normalizeChecklistIndents(
    blocks.map((block) => ({
      $ref: block.id as DocumentId,
      ...(typeof block.indent === 'number' ? { indent: block.indent } : {}),
    })),
  )
  return blocks.map((block, at) => {
    const { indent: _indent, ...rest } = block
    const indent = indents[at]?.indent ?? 0
    return indent > 0 ? { ...rest, indent } : rest
  })
}

/** Remove the entries a paste created, leaving every other entry untouched. */
export function removeChecklistEntries<T extends { $ref: string }>(
  current: readonly T[],
  removed: ReadonlySet<string>,
): T[] {
  return current.filter((entry) => !removed.has(entry.$ref))
}

interface ChecklistClipboardPayload {
  version: typeof CHECKLIST_CLIPBOARD_VERSION
  entries: ChecklistClipboardEntry[]
}

export function serializeChecklistClipboard(
  entries: readonly ChecklistClipboardEntry[],
): string {
  const payload: ChecklistClipboardPayload = {
    version: CHECKLIST_CLIPBOARD_VERSION,
    entries: [...entries],
  }
  return JSON.stringify(payload)
}

export function parseChecklistClipboard(
  raw: string,
): ChecklistClipboardEntry[] | null {
  if (raw === '') return null
  try {
    const payload = JSON.parse(raw) as Partial<ChecklistClipboardPayload> | null
    if (!payload || payload.version !== CHECKLIST_CLIPBOARD_VERSION) return null
    if (!Array.isArray(payload.entries) || payload.entries.length === 0) {
      return null
    }
    const entries: ChecklistClipboardEntry[] = []
    for (const entry of payload.entries) {
      if (!entry || typeof entry !== 'object') return null
      const html = typeof entry.html === 'string' ? entry.html : ''
      const text = typeof entry.text === 'string' ? entry.text : ''
      if (html === '' && text === '') continue
      const indent =
        typeof entry.indent === 'number' &&
        Number.isInteger(entry.indent) &&
        entry.indent >= 0
          ? entry.indent
          : undefined
      const parsedReference = parseEntryTarget(entry.reference)
      const parsedPage = parseEntryTarget(entry.page)
      entries.push({
        html,
        text,
        ...(indent !== undefined ? { indent } : {}),
        ...(typeof entry.done === 'boolean' ? { done: entry.done } : {}),
        ...(parsedReference ? { reference: parsedReference } : {}),
        ...(parsedPage ? { page: parsedPage } : {}),
      })
    }
    return entries.length > 0 ? entries : null
  } catch {
    return null
  }
}

/**
 * Put the entries in `moved` where `order` has them, inside `current`.
 *
 * Undo and redo of a reorder replay only that move. Entries someone else
 * added, removed, or moved in the meantime keep their place, which restoring
 * the whole earlier list would not do.
 */
export function replayChecklistMove<
  T extends { $ref: string; indent?: number },
>(
  current: readonly T[],
  order: readonly T[],
  moved: ReadonlySet<string>,
): T[] {
  const block = order.filter((entry) => moved.has(entry.$ref))
  const present = new Set(current.map((entry) => entry.$ref))
  const kept = block.filter((entry) => present.has(entry.$ref))
  if (kept.length === 0) return [...current]
  const rest = current.filter((entry) => !moved.has(entry.$ref))
  const first = order.findIndex((entry) => moved.has(entry.$ref))
  // The nearest entry before the block that is still in the list anchors it.
  let at = 0
  for (let index = first - 1; index >= 0; index -= 1) {
    const anchor = rest.findIndex((entry) => entry.$ref === order[index]?.$ref)
    if (anchor >= 0) {
      at = anchor + 1
      break
    }
  }
  return [...rest.slice(0, at), ...kept, ...rest.slice(at)]
}
