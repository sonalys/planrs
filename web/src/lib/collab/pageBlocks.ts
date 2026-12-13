import * as Y from 'yjs'
import {
  APP_BLOCK_KEYS,
  CANVAS_HEIGHT_FIELD,
  CANVAS_OBJECT_FIELDS,
  MAP_DISPLAY_FIELD_NAMES,
  normalizePageBlock,
} from '@/lib/models/page/blockFields'
import { sameValue } from '@/lib/utils/equality'
import {
  addEntryLabel,
  removeEntryLabels,
  writeEntryLabelContent,
} from './entryLabels.svelte'
import { listRoot, mapRoot } from './pageBody'

/**
 * The page's blocks in the page document (DR-0014, DR-0026).
 *
 * `map:blocks` maps each block's id to the block, a plain object whose
 * `id` is its key; `list:display-order` lists the ids in page order.
 * Changing a block sets its entry and never touches the order, so two people
 * who change one block at once leave one value. Inserting, removing, and moving
 * change the order list. Both live in the same CRDT document as the page
 * text, so one transaction changes the text and the blocks together.
 *
 * FR-SECTION-112: a block is shown when its id is in the order list and the
 * map holds it; the first occurrence of an id counts and later ones (two
 * people moved the block at once) are ignored. A structural write removes
 * what readers ignore (`repairPageBlocks`); nothing repairs on read.
 * FR-SECTION-113: writers name a block by its id, found when the write is
 * made. FR-SECTION-114: a move changes only the order list.
 *
 * DR-0060: a block may lie inside another (`map:parents`), and a block's
 * fields are entries of `map:fields` keyed `<block>|<name>`. The page's
 * blocks are the shown blocks at the top (FR-COLLAB-036): a block whose
 * parent is shown lies inside it, and is not one of them; one whose parent is
 * not shown, or whose parents close a loop, is at the top, as the core reads
 * it (FR-COLLAB-026). Removing a block removes what lies inside it, where
 * each lay, and their fields (FR-COLLAB-037).
 *
 * These helpers mirror the Rust document API (`insert_page_block`,
 * `remove_page_block`, `set_page_block`, `set_page_blocks`,
 * `remove_block_trees`, `add_blocks` in `src/crdt.rs`).
 */
const PAGE_BLOCKS_ROOT = mapRoot('blocks')
const PAGE_BLOCK_ORDER_ROOT = listRoot('display-order')
const BLOCK_PARENTS_ROOT = mapRoot('parents')
const FIELDS_ROOT = mapRoot('fields')

/** What separates a block's id from a field's name in a key of `map:fields`. */
const FIELD_KEY_SEPARATOR = '|'

/**
 * DR-0060: the values a block of each type keeps as fields, one entry of
 * `map:fields` each, as `block_fields` in `src/crdt.rs` names them.
 */
const BLOCK_FIELDS: Readonly<Record<string, readonly string[]>> = {
  entry: ['checked', 'label', 'indent'],
  column: ['name', 'columnType'],
}

function allFieldsInMap(type: string): boolean {
  return (
    type === 'row' ||
    type === 'canvas_object' ||
    type === 'map_object' ||
    type === 'poll_option' ||
    type === 'comment'
  )
}

/**
 * Strips `parent` and any fields routed to `map:fields` out of `record` (in
 * place) and returns `[name, value]` entries to store in `map:fields`
 * (FR-COLLAB-080–087).
 */
function extractRoutedFields(
  record: PageBlock,
  type: string,
): Array<[string, unknown]> {
  delete record.parent
  const fields: Array<[string, unknown]> = []
  if (allFieldsInMap(type)) {
    for (const name of Object.keys(record)) {
      if (name === 'id' || name === 'type') continue
      fields.push([name, record[name]])
      delete record[name]
    }
    return fields
  }
  for (const name of BLOCK_FIELDS[type] ?? []) {
    if (!(name in record)) continue
    fields.push([name, record[name]])
    delete record[name]
  }
  if (type === 'canvas') {
    if (CANVAS_HEIGHT_FIELD in record) {
      fields.push([CANVAS_HEIGHT_FIELD, record[CANVAS_HEIGHT_FIELD]])
      delete record[CANVAS_HEIGHT_FIELD]
    }
  } else if (type === 'map') {
    if (CANVAS_HEIGHT_FIELD in record) {
      fields.push([CANVAS_HEIGHT_FIELD, record[CANVAS_HEIGHT_FIELD]])
      delete record[CANVAS_HEIGHT_FIELD]
    }
    for (const name of MAP_DISPLAY_FIELD_NAMES) {
      if (!(name in record)) continue
      fields.push([name, record[name]])
      delete record[name]
    }
  } else if (type === 'checklist' || type === 'table') {
    for (const name of CANVAS_OBJECT_FIELDS) {
      if (!(name in record)) continue
      fields.push([name, record[name]])
      delete record[name]
    }
  }
  return fields
}

