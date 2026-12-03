import type * as Y from 'yjs'
import { listRoot, mapRoot } from './pageBody'

/**
 * The page's blocks in the page document (DR-0014, DR-0026).
 *
 * `map:page-blocks` maps each block's id to the block, a plain object whose
 * `id` is its key; `list:page-block-order` lists the ids in page order.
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
 * These helpers mirror the Rust document API (`insert_page_block`,
 * `remove_page_block`, `set_page_block`, `set_page_blocks` in `src/crdt.rs`).
 */
const PAGE_BLOCKS_ROOT = mapRoot('page-blocks')
const PAGE_BLOCK_ORDER_ROOT = listRoot('page-block-order')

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
}

export function pageBlockRoots(doc: Y.Doc): PageBlockRoots {
  return {
    blocks: doc.getMap<PageBlock>(PAGE_BLOCKS_ROOT),
    order: doc.getArray<string>(PAGE_BLOCK_ORDER_ROOT),
  }
}

function rootsOf(source: Y.Doc | PageBlockRoots): PageBlockRoots {
  return 'order' in source && 'blocks' in source
    ? source
    : pageBlockRoots(source)
}

/** The shared types a change of the page's blocks touches. */
export function pageBlockTypes(
  doc: Y.Doc,
): [Y.Map<PageBlock>, Y.Array<string>] {
  const { blocks, order } = pageBlockRoots(doc)
  return [blocks, order]
}

/** Call `listener` after each transaction that changes the page's blocks. */
export function observePageBlocks(
  source: Y.Doc | PageBlockRoots,
  listener: () => void,
): () => void {
  const { blocks, order } = rootsOf(source)
  let pending: Y.Transaction | null = null
  // A change of both roots in one transaction calls the listener once.
  const observer = (_event: unknown, transaction: Y.Transaction): void => {
    if (pending === transaction) return
    pending = transaction
    listener()
  }
  blocks.observe(observer)
  order.observe(observer)
  return () => {
    blocks.unobserve(observer)
    order.unobserve(observer)
  }
}

/** A shown block: its position in the order list and the stored object. */
interface ShownEntry {
  /** Position of the id in the stored order list. */
  index: number
  block: PageBlock
}

function shownEntries({ blocks, order }: PageBlockRoots): ShownEntry[] {
  const seen = new Set<string>()
  const entries: ShownEntry[] = []
  order.toArray().forEach((id, index) => {
    if (seen.has(id)) return
    const block = blocks.get(id)
    if (!block) return
    seen.add(id)
    entries.push({ index, block })
  })
  return entries
}

/**
 * The page's blocks in order: the first occurrence of each id the map
 * holds. Each is a copy; the stored object is never changed in place.
 */
export function shownPageBlocks(source: Y.Doc | PageBlockRoots): PageBlock[] {
  return shownEntries(rootsOf(source)).map(({ block }) =>
    structuredClone(block),
  )
}

/** Position of block `id` among the shown blocks, or -1. */
export function pageBlockIndex(
  source: Y.Doc | PageBlockRoots,
  id: string,
): number {
  return shownEntries(rootsOf(source)).findIndex(({ block }) => block.id === id)
}

function stored(block: object): PageBlock {
  // No `undefined` field is stored.
  return JSON.parse(JSON.stringify(block)) as PageBlock
}

function blockId(block: object): string {
  const id = (block as { id?: unknown }).id
  if (typeof id !== 'string' || id === '') {
    throw new Error('a page block needs an id')
  }
  return id
}

/**
 * Change block `block.id`; the order is not touched. Nothing is written
 * when the stored value is the same. False, writing nothing, when the
 * block is not shown (FR-SECTION-113).
 */
export function setPageBlock(roots: PageBlockRoots, block: object): boolean {
  const id = blockId(block)
  if (pageBlockIndex(roots, id) < 0) return false
  const next = stored(block)
  if (JSON.stringify(roots.blocks.get(id)) !== JSON.stringify(next)) {
    roots.blocks.set(id, next)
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
    roots.blocks.set(id, stored(block))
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

function deleteOrderIndexes(order: Y.Array<string>, indexes: number[]): number {
  // From the end, so the earlier positions stay valid.
  for (const index of [...indexes].reverse()) order.delete(index, 1)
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
 * Remove block `id`: its entry and every occurrence of its id in the
 * order. False, writing nothing, when it is in neither.
 */
export function removePageBlock(roots: PageBlockRoots, id: string): boolean {
  const had = roots.blocks.has(id)
  if (had) roots.blocks.delete(id)
  return (
    deleteOrderIndexes(roots.order, orderIndexesOf(roots.order, id)) > 0 || had
  )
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
 * Make the shown blocks `next`: set the entries that differ, delete those no
 * longer there, and rewrite the order only when the shown order differs.
 */
export function setPageBlocks(
  roots: PageBlockRoots,
  next: readonly object[],
): void {
  const values = next.map(stored)
  const ids = values.map((block) => blockId(block))
  const keep = new Set(ids)
  for (const id of [...roots.blocks.keys()]) {
    if (!keep.has(id)) roots.blocks.delete(id)
  }
  for (const block of values) {
    if (JSON.stringify(roots.blocks.get(block.id)) !== JSON.stringify(block)) {
      roots.blocks.set(block.id, block)
    }
  }
  const order = roots.order.toArray()
  if (order.length === ids.length && order.every((id, at) => id === ids[at])) {
    return
  }
  if (roots.order.length > 0) roots.order.delete(0, roots.order.length)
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
