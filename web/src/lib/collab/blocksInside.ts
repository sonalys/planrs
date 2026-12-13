import * as Y from 'yjs'
import {
  APP_BLOCK_KEYS,
  CANVAS_HEIGHT_FIELD,
  CANVAS_OBJECT_FIELDS,
  MAP_DISPLAY_FIELD_NAMES,
} from '@/lib/models/page/blockFields'
import type { CoreBlock } from '@/lib/models/types'
import {
  type PageBlock,
  type PageBlockRoots,
  pageBlockRoots,
  shownBlockParents,
} from './pageBlocks'
import { entryLabelReader } from './entryLabels.svelte'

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
 * not here. Each name has one source (FR-COLLAB-041, `wholeBlock`), and a
 * field of a block that is not shown is not read. This mirrors the
 * snapshot's `inside` and `blocks_inside` in `src/crdt.rs`.
 */

/** What separates a block's id from a field's name in a key of `map:fields`. */
const FIELD_KEY_SEPARATOR = '|'

const STRUCTURAL_NAMES: ReadonlySet<string> = new Set(['id', 'type', 'parent'])

/**
 * DR-0067, FR-COLLAB-041, DR-0099: the names a block keeps in its record,
 * which a field never supplies or hides (`record_names` in `src/crdt.rs`):
 * `entry` keeps `page` (which is never read, FR-CHECK-092), `column`, `row`,
 * `canvas_object`, `poll_option`, and `comment` keep none (`FR-COLLAB-080`,
 * `FR-COLLAB-081`, `FR-COLLAB-086`, DR-0099), and every other block keeps the
 * names the app owns (`APP_BLOCK_KEYS`).
 */
const OTHER_RECORD_NAMES: ReadonlySet<string> = new Set(APP_BLOCK_KEYS)
const TYPE_RECORD_NAMES: Readonly<Record<string, ReadonlySet<string>>> = {
  entry: new Set(['page', ...APP_BLOCK_KEYS]),
  column: new Set(),
  row: new Set(),
  canvas_object: new Set(),
  map_object: new Set(),
  poll_option: new Set(),
  comment: new Set(),
}

/**
 * DR-0060, DR-0067, FR-COLLAB-040, FR-COLLAB-080: the fields each block type
 * declares, as `block_fields` in `src/crdt.rs` names them, with the zero value
 * a whole read gives one that is missing or holds another type.
 */
const DECLARED_FIELDS: Readonly<
  Record<string, ReadonlyArray<readonly [string, unknown, (value: unknown) => boolean]>>
> = {
  entry: [
    ['checked', false, (value) => typeof value === 'boolean'],
    ['label', '', (value) => typeof value === 'string'],
    ['indent', 0, (value) => typeof value === 'number' && Number.isInteger(value)],
  ],
  column: [
    ['name', '', (value) => typeof value === 'string'],
    ['columnType', '', (value) => typeof value === 'string'],
  ],
}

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

/**
 * A block read whole (FR-COLLAB-041): a copy of the block as stored, its
 * fields, and `parent`, each name from one source. The fields its type
 * declares come from its fields only, each its zero value when missing or of
 * another type (FR-COLLAB-040), and a copy of one in the record is ignored;
 * the names the record keeps (`RECORD_NAMES`) and any other name it holds
 * come from the record, but an entry's `page`, which is not read; any other
 * field is passed through.
 */
function wholeBlock(
  block: PageBlock,
  fields: ReadonlyArray<[string, unknown]>,
  parent: string,
  label: () => string,
): CoreBlock {
  const whole: CoreBlock = structuredClone(block)
  delete whole.parent
  const type = typeof block.type === 'string' ? block.type : ''
  // FR-CHECK-092: an entry stored pointing at a page reads as a plain entry.
  if (type === 'entry') delete whole.page
  // FR-COLLAB-081, FR-COLLAB-086, DR-0099: `map:fields` is the single source
  // of truth for table rows, canvas objects, poll options, and comments; extra
  // keys in the block record are ignored.
  if (
    type === 'row' ||
    type === 'canvas_object' ||
    type === 'map_object' ||
    type === 'poll_option' ||
    type === 'comment'
  ) {
    for (const key of Object.keys(whole)) {
      if (key !== 'id' && key !== 'type') delete whole[key]
    }
  } else if (type === 'canvas') {
    delete whole[CANVAS_HEIGHT_FIELD]
  } else if (type === 'map') {
    delete whole[CANVAS_HEIGHT_FIELD]
    for (const key of MAP_DISPLAY_FIELD_NAMES) delete whole[key]
  } else if (type === 'checklist' || type === 'table') {
    for (const key of CANVAS_OBJECT_FIELDS) delete whole[key]
  }
  const declared = DECLARED_FIELDS[type] ?? []
  for (const [name] of declared) delete whole[name]
  const recordNames = TYPE_RECORD_NAMES[type] ?? OTHER_RECORD_NAMES
  const held = new Set(Object.keys(whole))
  const given = new Map<string, unknown>()
  for (const [name, value] of fields) {
    if (declared.some(([field]) => field === name)) {
      given.set(name, value)
      continue
    }
    if (STRUCTURAL_NAMES.has(name) || recordNames.has(name) || held.has(name)) {
      continue
    }
    whole[name] = structuredClone(value)
  }
  for (const [name, zero, accepts] of declared) {
    const value = given.get(name)
    whole[name] = accepts(value) ? structuredClone(value) : zero
  }
  // DR-0068 (d): an entry's label is its label in `text:labels`, as plain
  // text, empty when it has none there; a field of that name is not read.
  if (type === 'entry') whole.label = label()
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
  // One pass over the page's labels for every entry read here.
  const labelOf = roots.blocks.doc ? entryLabelReader(roots.blocks.doc) : () => ''
  for (const block of shown) {
    const parent = parentOf.get(block.id)
    if (parent === undefined) continue
    const whole = wholeBlock(block, fields.get(block.id) ?? [], parent, () =>
      labelOf(block.id),
    )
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