/**
 * DR-0068 (d): an entry's label lives in `text:labels`, never in `map:fields`.
 * Removes `label` from `fields` when `type === 'entry'` and returns its plain
 * string value if present.
 */
function extractEntryLabel(
  type: string,
  fields: Array<[string, unknown]>,
): string | undefined {
  if (type !== 'entry') return undefined
  const at = fields.findIndex(([name]) => name === 'label')
  if (at < 0) return undefined
  const [, value] = fields.splice(at, 1)[0] ?? []
  return typeof value === 'string' ? value : undefined
}

function writeFieldsMap(
  fieldsRoot: Y.Map<unknown>,
  id: string,
  fields: ReadonlyArray<[string, unknown]>,
): void {
  for (const [name, value] of fields) {
    const key = `${id}${FIELD_KEY_SEPARATOR}${name}`
    if (value === null) {
      if (fieldsRoot.has(key)) fieldsRoot.delete(key)
    } else if (!fieldsRoot.has(key) || !sameValue(fieldsRoot.get(key), value)) {
      fieldsRoot.set(key, value)
    }
  }
}

/** Origin of a structural write the app makes to the page document. */
export const PAGE_STRUCTURE_ORIGIN = 'planrs-page-structure'

/** Origin under which an update made by another replica is applied. */
export const REMOTE_ORIGIN = 'remote'

/** A block as stored: a plain object whose `id` is its key in the map. */
export interface PageBlock {
  id: string
  [field: string]: unknown
}

export interface PageBlockRoots {
  blocks: Y.Map<PageBlock>
  order: Y.Array<string>
  /** The block each block lies inside, by id; none for one at the top. */
  parents: Y.Map<string>
  /** Blocks' fields, keyed `<block>|<name>`. */
  fields: Y.Map<unknown>
}

export function pageBlockRoots(doc: Y.Doc): PageBlockRoots {
  return {
    blocks: doc.getMap<PageBlock>(PAGE_BLOCKS_ROOT),
    order: doc.getArray<string>(PAGE_BLOCK_ORDER_ROOT),
    parents: doc.getMap<string>(BLOCK_PARENTS_ROOT),
    fields: doc.getMap<unknown>(FIELDS_ROOT),
  }
}

function rootsOf(source: Y.Doc | PageBlockRoots): PageBlockRoots {
  return 'order' in source && 'blocks' in source
    ? source
    : pageBlockRoots(source)
}

/**
 * The shared types a change of the page's blocks touches: the blocks, their
 * order, where each lies, and their fields.
 */
export function pageBlockTypes(
  doc: Y.Doc,
): [Y.Map<PageBlock>, Y.Array<string>, Y.Map<string>, Y.Map<unknown>] {
  const { blocks, order, parents, fields } = pageBlockRoots(doc)
  return [blocks, order, parents, fields]
}

/** Call `listener` after each transaction that changes the page's blocks. */
export function observePageBlocks(
  source: Y.Doc | PageBlockRoots,
  listener: () => void,
): () => void {
  // Where a block lies decides whether it is one of the page's blocks;
  // a top-level canvas block's `height` field also lives in `map:fields`.
  const { blocks, order, parents, fields } = rootsOf(source)
  let pending: Y.Transaction | null = null
  // A change of several roots in one transaction calls the listener once.
  const observer = (_event: unknown, transaction: Y.Transaction): void => {
    if (pending === transaction) return
    pending = transaction
    listener()
  }
  const mapRoutedFieldNames = new Set<string>([
    CANVAS_HEIGHT_FIELD,
    ...MAP_DISPLAY_FIELD_NAMES,
  ])
  const fieldObserver = (
    event: Y.YMapEvent<unknown>,
    transaction: Y.Transaction,
  ): void => {
    if (pending === transaction) return
    for (const key of event.keysChanged) {
      const sep = key.indexOf(FIELD_KEY_SEPARATOR)
      if (sep <= 0) continue
      const id = key.slice(0, sep)
      const name = key.slice(sep + 1)
      const blockType = blocks.get(id)?.type
      if (parents.has(id)) continue
      if (
        (blockType === 'canvas' && name === CANVAS_HEIGHT_FIELD) ||
        (blockType === 'map' && mapRoutedFieldNames.has(name))
      ) {
        pending = transaction
        listener()
        return
      }
    }
  }
  blocks.observe(observer)
  order.observe(observer)
  parents.observe(observer)
  fields.observe(fieldObserver)
  return () => {
    blocks.unobserve(observer)
    order.unobserve(observer)
    parents.unobserve(observer)
    fields.unobserve(fieldObserver)
  }
}

