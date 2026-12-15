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

const FIELD_KEY_SEPARATOR = '|'

const STRUCTURAL_NAMES: ReadonlySet<string> = new Set(['id', 'type', 'parent'])

const OTHER_RECORD_NAMES: ReadonlySet<string> = new Set(APP_BLOCK_KEYS)
const TYPE_RECORD_NAMES: Readonly<Record<string, ReadonlySet<string>>> = {
  entry: new Set(['page', ...APP_BLOCK_KEYS]),
  column: new Set(),
  row: new Set(),
  canvas_object: new Set(),
  map_object: new Set(),
  poll_option: new Set(),
  comment: new Set(),
  recurring_task: new Set(),
  recurring_completion: new Set(),
}

const DECLARED_FIELDS: Readonly<
  Record<
    string,
    ReadonlyArray<readonly [string, unknown, (value: unknown) => boolean]>
  >
> = {
  entry: [
    ['checked', false, (value) => typeof value === 'boolean'],
    ['label', '', (value) => typeof value === 'string'],
    [
      'indent',
      0,
      (value) => typeof value === 'number' && Number.isInteger(value),
    ],
  ],
  column: [
    ['name', '', (value) => typeof value === 'string'],
    ['columnType', '', (value) => typeof value === 'string'],
  ],
}

function rootsOf(source: Y.Doc | PageBlockRoots): PageBlockRoots {
  return source instanceof Y.Doc ? pageBlockRoots(source) : source
}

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

function wholeBlock(
  block: PageBlock,
  fields: ReadonlyArray<[string, unknown]>,
  parent: string,
  label: () => string,
): CoreBlock {
  const whole: CoreBlock = structuredClone(block)
  delete whole.parent
  const type = typeof block.type === 'string' ? block.type : ''
  if (type === 'entry') delete whole.page
  if (
    type === 'row' ||
    type === 'canvas_object' ||
    type === 'map_object' ||
    type === 'poll_option' ||
    type === 'comment' ||
    type === 'recurring_task' ||
    type === 'recurring_completion'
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
  if (type === 'entry') whole.label = label()
  whole.parent = parent
  return whole
}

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
  const labelOf = roots.blocks.doc
    ? entryLabelReader(roots.blocks.doc)
    : () => ''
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

export function shownBlocksInsideBlock(
  source: Y.Doc | PageBlockRoots,
  parent: string,
): CoreBlock[] {
  return shownBlocksInside(source).get(parent) ?? []
}
