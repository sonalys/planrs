import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  initWasm,
  parseSnapshot,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { shownBlocksInside, shownBlocksInsideBlock } from './blocksInside'
import { addEntryLabel } from './entryLabels.svelte'
import { pageBlockRoots, REMOTE_ORIGIN } from './pageBlocks'

/*
 * Requirements: FR-SECTION-117, FR-COLLAB-034, FR-COLLAB-035, FR-COLLAB-026.
 * A page read only through its JavaScript copy (the source of a view) reads
 * the blocks inside its blocks as the core reads them: in display order, each
 * whole with its fields and `parent`.
 */

const checklist = { id: 'b2', type: 'checklist' }
const other = { id: 'b3', type: 'checklist' }
const text = { id: 'b4', type: 'text', value: '<p>tail</p>' }

const entry = (
  id: string,
  label: string,
  checked = false,
  parent = 'b2',
  indent = 0,
) => ({ block: { id, type: 'entry', checked, label, indent }, parent })

/** A page as a view holds it: a WASM copy the core reads, and a JavaScript one. */
function page() {
  const wasm = new WasmCrdtDocument()
  wasm.defineShape('page', JSON.stringify({ checklist: 'array' }))
  ;[checklist, other, text].forEach((block, index) => {
    wasm.insertPageBlock(index, JSON.stringify(block))
  })
  const doc = new Y.Doc()
  Y.applyUpdate(doc, wasm.encodeState(), REMOTE_ORIGIN)
  /** Make a change through the core and deliver it to the JavaScript copy. */
  const core = (change: (document: WasmCrdtDocument) => Uint8Array) => {
    Y.applyUpdate(doc, change(wasm), REMOTE_ORIGIN)
  }
  /** What the core reads inside each block, as the snapshot holds it. */
  const coreInside = () => parseSnapshot(wasm).inside ?? {}
  return { wasm, doc, core, coreInside }
}

beforeAll(async () => {
  await initWasm()
})