/** A shown block: its position in the order list and the stored object. */
interface ShownEntry {
  /** Position of the id in the stored order list. */
  index: number
  block: PageBlock
}

/**
 * Whether `value`, the record the map holds for `id`, is a block a reader
 * takes: a plain object whose `id` is its key (DR-0067). A read skips any
 * other record, as the core's does.
 */
function isShownRecord(value: unknown, id: string): value is PageBlock {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Y.AbstractType) &&
    (value as { id?: unknown }).id === id
  )
}

/** Every shown block: the first occurrence of each id the map holds. */
function allShownEntries({ blocks, order }: PageBlockRoots): ShownEntry[] {
  const seen = new Set<string>()
  const entries: ShownEntry[] = []
  order.toArray().forEach((id, index) => {
    if (typeof id !== 'string' || seen.has(id)) return
    const block = blocks.get(id)
    if (!isShownRecord(block, id)) return
    seen.add(id)
    entries.push({ index, block })
  })
  return entries
}

/**
 * FR-COLLAB-026: the block each `shown` block lies inside, for one whose
 * parent is another shown block. Where parents close a loop, the block of
 * the loop with the smallest id is at the top, as the core reads it
 * (`shown_block_parents` in `src/crdt.rs`).
 */
export function shownBlockParents(
  parents: Y.Map<string>,
  shown: ReadonlySet<string>,
): Map<string, string> {
  const parentOf = new Map<string, string>()
  for (const [id, parent] of parents.entries()) {
    if (
      typeof parent === 'string' &&
      id !== parent &&
      shown.has(id) &&
      shown.has(parent)
    ) {
      parentOf.set(id, parent)
    }
  }
  const walked = new Set<string>()
  const opened: string[] = []
  for (const start of parentOf.keys()) {
    if (walked.has(start)) continue
    const path: string[] = []
    const onPath = new Set<string>()
    let at: string | undefined = start
    while (at !== undefined && !walked.has(at)) {
      if (onPath.has(at)) {
        // The loop is the path from `at` on; it opens at its smallest id.
        let smallest = at
        for (const id of path.slice(path.indexOf(at))) {
          if (id < smallest) smallest = id
        }
        opened.push(smallest)
        break
      }
      onPath.add(at)
      path.push(at)
      at = parentOf.get(at)
    }
    for (const id of path) walked.add(id)
  }
  for (const id of opened) parentOf.delete(id)
  return parentOf
}

/** The page's blocks: the shown blocks at the top (FR-COLLAB-036). */
function shownEntries(roots: PageBlockRoots): ShownEntry[] {
  const entries = allShownEntries(roots)
  const inside = shownBlockParents(
    roots.parents,
    new Set(entries.map(({ block }) => block.id)),
  )
  return entries.filter(({ block }) => !inside.has(block.id))
}

/**
 * The page's blocks in order: the first occurrence of each id the map
 * holds, of the blocks at the top (FR-COLLAB-036); what lies inside a block
 * is not one of them. Each is a copy; the stored object is never changed in
 * place.
 */
export function shownPageBlocks(source: Y.Doc | PageBlockRoots): PageBlock[] {
  const roots = rootsOf(source)
  return shownEntries(roots).map(({ block }) => {
    const copy = structuredClone(block)
    if (copy.type === 'canvas' || copy.type === 'map') {
      // FR-COLLAB-085, FR-COLLAB-091: read `height` (and map display fields)
      // only from `map:fields`, ignoring any copy in `map:blocks`.
      const fieldNames: readonly string[] =
        copy.type === 'map'
          ? [CANVAS_HEIGHT_FIELD, ...MAP_DISPLAY_FIELD_NAMES]
          : [CANVAS_HEIGHT_FIELD]
      for (const name of fieldNames) {
        delete copy[name]
        const key = `${copy.id}${FIELD_KEY_SEPARATOR}${name}`
        const value = roots.fields.get(key)
        if (value !== undefined && !(value instanceof Y.AbstractType)) {
          copy[name] = structuredClone(value)
        }
      }
    }
    return copy
  })
}

/** Position of block `id` among the page's blocks, or -1. */
export function pageBlockIndex(
  source: Y.Doc | PageBlockRoots,
  id: string,
): number {
  return shownEntries(rootsOf(source)).findIndex(({ block }) => block.id === id)
}

