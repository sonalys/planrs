import * as Y from 'yjs'
import type { CoreBlock } from '@/lib/models/types'
import {
  type PageBlock,
  type PageBlockRoots,
  pageBlockRoots,
  shownBlockParents,
} from './pageBlocks'

/**
 * The blocks inside blocks, read from the JavaScript replica of a page
 * (DR-0060): a checklist's entries, for a page that is only read here, such
 * as the source of a view (DR-0037).
 *
 * FR-COLLAB-035: the shown blocks inside each block, in display order, each
 * read whole (FR-COLLAB-034): the block as stored, each of its fields under
 * its name, and `parent`, the block it lies inside. A block lies inside
 * another when its parent is shown and no loop of parents opens there
 * (FR-COLLAB-026, `shownBlockParents`); any other block is at the top and
 * not here. A field never replaces the block's `id`, `type`, or `parent`,
 * and a field of a block that is not shown is not read. This mirrors the
 * snapshot's `inside` and `blocks_inside` in `src/crdt.rs`.
 */

/** What separates a block's id from a field's name in a key of `map:fields`. */
const FIELD_KEY_SEPARATOR = '|'

/** The names a field never takes from its block. */
const BLOCK_KEYS = new Set(['id', 'type', 'parent'])

function rootsOf(source: Y.Doc | PageBlockRoots): PageBlockRoots {
  return source instanceof Y.Doc ? pageBlockRoots(source) : source
}

/** Every shown block, in display order: the first place of each id the map holds. */
function shownBlocks({ blocks, order }: PageBlockRoots): PageBlock[] {
  const seen = new Set<string>()
  const shown: PageBlock[] = []
  for (const id of order.toArray()) {
    if (seen.has(id)) continue
    const block = blocks.get(id)
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue
    seen.add(id)
    shown.push(block)
  }
  return shown
}

/**
 * The fields of the blocks `wanted`, by block, as stored: a key that names
 * no block and field, and a value that is a shared type, is no field.
 */
function fieldsOf(
  fields: Y.Map<unknown>,
  wanted: ReadonlySet<string>,
): Map<string, Array<[string, unknown]>> {
  const byBlock = new Map<string, Array<[string, unknown]>>()
  for (const [key, value] of fields.entries()) {
    const at = key.indexOf(FIELD_KEY_SEPARATOR)
    if (at <= 0 || at === key.length - 1) continue
    if (value instanceof Y.AbstractType) continue
    const id = key.slice(0, at)
    if (!wanted.has(id)) continue
    const named = byBlock.get(id)
    const field: [string, unknown] = [key.slice(at + 1), value]
    if (named) named.push(field)
    else byBlock.set(id, [field])
  }
  return byBlock
}

/** A block read whole: a copy of the block as stored, its fields, and `parent`. */
function wholeBlock(
  block: PageBlock,
  fields: ReadonlyArray<[string, unknown]>,
  parent: string,
): CoreBlock {
  const whole: CoreBlock = structuredClone(block)
  delete whole.parent
  for (const [name, value] of fields) {
    if (BLOCK_KEYS.has(name)) continue
    whole[name] = structuredClone(value)
  }
  whole.parent = parent
  return whole
}

/**
 * The shown blocks inside each block, by the id of the block they lie
 * inside, each list in display order and each block read whole. A block with
 * nothing inside it has no entry.
 */
export function shownBlocksInside(
  source: Y.Doc | PageBlockRoots,
): Map<string, CoreBlock[]> {
  const roots = rootsOf(source)
  const shown = shownBlocks(roots)
  const parentOf = shownBlockParents(
    roots.parents,
    new Set(shown.map((block) => block.id)),
  )
  const fields = fieldsOf(roots.fields, new Set(parentOf.keys()))
  const inside = new Map<string, CoreBlock[]>()
  for (const block of shown) {
    const parent = parentOf.get(block.id)
    if (parent === undefined) continue
    const whole = wholeBlock(block, fields.get(block.id) ?? [], parent)
    const siblings = inside.get(parent)
    if (siblings) siblings.push(whole)
    else inside.set(parent, [whole])
  }
  return inside
}

/** The shown blocks inside the block `parent`, in display order, each read whole. */
export function shownBlocksInsideBlock(
  source: Y.Doc | PageBlockRoots,
  parent: string,
): CoreBlock[] {
  return shownBlocksInside(source).get(parent) ?? []
}