describe('blocks inside a block, read from the JavaScript copy', () => {
  // FR-SECTION-117
  it('reads each checklist’s entries in order, whole with their fields, as the core does', () => {
    const { doc, core, coreInside, wasm } = page()
    core((document) =>
      document.addBlocks(
        JSON.stringify([
          entry('e1', '<p>One</p>'),
          entry('e2', 'Two', true, 'b2', 1),
          entry('e3', 'Three'),
          entry('f1', 'Other', true, 'b3'),
        ]),
      ),
    )
    core((document) => document.moveBlocks(JSON.stringify(['e3']), 'b2', 'e1'))
    core((document) =>
      document.setBlockFields('e1', JSON.stringify({ checked: true })),
    )

    const inside = shownBlocksInside(doc)
    expect(Object.fromEntries(inside)).toEqual(coreInside())
    expect(shownBlocksInsideBlock(doc, 'b2')).toEqual(readBlocksInside(wasm, 'b2'))
    expect(shownBlocksInsideBlock(doc, 'b2')).toEqual([
      {
        id: 'e3',
        type: 'entry',
        checked: false,
        label: 'Three',
        indent: 0,
        parent: 'b2',
      },
      {
        id: 'e1',
        type: 'entry',
        checked: true,
        label: '<p>One</p>',
        indent: 0,
        parent: 'b2',
      },
      {
        id: 'e2',
        type: 'entry',
        checked: true,
        label: 'Two',
        indent: 1,
        parent: 'b2',
      },
    ])
    expect(shownBlocksInsideBlock(doc, 'b3').map(({ id }) => id)).toEqual(['f1'])
    // A block with nothing inside it, or one that is not there, holds none.
    expect(inside.has('b4')).toBe(false)
    expect(shownBlocksInsideBlock(doc, 'b4')).toEqual([])
    expect(shownBlocksInsideBlock(doc, 'gone')).toEqual([])
  })

  // FR-SECTION-117
  it('follows entries removed, and a checklist removed with its entries', () => {
    const { doc, core, coreInside } = page()
    core((document) =>
      document.addBlocks(
        JSON.stringify([entry('e1', 'One'), entry('e2', 'Two'), entry('f1', 'x', false, 'b3')]),
      ),
    )
    core((document) => document.removeBlockTrees(JSON.stringify(['e1'])))
    expect(shownBlocksInsideBlock(doc, 'b2').map(({ id }) => id)).toEqual(['e2'])
    core((document) => document.removeBlockTrees(JSON.stringify(['b2'])))
    expect(Object.fromEntries(shownBlocksInside(doc))).toEqual(coreInside())
    expect([...shownBlocksInside(doc).keys()]).toEqual(['b3'])
  })

  // FR-COLLAB-034
  it('takes no id, type, or parent from a field, and reads no field of a block that is not shown', () => {
    const { doc } = page()
    const roots = pageBlockRoots(doc)
    doc.transact(() => {
      // A block that says it lies elsewhere lies where `map:parents` says.
      roots.blocks.set('e1', { id: 'e1', type: 'entry', parent: 'b3' })
      roots.order.push(['e1', 'e1'])
      roots.parents.set('e1', 'b2')
      // A field named as the label is no label (DR-0068 (d)): the label is
      // the entry's label in `text:labels`.
      roots.fields.set('e1|label', 'Not read')
      addEntryLabel(doc, 'e1', 'One')
      roots.fields.set('e1|id', 'other')
      roots.fields.set('e1|type', 'text')
      roots.fields.set('e1|parent', 'b4')
      // A key that names no field, or no block, is no field.
      roots.fields.set('e1|', 'nameless')
      roots.fields.set('|label', 'blockless')
      // A shared type is no field.
      roots.fields.set('e1|indent', new Y.Map())
      // Fields of a block the map holds but the order does not list.
      roots.blocks.set('hidden', { id: 'hidden', type: 'entry' })
      roots.parents.set('hidden', 'b2')
      roots.fields.set('hidden|label', 'Hidden')
    })

    // A missing declared field, and one holding a shared type, read as
    // their zero values (FR-COLLAB-040).
    expect(shownBlocksInsideBlock(doc, 'b2')).toEqual([
      {
        id: 'e1',
        type: 'entry',
        checked: false,
        label: 'One',
        indent: 0,
        parent: 'b2',
      },
    ])
  })

  // FR-COLLAB-040, FR-COLLAB-041, DR-0067
  it('reads each name from one source and a declared field of another type as its zero value', () => {
    const { doc } = page()
    const roots = pageBlockRoots(doc)
    doc.transact(() => {
      roots.blocks.set('e1', {
        id: 'e1',
        type: 'entry',
        // A copy of a declared field in the record is ignored.
        checked: true,
        label: 'from the record',
        note: 'mine',
      })
      roots.order.push(['e1'])
      roots.parents.set('e1', 'b2')
      roots.fields.set('e1|checked', 'yes')
      roots.fields.set('e1|label', 7)
      roots.fields.set('e1|indent', 1.5)
      // A field never supplies a name the record keeps or holds.
      roots.fields.set('e1|page', { $ref: 'p' })
      roots.fields.set('e1|value', 'hidden')
      roots.fields.set('e1|note', 'not mine')
      // Any other field is passed through.
      roots.fields.set('e1|color', 'red')
      roots.blocks.set('t1', { id: 't1', type: 'text', value: 'kept' })
      roots.order.push(['t1'])
      roots.parents.set('t1', 'b2')
      roots.fields.set('t1|value', 'hidden')
      roots.fields.set('t1|checked', true)
    })

    expect(shownBlocksInsideBlock(doc, 'b2')).toEqual([
      {
        id: 'e1',
        type: 'entry',
        checked: false,
        label: '',
        indent: 0,
        note: 'mine',
        color: 'red',
        parent: 'b2',
      },
      { id: 't1', type: 'text', value: 'kept', checked: true, parent: 'b2' },
    ])
  })

  // FR-COLLAB-026
  it('leaves at the top a block whose parent is gone, and opens a loop of parents', () => {
    const { doc } = page()
    const roots = pageBlockRoots(doc)
    doc.transact(() => {
      roots.blocks.set('e1', { id: 'e1', type: 'entry' })
      roots.blocks.set('e2', { id: 'e2', type: 'entry' })
      roots.order.push(['e1', 'e2'])
      roots.parents.set('e1', 'nowhere')
      // b3 and b4 lie inside each other: the loop opens at b3, the smaller id.
      roots.parents.set('b3', 'b4')
      roots.parents.set('b4', 'b3')
      roots.parents.set('e2', 'b4')
    })

    const inside = shownBlocksInside(doc)
    expect([...inside.keys()].sort()).toEqual(['b3', 'b4'])
    expect(inside.get('b3')?.map(({ id }) => id)).toEqual(['b4'])
    expect(inside.get('b4')?.map(({ id }) => id)).toEqual(['e2'])
  })

  // FR-SECTION-080
  it('hands out copies: changing one changes nothing stored', () => {
    const { doc, core } = page()
    core((document) => document.addBlocks(JSON.stringify([entry('e1', 'One')])))
    const [first] = shownBlocksInsideBlock(doc, 'b2')
    if (!first) throw new Error('no entry')
    first.label = 'Changed'
    first.checked = true
    expect(shownBlocksInsideBlock(doc, 'b2')[0]).toMatchObject({
      label: 'One',
      checked: false,
    })
    expect(pageBlockRoots(doc).blocks.get('e1')).toEqual({ id: 'e1', type: 'entry' })
  })

  // FR-COLLAB-080, FR-COLLAB-081, FR-SECTION-133
  it('reads table column and row blocks from map:fields identically to the WASM core', () => {
    const { doc, core, coreInside, wasm } = page()
    core((document) =>
      document.insertPageBlock(3, JSON.stringify({ id: 'tb1', type: 'table' })),
    )
    core((document) =>
      document.addBlocks(
        JSON.stringify([
          {
            block: { id: 'c1', type: 'column', name: 'Task', columnType: 'string' },
            parent: 'tb1',
          },
          {
            block: { id: 'c2', type: 'column', name: 'Done', columnType: 'boolean' },
            parent: 'tb1',
          },
          {
            block: {
              id: 'r1',
              type: 'row',
              c1: { type: 'string', value: 'Ship Stage 3' },
              c2: { type: 'boolean', value: true },
            },
            parent: 'tb1',
          },
        ]),
      ),
    )

    // Extra keys placed directly in a row record or column declared fields in
    // the record are ignored; map:fields is the single source of truth.
    const roots = pageBlockRoots(doc)
    doc.transact(() => {
      roots.blocks.set('r1', { id: 'r1', type: 'row', stray: 'ignored', c1: 'stale' })
      roots.blocks.set('c1', { id: 'c1', type: 'column', name: 'stale', columnType: 'integer' })
      roots.fields.set('r1|value', { type: 'string', value: 'allowed-on-row' })
    })

    const shown = shownBlocksInsideBlock(doc, 'tb1')
    expect(shown).toEqual([
      { id: 'c1', type: 'column', name: 'Task', columnType: 'string', parent: 'tb1' },
      { id: 'c2', type: 'column', name: 'Done', columnType: 'boolean', parent: 'tb1' },
      {
        id: 'r1',
        type: 'row',
        c1: { type: 'string', value: 'Ship Stage 3' },
        c2: { type: 'boolean', value: true },
        value: { type: 'string', value: 'allowed-on-row' },
        parent: 'tb1',
      },
    ])

    // Syncing a clean table from WASM matches parseSnapshot().inside verbatim.
    const fresh = page()
    fresh.core((document) =>
      document.insertPageBlock(3, JSON.stringify({ id: 'tb2', type: 'table' })),
    )
    fresh.core((document) =>
      document.addBlocks(
        JSON.stringify([
          {
            block: { id: 'c1', type: 'column', name: 'Name', columnType: 'string' },
            parent: 'tb2',
          },
          {
            block: { id: 'r1', type: 'row', c1: { type: 'string', value: 'Alpha' } },
            parent: 'tb2',
          },
        ]),
      ),
    )
    expect(Object.fromEntries(shownBlocksInside(fresh.doc))).toEqual(fresh.coreInside())
    expect(shownBlocksInsideBlock(fresh.doc, 'tb2')).toEqual(
      readBlocksInside(fresh.wasm, 'tb2'),
    )
    expect(readBlocksInside(wasm, 'tb1')).toHaveLength(3)
    expect(coreInside().tb1).toHaveLength(3)
  })

  // FR-COLLAB-085, FR-COLLAB-086, FR-COLLAB-087, FR-CANVAS-234
  it('reads canvas_object and canvas-hosted checklist/table blocks from map:fields identically to the WASM core', () => {
    const { doc, core, coreInside, wasm } = page()
    core((document) =>
      document.insertPageBlock(3, JSON.stringify({ id: 'cv1', type: 'canvas', height: 480 })),
    )
    core((document) =>
      document.addBlocks(
        JSON.stringify([
          {
            block: {
              id: 'o1',
              type: 'canvas_object',
              shape: { type: 'string', value: 'rectangle' },
              x: { type: 'float', value: 12 },
              text: { type: 'string', value: 'Plan' },
            },
            parent: 'cv1',
          },
          {
            block: {
              id: 'cl1',
              type: 'checklist',
              shape: { type: 'string', value: 'block' },
              x: { type: 'float', value: 80 },
              block: { type: 'checklist' },
            },
            parent: 'cv1',
          },
          {
            block: {
              id: 'tb1',
              type: 'table',
              shape: { type: 'string', value: 'block' },
              y: { type: 'float', value: 160 },
              block: { type: 'table' },
            },
            parent: 'cv1',
          },
        ]),
      ),
    )

    expect(Object.fromEntries(shownBlocksInside(doc))).toEqual(coreInside())
    expect(shownBlocksInsideBlock(doc, 'cv1')).toEqual(readBlocksInside(wasm, 'cv1'))

    // Rogue record fields on canvas_object / canvas-hosted checklist/table are ignored
    // identically by both JS and WASM readers.
    const roots = pageBlockRoots(doc)
    const beforeRogue = Y.encodeStateVector(doc)
    doc.transact(() => {
      roots.blocks.set('o1', { id: 'o1', type: 'canvas_object', stray: 'ignored', x: 999 })
      roots.blocks.set('cl1', { id: 'cl1', type: 'checklist', x: 999, block: 'rogue' })
    })
    wasm.applyUpdate(Y.encodeStateAsUpdate(doc, beforeRogue))
    expect(shownBlocksInsideBlock(doc, 'cv1')).toEqual(readBlocksInside(wasm, 'cv1'))
  })

  // DR-0099, FR-POLL-005, FR-COMMENT-004, FR-COLLAB-037
  it('reads poll_option and comment child blocks from map:fields identically to the WASM core, ignores rogue record keys, and follows cascade removal', () => {
    const { doc, core, coreInside, wasm } = page()
    core((document) =>
      document.insertPageBlock(
        3,
        JSON.stringify({ id: 'poll1', type: 'poll', poll: { question: 'Snack?' } }),
      ),
    )
    core((document) =>
      document.insertPageBlock(
        4,
        JSON.stringify({ id: 'cmts1', type: 'comments', comments: { title: 'Feedback' } }),
      ),
    )
    core((document) =>
      document.addBlocks(
        JSON.stringify([
          {
            block: {
              id: 'opt1',
              type: 'poll_option',
              label: 'Apples',
              'vote:u1': true,
              'vote:u2': true,
            },
            parent: 'poll1',
          },
          {
            block: {
              id: 'opt2',
              type: 'poll_option',
              label: 'Pretzels',
            },
            parent: 'poll1',
          },
          {
            block: {
              id: 'c1',
              type: 'comment',
              author: 'u1',
              body: 'Sounds good',
              createdAt: '2026-12-11T10:00:00Z',
              resolved: false,
            },
            parent: 'cmts1',
          },
        ]),
      ),
    )

    expect(Object.fromEntries(shownBlocksInside(doc))).toEqual(coreInside())
    expect(shownBlocksInsideBlock(doc, 'poll1')).toEqual(readBlocksInside(wasm, 'poll1'))
    expect(shownBlocksInsideBlock(doc, 'cmts1')).toEqual(readBlocksInside(wasm, 'cmts1'))

    // Rogue record keys on `poll_option` and `comment` are ignored identically
    // by JS and WASM, while `TYPE_RECORD_NAMES` being empty allows any field
    // name (even names from `APP_BLOCK_KEYS` like `value` or `link`) in `map:fields`.
    const roots = pageBlockRoots(doc)
    const beforeRogue = Y.encodeStateVector(doc)
    doc.transact(() => {
      roots.blocks.set('opt1', {
        id: 'opt1',
        type: 'poll_option',
        label: 'Stale',
        stray: 'ignored',
      })
      roots.blocks.set('c1', {
        id: 'c1',
        type: 'comment',
        body: 'Stale',
        stray: 'ignored',
      })
      roots.fields.set('opt1|value', 'allowed-on-poll-option')
      roots.fields.set('c1|link', 'allowed-on-comment')
    })
    wasm.applyUpdate(Y.encodeStateAsUpdate(doc, beforeRogue))

    expect(shownBlocksInsideBlock(doc, 'poll1')).toEqual(readBlocksInside(wasm, 'poll1'))
    expect(shownBlocksInsideBlock(doc, 'cmts1')).toEqual(readBlocksInside(wasm, 'cmts1'))
    expect(shownBlocksInsideBlock(doc, 'poll1')[0]).toEqual({
      id: 'opt1',
      type: 'poll_option',
      label: 'Apples',
      'vote:u1': true,
      'vote:u2': true,
      value: 'allowed-on-poll-option',
      parent: 'poll1',
    })
    expect(shownBlocksInsideBlock(doc, 'cmts1')[0]).toEqual({
      id: 'c1',
      type: 'comment',
      author: 'u1',
      body: 'Sounds good',
      createdAt: '2026-12-11T10:00:00Z',
      resolved: false,
      link: 'allowed-on-comment',
      parent: 'cmts1',
    })

    // Cascade removal clears both containers from `shownBlocksInside`.
    core((document) => document.removeBlockTrees(JSON.stringify(['poll1', 'cmts1'])))
    expect(Object.fromEntries(shownBlocksInside(doc))).toEqual(coreInside())
    expect(shownBlocksInsideBlock(doc, 'poll1')).toEqual([])
    expect(shownBlocksInsideBlock(doc, 'cmts1')).toEqual([])
  })

  // DR-0103, FR-COLLAB-091, FR-COLLAB-092, FR-MAP-033
  it('reads map_object child blocks from map:fields identically to the WASM core, ignores rogue record keys, and follows cascade removal', () => {
    const { doc, core, coreInside, wasm } = page()
    core((document) =>
      document.insertPageBlock(3, JSON.stringify({ id: 'm1', type: 'map', height: 460 })),
    )
    core((document) =>
      document.addBlocks(
        JSON.stringify([
          {
            block: {
              id: 'p1',
              type: 'map_object',
              kind: 'pin',
              coordinates: { lat: 52.3702, lng: 4.8952 },
              name: 'Amsterdam',
              icon: 'star',
              color: 'red',
            },
            parent: 'm1',
          },
          {
            block: {
              id: 'l1',
              type: 'map_object',
              kind: 'link',
              start: 'p1',
              end: 'p2',
              name: 'Rail',
              color: 'blue',
              stroke_style: 'dashed',
              arrow: 'both',
            },
            parent: 'm1',
          },
        ]),
      ),
    )

    expect(Object.fromEntries(shownBlocksInside(doc))).toEqual(coreInside())
    expect(shownBlocksInsideBlock(doc, 'm1')).toEqual(readBlocksInside(wasm, 'm1'))

    // Rogue keys written directly into the `map_object` record are ignored identically
    // by JS and WASM readers.
    const roots = pageBlockRoots(doc)
    const beforeRogue = Y.encodeStateVector(doc)
    doc.transact(() => {
      roots.blocks.set('p1', {
        id: 'p1',
        type: 'map_object',
        name: 'Rogue',
        stray: 'ignored',
      })
      roots.fields.set('p1|value', 'allowed-on-map-object')
    })
    wasm.applyUpdate(Y.encodeStateAsUpdate(doc, beforeRogue))

    expect(shownBlocksInsideBlock(doc, 'm1')).toEqual(readBlocksInside(wasm, 'm1'))
    expect(shownBlocksInsideBlock(doc, 'm1')[0]).toEqual({
      id: 'p1',
      type: 'map_object',
      kind: 'pin',
      coordinates: { lat: 52.3702, lng: 4.8952 },
      name: 'Amsterdam',
      icon: 'star',
      color: 'red',
      value: 'allowed-on-map-object',
      parent: 'm1',
    })

    core((document) => document.removeBlockTrees(JSON.stringify(['m1'])))
    expect(Object.fromEntries(shownBlocksInside(doc))).toEqual(coreInside())
    expect(shownBlocksInsideBlock(doc, 'm1')).toEqual([])
  })
})