/**
 * DR-0067: a record as a map of the page document can hold it. Yjs stores a
 * plain value by what its `constructor` is, so a record whose own top-level
 * name is `constructor` (another writer may store any name) is refused
 * whole; that one name is left out of what the app writes, and every other
 * name is kept. Deeper in the value the name is stored as any other.
 */
function writableRecord<T extends Record<string, unknown>>(record: T): T {
  if (Object.hasOwn(record, 'constructor')) Reflect.deleteProperty(record, 'constructor')
  return record
}

/**
 * Whether writing `next` over the stored `record` would change it, past the
 * one name the app cannot write (`writableRecord`): a write that changes
 * nothing else leaves that name stored.
 */
function writesNothing(record: unknown, next: PageBlock): boolean {
  const comparable =
    typeof record === 'object' && record !== null && !Array.isArray(record)
      ? writableRecord({ ...(record as Record<string, unknown>) })
      : record
  return JSON.stringify(comparable) === JSON.stringify(next)
}

function stored(block: object): PageBlock {
  // No `undefined` field is stored.
  return writableRecord(JSON.parse(JSON.stringify(block)) as PageBlock)
}

function blockId(block: object): string {
  const id = (block as { id?: unknown }).id
  if (typeof id !== 'string' || id === '') {
    throw new Error('a page block needs an id')
  }
  return id
}

/**
 * DR-0067, FR-SECTION-120: the record block `wanted` makes of the stored
 * `record`: each name the app owns (`APP_BLOCK_KEYS`) that `wanted` gives
 * otherwise than `shown`, the block as the page showed it, is set (or
 * removed, when `wanted` leaves it out); every other name the record holds
 * is kept. So a value shown as its zero value and not edited stays as
 * stored, and a name the app does not know survives the write.
 */
function mergedRecord(
  record: unknown,
  wanted: PageBlock,
  shown: object,
): PageBlock {
  const next: Record<string, unknown> =
    typeof record === 'object' && record !== null && !Array.isArray(record)
      ? { ...(record as Record<string, unknown>) }
      : {}
  writableRecord(next)
  next.id = wanted.id
  const was = shown as Record<string, unknown>
  for (const key of APP_BLOCK_KEYS) {
    const value = wanted[key]
    if (sameValue(value, was[key])) continue
    if (value === undefined) delete next[key]
    else next[key] = value
  }
  return next as PageBlock
}

/**
 * FR-COLLAB-042, FR-COLLAB-082, FR-COLLAB-085, FR-COLLAB-086, FR-COLLAB-087,
 * DR-0099: a block whose type a write changes loses, in that write, the fields
 * its old type declared or routed — and for a `row`, `canvas_object`,
 * `poll_option`, or `comment` block, every existing field in `map:fields`
 * (except any incoming field names in `keep`).
 */
function dropRetypedFields(
  roots: PageBlockRoots,
  id: string,
  before: unknown,
  after: PageBlock,
  keep: ReadonlySet<string> = new Set(),
): void {
  const type = (value: unknown): string => {
    const named = (value as { type?: unknown } | null | undefined)?.type
    return typeof named === 'string' ? named : ''
  }
  const old = type(before)
  const nextType = type(after)
  if (old === nextType) return
  if (allFieldsInMap(old)) {
    const prefix = `${id}${FIELD_KEY_SEPARATOR}`
    for (const key of [...roots.fields.keys()]) {
      if (!key.startsWith(prefix)) continue
      const fieldName = key.slice(prefix.length)
      if (!keep.has(fieldName)) roots.fields.delete(key)
    }
    return
  }
  const nextDeclared = new Set(BLOCK_FIELDS[nextType] ?? [])
  for (const name of BLOCK_FIELDS[old] ?? []) {
    if (nextDeclared.has(name) || keep.has(name)) continue
    const key = `${id}${FIELD_KEY_SEPARATOR}${name}`
    if (roots.fields.has(key)) roots.fields.delete(key)
  }
  if (
    (old === 'canvas' || old === 'map') &&
    nextType !== 'canvas' &&
    nextType !== 'map' &&
    !keep.has(CANVAS_HEIGHT_FIELD)
  ) {
    const key = `${id}${FIELD_KEY_SEPARATOR}${CANVAS_HEIGHT_FIELD}`
    if (roots.fields.has(key)) roots.fields.delete(key)
  }
  if (old === 'map' && nextType !== 'map') {
    for (const name of MAP_DISPLAY_FIELD_NAMES) {
      if (keep.has(name)) continue
      const key = `${id}${FIELD_KEY_SEPARATOR}${name}`
      if (roots.fields.has(key)) roots.fields.delete(key)
    }
  } else if (
    (old === 'checklist' || old === 'table') &&
    nextType !== 'canvas_object' &&
    nextType !== 'checklist' &&
    nextType !== 'table'
  ) {
    for (const name of CANVAS_OBJECT_FIELDS) {
      if (keep.has(name)) continue
      const key = `${id}${FIELD_KEY_SEPARATOR}${name}`
      if (roots.fields.has(key)) roots.fields.delete(key)
    }
  }
  if (old === 'entry' && nextType !== 'entry' && roots.blocks.doc) {
    removeEntryLabels(roots.blocks.doc, new Set([id]))
  }
}

/**
 * Change block `block.id`; the order is not touched. Only the names the app
 * owns that `block` gives otherwise than `shown`, the block as the page
 * showed it, are written; without `shown`, the block as the page shows the
 * stored one now (DR-0067). Nothing is written when nothing differs. False,
 * writing nothing, when the block is not shown (FR-SECTION-113).
 */
export function setPageBlock(
  roots: PageBlockRoots,
  block: object,
  shown?: object | null,
): boolean {
  const id = blockId(block)
  if (pageBlockIndex(roots, id) < 0) return false
  const record = roots.blocks.get(id)
  const wanted = stored(block)
  const wantedType = typeof wanted.type === 'string' ? wanted.type : ''
  const fields = extractRoutedFields(wanted, wantedType)
  const entryLabel = extractEntryLabel(wantedType, fields)
  const next = mergedRecord(
    record,
    wanted,
    shown ?? normalizePageBlock(record) ?? {},
  )
  if (!writesNothing(record, next)) roots.blocks.set(id, next)
  dropRetypedFields(
    roots,
    id,
    record,
    next,
    new Set(fields.map(([name]) => name)),
  )
  writeFieldsMap(roots.fields, id, fields)
  if (next.type === 'entry' && roots.blocks.doc) {
    if (entryLabel !== undefined) {
      addEntryLabel(roots.blocks.doc, id, entryLabel)
    } else if ((record as { type?: unknown } | undefined)?.type !== 'entry') {
      addEntryLabel(roots.blocks.doc, id, '')
    }
  }
  return true
}

/** Where a block goes: a position among the shown blocks, or next to one. */
export type PageBlockPlace = number | { after: string } | { before: string }

/**
 * The position in the order list `place` names now, or -1 when the block
 * it is next to is not shown.
 */
function orderIndexOf(roots: PageBlockRoots, place: PageBlockPlace): number {
  const entries = shownEntries(roots)
  if (typeof place === 'number') {
    const at = Math.max(0, Math.min(place, entries.length))
    return entries[at]?.index ?? roots.order.length
  }
  const anchor = 'after' in place ? place.after : place.before
  const entry = entries.find(({ block }) => block.id === anchor)
  if (!entry) return -1
  return 'after' in place ? entry.index + 1 : entry.index
}

/**
 * Insert `blocks`, in their order, at `place`: a position among the shown
 * blocks (clamped to the end) or next to a block found by id. False,
 * writing nothing, when that block is not shown.
 */
export function insertPageBlocks(
  roots: PageBlockRoots,
  blocks: readonly object[],
  place: PageBlockPlace,
): boolean {
  const at = orderIndexOf(roots, place)
  if (at < 0) return false
  const ids = blocks.map((block) => {
    const id = blockId(block)
    const record = stored(block)
    const type = typeof record.type === 'string' ? record.type : ''
    const fields = extractRoutedFields(record, type)
    const entryLabel = extractEntryLabel(type, fields)
    roots.blocks.set(id, record)
    writeFieldsMap(roots.fields, id, fields)
    if (type === 'entry' && roots.blocks.doc) {
      addEntryLabel(roots.blocks.doc, id, entryLabel ?? '')
    }
    // A page block lies at the top.
    if (roots.parents.has(id)) roots.parents.delete(id)
    return id
  })
  roots.order.insert(at, ids)
  return true
}

export function insertPageBlock(
  roots: PageBlockRoots,
  block: object,
  index: PageBlockPlace,
): boolean {
  return insertPageBlocks(roots, [block], index)
}

/**
 * A block to add: the block read whole (its fields beside its other values,
 * `parent` ignored), the block it lies inside or none for the top, and the
 * block it goes before or none for last.
 */
export interface NewPageBlock {
  block: object
  parent?: string | null
  before?: string | null
  /**
   * DR-0068 5d-1: an entry's label as its XML text form
   * (`readLabelRichText`), which the core's add writes over the entry's
   * label in `text:labels`: how an undo puts
   * a label back with its formatting. Only the core reads it.
   */
  label?: string
}

/**
 * DR-0060: add `blocks` in their order, each with where it lies
 * (`map:parents`), its place in the order before the block it names or last,
 * and its fields (`map:fields`, a `null` value removing one), as
 * `add_blocks` in `src/crdt.rs` does: the editor's transaction can then add
 * a checklist's entries with the text around them as one step of its
 * history. A block the document already shows is changed and keeps its
 * place; a block whose parent is neither shown nor added before it is left
 * out. Returns how many were added. The caller makes it one transaction.
 */
export function addPageBlocks(
  roots: PageBlockRoots,
  blocks: readonly NewPageBlock[],
): number {
  const shown = new Set(allShownEntries(roots).map(({ block }) => block.id))
  let added = 0
  for (const { block, parent, before, label } of blocks) {
    const { parent: _lies, ...record } = stored(block)
    const id = blockId(record)
    if (id.includes(FIELD_KEY_SEPARATOR)) {
      throw new Error(`a block's id may not hold '${FIELD_KEY_SEPARATOR}'`)
    }
    if (parent != null && (parent === id || !shown.has(parent))) continue
    const type = typeof record.type === 'string' ? record.type : ''
    const fields = extractRoutedFields(record as PageBlock, type)
    // DR-0068 (d): an entry's label lives in `text:labels`, never in a
    // field; an added entry gets its rich-text `NewPageBlock.label` when given,
    // or else the plain text its `label` field names (FR-CHECK-085).
    const named = type === 'entry' ? fields.find(([name]) => name === 'label') : undefined
    if (type === 'entry') {
      const at = fields.findIndex(([name]) => name === 'label')
      if (at >= 0) fields.splice(at, 1)
    }
    // Where it lies is its entry of `map:parents`, not the block's.
    if (parent != null) {
      if (roots.parents.get(id) !== parent) roots.parents.set(id, parent)
    } else if (roots.parents.has(id)) {
      roots.parents.delete(id)
    }
    const beforeRecord = roots.blocks.get(id)
    const oldType =
      typeof beforeRecord?.type === 'string' ? beforeRecord.type : ''
    const isShown = shown.has(id)
    const retypedToEntry = type === 'entry' && oldType !== 'entry'
    if (JSON.stringify(beforeRecord) !== JSON.stringify(record)) {
      roots.blocks.set(id, record as PageBlock)
    }
    if (beforeRecord !== undefined) {
      dropRetypedFields(
        roots,
        id,
        beforeRecord,
        record as PageBlock,
        new Set(fields.map(([name]) => name)),
      )
    }
    if (type === 'entry' && roots.blocks.doc) {
      const plain = typeof named?.[1] === 'string' ? named[1] : undefined
      if (label !== undefined) {
        writeEntryLabelContent(roots.blocks.doc, id, { richText: label, plain })
      } else if (plain !== undefined) {
        writeEntryLabelContent(roots.blocks.doc, id, { plain })
      } else if (!isShown || retypedToEntry) {
        addEntryLabel(roots.blocks.doc, id, '')
      }
    }
    writeFieldsMap(roots.fields, id, fields)
    if (!shown.has(id)) {
      // A place the list kept for a block that was gone is not its.
      deleteOrderIndexes(roots.order, orderIndexesOf(roots.order, id))
      const at =
        before != null && roots.blocks.has(before)
          ? roots.order.toArray().indexOf(before)
          : -1
      roots.order.insert(at < 0 ? roots.order.length : at, [id])
    }
    shown.add(id)
    added += 1
  }
  return added
}

/**
 * Delete the positions `indexes`, in ascending order, from the order list:
 * each run of adjacent positions at once, from the end, so the earlier
 * positions stay valid.
 */
function deleteOrderIndexes(order: Y.Array<string>, indexes: number[]): number {
  let end = indexes.length
  while (end > 0) {
    let start = end - 1
    while (start > 0 && indexes[start - 1] === (indexes[start] ?? 0) - 1) {
      start -= 1
    }
    const first = indexes[start] ?? 0
    order.delete(first, (indexes[end - 1] ?? first) - first + 1)
    end = start
  }
  return indexes.length
}

function orderIndexesOf(order: Y.Array<string>, id: string): number[] {
  const indexes: number[] = []
  order.toArray().forEach((entry, index) => {
    if (entry === id) indexes.push(index)
  })
  return indexes
}

/**
 * `ids` and every block that lies inside one of them, by where each is
 * stored, shown or not: nothing that lay inside a removed block is left
 * pointing at it.
 */
function withInsides(
  parents: Y.Map<string>,
  ids: readonly string[],
): Set<string> {
  const inside = new Map<string, string[]>()
  for (const [id, parent] of parents.entries()) {
    if (typeof parent !== 'string') continue
    const children = inside.get(parent)
    if (children) children.push(id)
    else inside.set(parent, [id])
  }
  const doomed = new Set<string>()
  const pending = [...ids]
  while (pending.length > 0) {
    const id = pending.pop() as string
    if (doomed.has(id)) continue
    doomed.add(id)
    pending.push(...(inside.get(id) ?? []))
  }
  return doomed
}

/** The block a key of `map:fields` belongs to. */
function fieldBlock(key: string): string {
  const at = key.indexOf(FIELD_KEY_SEPARATOR)
  return at < 0 ? '' : key.slice(0, at)
}

/** Delete every field of a block `gone` says is gone. */
function deleteFields(
  fields: Y.Map<unknown>,
  gone: (id: string) => boolean,
): void {
  for (const key of [...fields.keys()]) {
    if (gone(fieldBlock(key))) fields.delete(key)
  }
}

/**
 * FR-COLLAB-037: remove blocks `ids` and every block inside them: their
 * entries, every occurrence of their ids in the order, where each lay, and
 * their fields, as `remove_block_trees` does. Returns how many blocks the map
 * held or the order listed. The caller makes it one transaction.
 */
export function removePageBlockTrees(
  roots: PageBlockRoots,
  ids: readonly string[],
): number {
  const doomed = withInsides(roots.parents, ids)
  // FR-COLLAB-083: removing a `column` block whose parent table remains cleans
  // its `<siblingRowId>|<colId>` fields from sibling `row` blocks in the same
  // transaction (matching `remove_in` in `src/crdt.rs`).
  const deletedColumns = new Map<string, string[]>()
  for (const id of doomed) {
    const block = roots.blocks.get(id)
    if (block?.type !== 'column') continue
    const parent = roots.parents.get(id)
    if (typeof parent === 'string' && !doomed.has(parent)) {
      const list = deletedColumns.get(parent)
      if (list) list.push(id)
      else deletedColumns.set(parent, [id])
    }
  }
  const orphanCellKeys: string[] = []
  if (deletedColumns.size > 0) {
    for (const [sibling, parent] of roots.parents.entries()) {
      if (typeof parent !== 'string' || doomed.has(sibling)) continue
      const colIds = deletedColumns.get(parent)
      if (!colIds) continue
      const block = roots.blocks.get(sibling)
      if (block?.type !== 'row') continue
      for (const colId of colIds) {
        orphanCellKeys.push(`${sibling}${FIELD_KEY_SEPARATOR}${colId}`)
      }
    }
  }
  const listed = new Set<string>()
  const indexes: number[] = []
  roots.order.toArray().forEach((entry, index) => {
    if (!doomed.has(entry)) return
    listed.add(entry)
    indexes.push(index)
  })
  deleteOrderIndexes(roots.order, indexes)
  let removed = 0
  for (const id of doomed) {
    const had = roots.blocks.has(id)
    if (had) roots.blocks.delete(id)
    if (roots.parents.has(id)) roots.parents.delete(id)
    if (had || listed.has(id)) removed += 1
  }
  deleteFields(roots.fields, (id) => doomed.has(id))
  for (const key of orphanCellKeys) {
    if (roots.fields.has(key)) roots.fields.delete(key)
  }
  // FR-CHECK-080 (DR-0068 5d-1): and every label naming them, as the core
  // removes them whatever its switch says; nothing before labels exist.
  const doc = roots.blocks.doc
  if (doc) removeEntryLabels(doc, doomed)
  return removed
}

/**
 * Remove block `id` with what lies inside it (FR-COLLAB-037): its entry,
 * every occurrence of its id in the order, where it lay, and its fields, and
 * the same of every block inside it. False when the block is in neither the
 * map nor the order.
 */
export function removePageBlock(roots: PageBlockRoots, id: string): boolean {
  const had = roots.blocks.has(id) || roots.order.toArray().includes(id)
  removePageBlockTrees(roots, [id])
  return had
}

/**
 * Move block `id` to position `toIndex` among the shown blocks: its id
 * leaves the order list and goes in once at the new place; nothing when it
 * is there already. The map is not touched. False when the block is not
 * shown. The caller makes it one transaction.
 */
export function movePageBlock(
  roots: PageBlockRoots,
  id: string,
  toIndex: number,
): boolean {
  const entries = shownEntries(roots)
  const from = entries.findIndex(({ block }) => block.id === id)
  if (from < 0) return false
  const others = entries.filter((_, index) => index !== from)
  const to = Math.max(0, Math.min(toIndex, others.length))
  if (to === from) return true
  const occurrences = orderIndexesOf(roots.order, id)
  const next = others[to]
  // The place before the next block, once the id's occurrences are out.
  const at = next
    ? next.index - occurrences.filter((index) => index < next.index).length
    : roots.order.length - occurrences.length
  deleteOrderIndexes(roots.order, occurrences)
  roots.order.insert(at, [id])
  return true
}

/**
 * Move blocks `ids`, in this order, to sit together right after block
 * `after`, or at the start for null: one removal and one insertion in the
 * order list for each block not already in its place. A block of `ids`
 * that is not shown is left out. False, changing nothing, when `after` or
 * every block of `ids` is not shown. The caller makes it one transaction.
 */
export function movePageBlocksAfter(
  roots: PageBlockRoots,
  ids: readonly string[],
  after: string | null,
): boolean {
  if (after !== null) {
    if (ids.includes(after) || pageBlockIndex(roots, after) < 0) return false
  }
  if (!ids.some((id) => pageBlockIndex(roots, id) >= 0)) return false
  let anchor = after
  for (const id of ids) {
    const entries = shownEntries(roots)
    const from = entries.findIndex(({ block }) => block.id === id)
    if (from < 0) continue
    const at =
      anchor === null
        ? -1
        : entries.findIndex(({ block }) => block.id === anchor)
    // The anchor's position once the block is out of the list, plus one.
    movePageBlock(roots, id, at < 0 ? 0 : at - (from < at ? 1 : 0) + 1)
    anchor = id
  }
  return true
}

/**
 * Make the page's blocks `next`, at the top: set the entries that differ and
 * rewrite the order of the blocks at the top only when it differs. What lies
 * inside a listed block stays, with its fields and its place among its
 * siblings (FR-COLLAB-036); every other block is deleted, with where it lay
 * and its fields, as `set_page_blocks` does. A block the map holds already
 * is written as `setPageBlock` writes it: only the names the app owns that
 * differ from what the page shows of it (DR-0067).
 */
export function setPageBlocks(
  roots: PageBlockRoots,
  next: readonly object[],
): void {
  const values = next.map(stored)
  const ids = values.map((block) => blockId(block))
  const listed = new Set(ids)
  const inside = withInsides(roots.parents, ids)
  for (const id of listed) inside.delete(id)
  const kept = (id: string) => listed.has(id) || inside.has(id)
  for (const id of [...roots.blocks.keys()]) {
    if (kept(id)) continue
    roots.blocks.delete(id)
    if (roots.parents.has(id)) roots.parents.delete(id)
  }
  deleteFields(roots.fields, (id) => !kept(id))
  for (const block of values) {
    // The page's blocks lie at the top.
    if (roots.parents.has(block.id)) roots.parents.delete(block.id)
    const type = typeof block.type === 'string' ? block.type : ''
    const fields = extractRoutedFields(block, type)
    const entryLabel = extractEntryLabel(type, fields)
    const record = roots.blocks.get(block.id)
    const written =
      record === undefined
        ? block
        : mergedRecord(record, block, normalizePageBlock(record) ?? {})
    if (!writesNothing(record, written)) roots.blocks.set(block.id, written)
    if (record !== undefined) {
      dropRetypedFields(
        roots,
        block.id,
        record,
        written,
        new Set(fields.map(([name]) => name)),
      )
    }
    writeFieldsMap(roots.fields, block.id, fields)
    if (written.type === 'entry' && roots.blocks.doc) {
      if (entryLabel !== undefined) {
        addEntryLabel(roots.blocks.doc, block.id, entryLabel)
      } else if ((record as { type?: unknown } | undefined)?.type !== 'entry') {
        addEntryLabel(roots.blocks.doc, block.id, '')
      }
    }
  }
  const order = roots.order.toArray()
  const atTop = order.filter((id) => !inside.has(id))
  if (atTop.length === ids.length && atTop.every((id, at) => id === ids[at])) {
    return
  }
  const indexes: number[] = []
  order.forEach((id, index) => {
    if (!inside.has(id)) indexes.push(index)
  })
  deleteOrderIndexes(roots.order, indexes)
  roots.order.insert(0, ids)
}

/**
 * Remove from the order list what readers ignore: later occurrences of an
 * id and ids the map does not hold. Map entries are never removed. Returns
 * how many ids it removed. Called in every structural write's transaction.
 */
export function repairPageBlocks(roots: PageBlockRoots): number {
  const seen = new Set<string>()
  const ignored: number[] = []
  roots.order.toArray().forEach((id, index) => {
    if (seen.has(id) || !roots.blocks.has(id)) ignored.push(index)
    else seen.add(id)
  })
  return deleteOrderIndexes(roots.order, ignored)
}
