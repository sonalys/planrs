import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  initWasm,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  addPageBlocks,
  insertPageBlock,
  insertPageBlocks,
  movePageBlock,
  movePageBlocksAfter,
  observePageBlocks,
  PAGE_STRUCTURE_ORIGIN,
  type PageBlockRoots,
  pageBlockIndex,
  pageBlockRoots,
  pageBlockTypes,
  REMOTE_ORIGIN,
  removePageBlock,
  removePageBlockTrees,
  repairPageBlocks,
  setPageBlock,
  setPageBlocks,
  shownBlockParents,
  shownPageBlocks,
} from './pageBlocks'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import { entryLabelReader, LABELS_ROOT } from './entryLabels.svelte'
import { PAGE_BODY_ROOT, richTextRoot } from './pageBody'

/*
 * The page's block list is written through the JavaScript replica of the page
 * document and read through the WASM one. Both must hold the same list after
 * every operation, whichever of them made the change.
 */

const heading = { id: 'b1', type: 'heading', level: 2, value: 'Title' }
const checklist = { id: 'b2', type: 'checklist' }
const table = {
  id: 'b3',
  type: 'table',
  table: { columns: [{ id: 'c1', name: 'A' }], rows: [], cells: {} },
}
const text = { id: 'b4', type: 'text', value: '<p>tail</p>' }

/** A page as the app holds it: a WASM replica and a JavaScript one. */
function page(blocks: object[]) {
  const wasm = new WasmCrdtDocument()
  wasm.defineShape('page', JSON.stringify({ checklist: 'array' }))
  blocks.forEach((block, index) => {
    wasm.insertPageBlock(index, JSON.stringify(block))
  })
  const doc = new Y.Doc()
  Y.applyUpdate(doc, wasm.encodeState(), REMOTE_ORIGIN)
  const sent: Uint8Array[] = []
  // Whether each update changed anything outside rich text, as the WASM
  // replica reports it to the page.
  const structural: boolean[] = []
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE_ORIGIN) return
    structural.push(wasm.mergeTrustedUpdate(update))
    sent.push(update)
  })
  return {
    doc,
    wasm,
    sent,
    structural,
    write: (change: (roots: PageBlockRoots) => unknown) =>
      doc.transact(() => change(pageBlockRoots(doc)), PAGE_STRUCTURE_ORIGIN),
    ids: () => parseSnapshot(wasm).blocks?.map((block) => block.id),
    jsIds: () => shownPageBlocks(doc).map((block) => block.id),
  }
}

beforeAll(async () => {
  await initWasm()
})

describe('page blocks written through the JavaScript replica', () => {
  // NFR-RELIABILITY-028
  it('tells typing from a change of the block list', () => {
    const { doc, structural, write, ids } = page([heading, text])
    const paragraph = new Y.XmlElement(PARAGRAPH_NODE)
    doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)).insert(0, [paragraph])
    paragraph.insert(0, [new Y.XmlText('typed')])
    expect(structural).toEqual([false, false])

    write((roots) => movePageBlock(roots, 'b4', 0))
    expect(structural).toEqual([false, false, true])
    expect(ids()).toEqual(['b4', 'b1'])
  })

  it('reads the list the WASM replica wrote', () => {
    const { jsIds, ids } = page([heading, checklist, table, text])
    expect(jsIds()).toEqual(['b1', 'b2', 'b3', 'b4'])
    expect(ids()).toEqual(jsIds())
  })

  it('inserts, replaces, and removes a block as the WASM replica reads it', () => {
    const { write, ids, wasm } = page([heading, text])

    write((roots) => insertPageBlock(roots, table, 1))
    expect(ids()).toEqual(['b1', 'b3', 'b4'])
    expect(parseSnapshot(wasm).blocks?.[1]).toEqual(table)

    // Beyond the end: appended, as `insert_page_block` does.
    write((roots) => insertPageBlock(roots, checklist, 99))
    expect(ids()).toEqual(['b1', 'b3', 'b4', 'b2'])

    write((roots) => setPageBlock(roots, { ...heading, level: 3 }))
    expect(parseSnapshot(wasm).blocks?.[0]).toEqual({ ...heading, level: 3 })

    write((roots) => removePageBlock(roots, 'b3'))
    expect(ids()).toEqual(['b1', 'b4', 'b2'])

    write((roots) => setPageBlocks(roots, [text, heading]))
    expect(ids()).toEqual(['b4', 'b1'])
  })

  it('changes nothing for a block that is not on the page', () => {
    // FR-SECTION-113
    const { write, ids, sent } = page([heading])
    write((roots) => {
      expect(removePageBlock(roots, 'b4')).toBe(false)
      expect(setPageBlock(roots, text)).toBe(false)
      expect(insertPageBlock(roots, text, { after: 'b4' })).toBe(false)
      expect(movePageBlock(roots, 'b4', 0)).toBe(false)
      expect(movePageBlocksAfter(roots, ['b1'], 'b4')).toBe(false)
      expect(movePageBlocksAfter(roots, ['b4'], null)).toBe(false)
    })
    expect(() =>
      write((roots) => setPageBlock(roots, { type: 'text' })),
    ).toThrow('needs an id')
    expect(ids()).toEqual(['b1'])
    expect(sent).toEqual([])
  })

  it('sends several changes of one transaction as one update', () => {
    const { write, ids, sent } = page([heading, checklist, table, text])
    write((roots) => {
      removePageBlock(roots, 'b3')
      removePageBlock(roots, 'b2')
      insertPageBlock(roots, { id: 'n1', type: 'text', value: '' }, 0)
    })
    expect(sent).toHaveLength(1)
    expect(ids()).toEqual(['n1', 'b1', 'b4'])
  })

  it('keeps a block a collaborator added while this replica changed the list', () => {
    const local = page([heading, text])
    const remote = new Y.Doc()
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local.doc), REMOTE_ORIGIN)

    local.write((roots) => removePageBlock(roots, 'b1'))
    insertPageBlock(pageBlockRoots(remote), checklist, 2)
    const theirs = Y.encodeStateAsUpdate(remote)
    Y.applyUpdate(local.doc, theirs, REMOTE_ORIGIN)
    local.wasm.applyUpdate(theirs)

    expect(local.jsIds()).toEqual(['b4', 'b2'])
    expect(local.ids()).toEqual(local.jsIds())
  })

  it('stays equal to the WASM replica when that one writes', () => {
    const { doc, wasm, jsIds, ids } = page([heading, text])
    // What the app does for a write the WASM replica still makes: send it,
    // and apply it to the JavaScript replica as an update from elsewhere.
    const update = wasm.setSection(
      'checklist',
      JSON.stringify([{ $ref: 'e1' }]),
    )
    Y.applyUpdate(doc, update, REMOTE_ORIGIN)
    Y.applyUpdate(doc, wasm.removePageBlock(0), REMOTE_ORIGIN)

    expect(jsIds()).toEqual(['b4'])
    expect(ids()).toEqual(jsIds())
    expect(doc.getMap('map:sections').get('checklist')).toEqual([
      { $ref: 'e1' },
    ])
  })
})

/*
 * FR-SECTION-112: a block is shown once, from the first occurrence of its id
 * in the order list, the same on every replica. FR-SECTION-113: writes find
 * a block by its id. FR-SECTION-114: a move changes only the order list, one
 * removal and one insertion, and a structural write removes what readers
 * ignore.
 */
describe('page blocks changed by two people at once', () => {
  const textBlock = (id: string, value = id) => ({ id, type: 'text', value })

  /** Two replicas of a page that shows blocks `ids`, in step. */
  function pair(ids: string[]) {
    const a = new Y.Doc()
    setPageBlocks(
      pageBlockRoots(a),
      ids.map((id) => textBlock(id)),
    )
    const b = new Y.Doc()
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a), REMOTE_ORIGIN)
    return { a, b }
  }

  /** Exchange what each replica has that the other has not. */
  function sync(a: Y.Doc, b: Y.Doc) {
    const toB = Y.encodeStateAsUpdate(a, Y.encodeStateVector(b))
    const toA = Y.encodeStateAsUpdate(b, Y.encodeStateVector(a))
    Y.applyUpdate(b, toB, REMOTE_ORIGIN)
    Y.applyUpdate(a, toA, REMOTE_ORIGIN)
  }

  /** A structural write: the change, then the repair, in one transaction. */
  const write = (doc: Y.Doc, change: (roots: PageBlockRoots) => unknown) =>
    doc.transact(() => {
      const roots = pageBlockRoots(doc)
      change(roots)
      repairPageBlocks(roots)
    }, PAGE_STRUCTURE_ORIGIN)
  const shownIds = (doc: Y.Doc) => shownPageBlocks(doc).map(({ id }) => id)
  const order = (doc: Y.Doc) => pageBlockRoots(doc).order.toArray()

  it('keeps one value of a block two people changed at once', () => {
    // FR-SECTION-112: (a)
    const { a, b } = pair(['x', 'y', 'z'])
    write(a, (roots) => setPageBlock(roots, textBlock('y', 'A')))
    write(b, (roots) => setPageBlock(roots, textBlock('y', 'B')))
    sync(a, b)

    expect(order(a)).toEqual(['x', 'y', 'z'])
    expect(shownPageBlocks(b)).toEqual(shownPageBlocks(a))
    expect(['A', 'B']).toContain(shownPageBlocks(a)[1]?.value)
    expect(pageBlockRoots(a).blocks.size).toBe(3)
  })

  it('shows a block two people moved at once once, in the same place, until a structural write leaves one id', () => {
    // FR-SECTION-112: (b)
    const { a, b } = pair(['p', 'q', 'r', 's'])
    write(a, (roots) => movePageBlock(roots, 'p', 2))
    write(b, (roots) => movePageBlock(roots, 'p', 3))
    sync(a, b)

    expect(order(a).filter((id) => id === 'p')).toHaveLength(2)
    expect(order(b)).toEqual(order(a))
    const shown = shownIds(a)
    expect(shown).toHaveLength(4)
    expect(new Set(shown).size).toBe(4)
    expect(shownIds(b)).toEqual(shown)

    // FR-SECTION-114: the next structural write removes the ignored id.
    write(b, (roots) => insertPageBlock(roots, textBlock('n'), 0))
    sync(a, b)
    expect(order(a)).toEqual(['n', ...shown])
    expect(order(b)).toEqual(order(a))
  })

  it('keeps both a move of a block and a change of it made at once', () => {
    // FR-SECTION-114: (c)
    const { a, b } = pair(['p', 'q', 'r', 's'])
    write(a, (roots) => movePageBlock(roots, 'q', 3))
    write(b, (roots) => setPageBlock(roots, textBlock('q', 'Q2')))
    sync(a, b)

    expect(shownIds(a)).toEqual(['p', 'r', 's', 'q'])
    expect(shownPageBlocks(b)).toEqual(shownPageBlocks(a))
    expect(shownPageBlocks(a)[3]).toEqual(textBlock('q', 'Q2'))
  })

  it('duplicates no block when two people drag different blocks at once', () => {
    // FR-SECTION-114: (d)
    const { a, b } = pair(['p', 'q', 'r', 's'])
    write(a, (roots) => movePageBlocksAfter(roots, ['p'], 'r'))
    write(b, (roots) => movePageBlocksAfter(roots, ['s'], null))
    sync(a, b)

    expect(order(a)).toEqual(['s', 'q', 'r', 'p'])
    expect(order(b)).toEqual(order(a))
  })

  it('moves a group of blocks together after a block, or to the top', () => {
    // FR-SECTION-114
    const { a } = pair(['p', 'q', 'r', 's', 't'])
    write(a, (roots) => movePageBlocksAfter(roots, ['q', 's'], 't'))
    expect(order(a)).toEqual(['p', 'r', 't', 'q', 's'])
    write(a, (roots) => movePageBlocksAfter(roots, ['q', 's'], null))
    expect(order(a)).toEqual(['q', 's', 'p', 'r', 't'])
    write(a, (roots) => movePageBlocksAfter(roots, ['q', 't'], 'p'))
    expect(order(a)).toEqual(['s', 'p', 'q', 't', 'r'])
  })

  it('moves a block of a 200-block page with an update of a few dozen bytes', () => {
    // FR-SECTION-114: (e)
    const ids = Array.from({ length: 200 }, (_, index) => `block-${index}`)
    const { a } = pair(ids)
    const before = Y.encodeStateVector(a)
    const changes: { insert: number; delete: number }[] = []
    pageBlockRoots(a).order.observe((event) => {
      let insert = 0
      let removed = 0
      for (const step of event.changes.delta) {
        if (Array.isArray(step.insert)) insert += step.insert.length
        if (step.delete) removed += step.delete
      }
      changes.push({ insert, delete: removed })
    })
    let mapChanged = false
    pageBlockRoots(a).blocks.observe(() => {
      mapChanged = true
    })

    write(a, (roots) => movePageBlock(roots, 'block-10', 150))

    expect(pageBlockIndex(a, 'block-10')).toBe(150)
    expect(changes).toEqual([{ insert: 1, delete: 1 }])
    expect(mapChanged).toBe(false)
    expect(Y.encodeStateAsUpdate(a, before).byteLength).toBeLessThan(64)
  })

  it('keeps a block removed when another person changed it at once', () => {
    // FR-SECTION-112: (f)
    const { a, b } = pair(['p', 'q', 'r'])
    write(a, (roots) => removePageBlock(roots, 'q'))
    write(b, (roots) => setPageBlock(roots, textBlock('q', 'Q2')))
    sync(a, b)

    expect(shownIds(a)).toEqual(['p', 'r'])
    expect(shownIds(b)).toEqual(['p', 'r'])
  })

  it('skips an id the map does not hold, hides an entry the order does not list, and hands out copies', () => {
    // FR-SECTION-112
    const doc = new Y.Doc()
    const roots = pageBlockRoots(doc)
    roots.blocks.set('a', textBlock('a'))
    roots.blocks.set('hidden', textBlock('hidden'))
    roots.order.insert(0, ['missing', 'a'])

    const shown = shownPageBlocks(roots)
    expect(shown).toEqual([textBlock('a')])
    const [first] = shown
    if (first) first.value = 'changed'
    expect(roots.blocks.get('a')).toEqual(textBlock('a'))

    expect(repairPageBlocks(roots)).toBe(1)
    expect(roots.order.toArray()).toEqual(['a'])
    expect(roots.blocks.has('hidden')).toBe(true)
  })

  it('stores no undefined field and writes nothing for the same value', () => {
    const { a } = pair(['p'])
    const before = Y.encodeStateVector(a)
    write(a, (roots) =>
      setPageBlock(roots, { ...textBlock('p'), extra: undefined }),
    )
    expect(Y.encodeStateVector(a)).toEqual(before)
    expect(Object.keys(pageBlockRoots(a).blocks.get('p') ?? {})).toEqual([
      'id',
      'type',
      'value',
    ])
  })
})

/*
 * DR-0060: a checklist's entries are blocks inside the checklist block, each
 * with its fields in `map:fields`. The page's blocks are the ones at the top
 * (FR-COLLAB-036), and removing a block removes what lies inside it, where
 * each lay, and their fields (FR-COLLAB-037), the same on both replicas.
 */
describe('blocks inside a block', () => {
  const entry = (id: string, label: string, checked = false) => ({
    block: { id, type: 'entry', checked, label, indent: 0 },
    parent: 'b2',
  })

  /** A page with a heading, a checklist of two entries, and a text block. */
  function checklistPage() {
    const held = page([heading, checklist, text])
    const added = held.wasm.addBlocks(
      JSON.stringify([entry('e1', 'One'), entry('e2', 'Two', true)]),
    )
    Y.applyUpdate(held.doc, added, REMOTE_ORIGIN)
    const roots = () => pageBlockRoots(held.doc)
    return { ...held, roots }
  }

  it('reads the blocks at the top as the page, and the entries inside the checklist', () => {
    // FR-COLLAB-034, FR-COLLAB-035, FR-COLLAB-036
    const { wasm, ids, jsIds, roots } = checklistPage()
    expect(jsIds()).toEqual(['b1', 'b2', 'b4'])
    expect(ids()).toEqual(jsIds())
    expect(pageBlockIndex(roots(), 'e1')).toBe(-1)
    expect(roots().fields.get('e2|checked')).toBe(true)
    expect(roots().blocks.get('e2')).toEqual({ id: 'e2', type: 'entry' })
    expect(readBlocksInside(wasm, 'b2')).toEqual([
      {
        id: 'e1',
        type: 'entry',
        checked: false,
        label: 'One',
        indent: 0,
        parent: 'b2',
      },
      {
        id: 'e2',
        type: 'entry',
        checked: true,
        label: 'Two',
        indent: 0,
        parent: 'b2',
      },
    ])
    expect(readBlock(wasm, 'e1')?.parent).toBe('b2')
    expect(readBlock(wasm, 'missing')).toBeNull()
    expect(parseSnapshot(wasm).inside?.b2?.map(({ id }) => id)).toEqual([
      'e1',
      'e2',
    ])
  })

  it('moves and inserts page blocks by their place among the blocks at the top', () => {
    // FR-COLLAB-036
    const { write, ids, jsIds, wasm, roots } = checklistPage()
    write((current) => movePageBlock(current, 'b4', 1))
    expect(jsIds()).toEqual(['b1', 'b4', 'b2'])
    expect(ids()).toEqual(jsIds())
    write((current) => insertPageBlock(current, table, 3))
    expect(ids()).toEqual(['b1', 'b4', 'b2', 'b3'])
    expect(readBlocksInside(wasm, 'b2').map(({ id }) => id)).toEqual([
      'e1',
      'e2',
    ])

    // A block written at the top no longer lies where it lay.
    write((current) => {
      current.parents.set('b3', 'b2')
      insertPageBlock(current, { ...table }, 0)
    })
    expect(roots().parents.has('b3')).toBe(false)
  })

  it('removes a checklist with its entries, where they lay, and their fields in one update', () => {
    // FR-COLLAB-037
    const { write, sent, structural, ids, wasm, roots } = checklistPage()
    write((current) => expect(removePageBlock(current, 'b2')).toBe(true))
    expect(sent).toHaveLength(1)
    expect(structural).toEqual([true])
    expect(ids()).toEqual(['b1', 'b4'])
    expect(roots().order.toArray()).toEqual(['b1', 'b4'])
    expect([...roots().blocks.keys()].toSorted()).toEqual(['b1', 'b4'])
    expect(roots().parents.size).toBe(0)
    expect(roots().fields.size).toBe(0)
    expect(readBlock(wasm, 'e1')).toBeNull()
    expect(readBlocksInside(wasm, 'b2')).toEqual([])
  })

  it('removes several trees at once and counts the blocks removed', () => {
    // FR-COLLAB-037
    const { write, ids, roots } = checklistPage()
    write((current) =>
      expect(removePageBlockTrees(current, ['b2', 'b4', 'gone'])).toBe(4),
    )
    expect(ids()).toEqual(['b1'])
    expect(roots().fields.size).toBe(0)
  })

  it('brings a removed checklist back with its entries and their fields on undo', () => {
    // FR-COLLAB-037: the editor's history tracks every root a removal writes.
    const { doc, write, ids, wasm } = checklistPage()
    // The page's history holds the labels root too (DR-0068 5d-1).
    const undo = new Y.UndoManager(
      [...pageBlockTypes(doc), doc.getXmlFragment(LABELS_ROOT)],
      { trackedOrigins: new Set([PAGE_STRUCTURE_ORIGIN]) },
    )
    write((current) => removePageBlock(current, 'b2'))
    expect(ids()).toEqual(['b1', 'b4'])
    undo.undo()
    expect(ids()).toEqual(['b1', 'b2', 'b4'])
    expect(readBlocksInside(wasm, 'b2').map(({ label }) => label)).toEqual([
      'One',
      'Two',
    ])
  })

  it('adds entries with where they lie, their places, and their fields in the editor transaction, as the core reads them', () => {
    // FR-CHECK-070, FR-COLLAB-033, FR-COLLAB-035: one transaction of the
    // JavaScript replica, so the editor's history holds it as one step.
    const { doc, write, sent, structural, wasm, roots, jsIds } = checklistPage()
    const undo = new Y.UndoManager(pageBlockTypes(doc), {
      trackedOrigins: new Set([PAGE_STRUCTURE_ORIGIN]),
    })
    write((current) =>
      expect(
        addPageBlocks(current, [
          {
            block: { id: 'e3', type: 'entry', checked: true, label: '<p>Three</p>', indent: 1 },
            parent: 'b2',
            before: 'e2',
          },
          {
            block: { id: 'e4', type: 'entry', checked: false, label: 'Four', parent: 'b9' },
            parent: 'b2',
          },
          // Its parent is not shown, nor added before it: left out.
          { block: { id: 'e5', type: 'entry', label: 'Five' }, parent: 'gone' },
        ]),
      ).toBe(2),
    )
    expect(sent).toHaveLength(1)
    expect(structural).toEqual([true])
    expect(jsIds()).toEqual(['b1', 'b2', 'b4'])
    expect(roots().blocks.get('e3')).toEqual({ id: 'e3', type: 'entry' })
    // Its label lies in `text:labels`, as plain text, and in no field
    // (DR-0068 (d), FR-CHECK-085).
    expect(roots().fields.has('e3|label')).toBe(false)
    expect(entryLabelReader(doc)('e3')).toBe('<p>Three</p>')
    expect(roots().parents.get('e4')).toBe('b2')
    expect(readBlocksInside(wasm, 'b2')).toEqual([
      { id: 'e1', type: 'entry', checked: false, label: 'One', indent: 0, parent: 'b2' },
      { id: 'e3', type: 'entry', checked: true, label: '<p>Three</p>', indent: 1, parent: 'b2' },
      { id: 'e2', type: 'entry', checked: true, label: 'Two', indent: 0, parent: 'b2' },
      // FR-COLLAB-040: a missing declared field reads as its zero value.
      { id: 'e4', type: 'entry', checked: false, label: 'Four', indent: 0, parent: 'b2' },
    ])

    // A block the document shows is changed in its place; a null field goes.
    write((current) =>
      addPageBlocks(current, [
        { block: { id: 'e3', type: 'entry', indent: null }, parent: 'b2', before: 'e1' },
      ]),
    )
    expect(readBlocksInside(wasm, 'b2').map(({ id }) => id)).toEqual([
      'e1',
      'e3',
      'e2',
      'e4',
    ])
    expect(readBlock(wasm, 'e3')).toEqual({
      id: 'e3',
      type: 'entry',
      checked: true,
      label: '<p>Three</p>',
      indent: 0,
      parent: 'b2',
    })

    // The editor's undo takes the steps back, fields and places included.
    while (undo.canUndo()) undo.undo()
    expect(readBlocksInside(wasm, 'b2').map(({ id }) => id)).toEqual(['e1', 'e2'])
    expect(roots().fields.has('e3|label')).toBe(false)
  })

  it('puts a removed entry back whole at the place asked for', () => {
    // FR-CHECK-069, FR-CHECK-070: a place the order kept for the gone block
    // is not its.
    const { write, wasm, roots } = checklistPage()
    write((current) => {
      removePageBlockTrees(current, ['e1'])
      current.order.push(['e1'])
    })
    write((current) =>
      addPageBlocks(current, [
        { block: { id: 'e1', type: 'entry', label: 'Again' }, parent: 'b2', before: 'e2' },
      ]),
    )
    expect(roots().order.toArray().filter((id) => id === 'e1')).toHaveLength(1)
    expect(readBlocksInside(wasm, 'b2').map(({ id, label }) => [id, label])).toEqual([
      ['e1', 'Again'],
      ['e2', 'Two'],
    ])
  })

  it('keeps what lies inside a listed block, with its fields and order, when the page blocks are set', () => {
    // FR-COLLAB-036
    const { write, ids, wasm, roots } = checklistPage()
    write((current) => {
      current.fields.set('gone|label', 'left behind')
      setPageBlocks(current, [text, checklist])
    })
    expect(ids()).toEqual(['b4', 'b2'])
    expect(readBlocksInside(wasm, 'b2').map(({ id }) => id)).toEqual([
      'e1',
      'e2',
    ])
    expect(roots().fields.get('e2|checked')).toBe(true)
    expect(roots().fields.has('gone|label')).toBe(false)
    expect(roots().blocks.has('b1')).toBe(false)

    // A block left out goes with what lies inside it.
    write((current) => setPageBlocks(current, [text]))
    expect(ids()).toEqual(['b4'])
    expect([...roots().blocks.keys()]).toEqual(['b4'])
    expect(roots().parents.size).toBe(0)
    expect(roots().fields.size).toBe(0)
  })

  it('shows at the top what lies inside a block that is gone, and opens a loop of parents as the core does', () => {
    // FR-COLLAB-026
    const { write, ids, jsIds, roots } = checklistPage()
    write((current) => {
      current.parents.set('b1', 'b4')
      current.parents.set('b4', 'b1')
      current.parents.set('e1', 'nowhere')
    })
    expect(jsIds()).toEqual(['b1', 'b2', 'e1'])
    expect(ids()).toEqual(jsIds())
    expect(
      shownBlockParents(roots().parents, new Set(['b1', 'b4', 'b2', 'e1'])),
    ).toEqual(new Map([['b4', 'b1']]))
  })
})

/*
 * DR-0067: a page block is written as what changed from the block as the
 * page showed it. A name the app does not know, and a value shown as its
 * zero value and not edited, stay as stored.
 */
describe('a page block written over a block the app does not wholly read', () => {
  function stored(blocks: Array<Record<string, unknown>>) {
    const doc = new Y.Doc()
    const roots = pageBlockRoots(doc)
    for (const block of blocks) roots.blocks.set(block.id as string, block as never)
    roots.order.insert(0, blocks.map((block) => block.id as string))
    return roots
  }

  // FR-SECTION-120
  it('keeps names the app does not own and values it showed as zero values', () => {
    const roots = stored([
      {
        id: 'h',
        type: 'heading',
        level: 'big',
        value: 'Title',
        color: { hue: 3 },
        image: 7,
      },
    ])
    // The page shows level 2 and no image; the writer changes the text only.
    expect(
      setPageBlock(roots, { id: 'h', type: 'heading', value: 'New title' }),
    ).toBe(true)
    expect(roots.blocks.get('h')).toEqual({
      id: 'h',
      type: 'heading',
      level: 'big',
      value: 'New title',
      color: { hue: 3 },
      image: 7,
    })
    // An edited name is stored with the right type.
    setPageBlock(roots, { id: 'h', type: 'heading', value: 'New title', level: 3 })
    expect(roots.blocks.get('h')).toMatchObject({ level: 3, color: { hue: 3 } })
  })

  it('writes only what differs from the block the page showed, keeping another writer\'s change', () => {
    const roots = stored([
      { id: 'v', type: 'view', draft: true, view: { $ref: 'p1', block: 'b' } },
    ])
    const shown = { id: 'v', type: 'view', draft: true, view: { $ref: 'p1', block: 'b' } }
    // Someone else points the view elsewhere meanwhile.
    roots.blocks.set('v', { id: 'v', type: 'view', draft: true, view: { $ref: 'p2', block: 'c' } })
    // This writer only takes the draft away.
    setPageBlock(roots, { id: 'v', type: 'view', view: shown.view }, shown)
    expect(roots.blocks.get('v')).toEqual({
      id: 'v',
      type: 'view',
      view: { $ref: 'p2', block: 'c' },
    })
  })

  // FR-COLLAB-042
  it('drops the fields the old type declared when a write changes the type', () => {
    const roots = stored([{ id: 'e', type: 'entry' }])
    roots.fields.set('e|checked', true)
    roots.fields.set('e|label', 'x')
    roots.fields.set('e|custom', 1)
    setPageBlock(roots, { id: 'e', type: 'view' })
    expect(roots.blocks.get('e')).toEqual({ id: 'e', type: 'view' })
    expect([...roots.fields.keys()]).toEqual(['e|custom'])
  })

  it('merges a listed block the map holds when the page blocks are set', () => {
    const roots = stored([{ id: 't', type: 'text', value: 5, extra: 'kept' }])
    setPageBlocks(roots, [
      { id: 't', type: 'text', value: '' },
      { id: 'n', type: 'text', value: 'new' },
    ])
    expect(roots.blocks.get('t')).toEqual({ id: 't', type: 'text', value: 5, extra: 'kept' })
    expect(roots.blocks.get('n')).toEqual({ id: 'n', type: 'text', value: 'new' })
  })

  it('skips a record that is no object or whose id is not its key', () => {
    const doc = new Y.Doc()
    const roots = pageBlockRoots(doc)
    roots.blocks.set('a', { id: 'a', type: 'text', value: '' })
    roots.blocks.set('s', 'not a block' as never)
    roots.blocks.set('m', { id: 'other', type: 'text', value: '' })
    roots.blocks.set('l', [1, 2] as never)
    roots.order.insert(0, ['s', 'a', 'm', 'l'])
    expect(shownPageBlocks(roots).map((block) => block.id)).toEqual(['a'])
    expect(pageBlockIndex(roots, 'm')).toBe(-1)
  })
})

// DR-0067: Yjs stores a plain value by what its `constructor` is, so the app
// cannot write a record whose own top-level name is `constructor`; another
// writer (the core) can. The app's write of such a block still succeeds.
describe('a block whose record holds a name the app cannot write', () => {
  it('writes the block, leaving that one name out and keeping every other', () => {
    const { doc, wasm, write } = page([heading])
    wasm.insertPageBlock(
      1,
      JSON.stringify({ id: 'c1', type: 'text', value: 'peer', constructor: 'peer', extra: { constructor: 'deep' } }),
    )
    Y.applyUpdate(doc, wasm.encodeState(), REMOTE_ORIGIN)
    const roots = pageBlockRoots(doc)
    expect(Object.hasOwn(roots.blocks.get('c1') ?? {}, 'constructor')).toBe(true)

    // A write that changes nothing writes nothing, so the name stays.
    write((roots) => setPageBlock(roots, { id: 'c1', type: 'text', value: 'peer' }))
    expect(roots.blocks.get('c1')?.constructor).toBe('peer')

    expect(() =>
      write((roots) => setPageBlock(roots, { id: 'c1', type: 'text', value: 'mine' })),
    ).not.toThrow()
    expect(roots.blocks.get('c1')).toEqual({
      id: 'c1',
      type: 'text',
      value: 'mine',
      extra: { constructor: 'deep' },
    })
    expect(parseSnapshot(wasm).blocks?.[1]).toMatchObject({ id: 'c1', value: 'mine' })

    // A block the app puts back with such a name is written without it.
    expect(() =>
      write((roots) => {
        setPageBlocks(roots, [heading, { id: 'c1', type: 'text', value: 'again', constructor: 'x' }])
        insertPageBlock(roots, { id: 'c2', type: 'text', value: '', constructor: 'x' }, 0)
        addPageBlocks(roots, [{ block: { id: 'c3', type: 'text', value: '', constructor: 'x' } }])
      }),
    ).not.toThrow()
    expect(roots.blocks.get('c2')).toEqual({ id: 'c2', type: 'text', value: '' })
    expect(roots.blocks.get('c3')).toEqual({ id: 'c3', type: 'text', value: '' })
  })
})

describe('table column and row blocks written through the JavaScript replica', () => {
  // FR-COLLAB-080, FR-COLLAB-081, FR-COLLAB-083
  it('stores column/row fields in map:fields, drops stale row fields on retype, and cleans sibling row cells on column removal', () => {
    const { doc, wasm, write } = page([{ id: 'tb1', type: 'table' }])
    write((roots) =>
      addPageBlocks(roots, [
        {
          parent: 'tb1',
          block: { id: 'col1', type: 'column', name: 'Title', columnType: 'string' },
        },
        {
          parent: 'tb1',
          block: { id: 'col2', type: 'column', name: 'Count', columnType: 'integer' },
        },
        {
          parent: 'tb1',
          block: {
            id: 'row1',
            type: 'row',
            col1: { type: 'string', value: 'First' },
            col2: { type: 'integer', value: 42 },
          },
        },
      ]),
    )
    const roots = pageBlockRoots(doc)
    // Records hold only id + type; all fields live in map:fields.
    expect(roots.blocks.get('col1')).toEqual({ id: 'col1', type: 'column' })
    expect(roots.blocks.get('row1')).toEqual({ id: 'row1', type: 'row' })
    expect(roots.fields.get('col1|name')).toBe('Title')
    expect(roots.fields.get('col1|columnType')).toBe('string')
    expect(roots.fields.get('row1|col1')).toEqual({ type: 'string', value: 'First' })
    expect(roots.fields.get('row1|col2')).toEqual({ type: 'integer', value: 42 })
    expect(readBlocksInside(wasm, 'tb1')).toEqual([
      { id: 'col1', type: 'column', name: 'Title', columnType: 'string', parent: 'tb1' },
      { id: 'col2', type: 'column', name: 'Count', columnType: 'integer', parent: 'tb1' },
      {
        id: 'row1',
        type: 'row',
        col1: { type: 'string', value: 'First' },
        col2: { type: 'integer', value: 42 },
        parent: 'tb1',
      },
    ])

    // FR-COLLAB-083: removing col2 while tb1 remains cleans row1|col2 in the
    // same transaction, matching WASM's `remove_in`.
    write((r) => removePageBlockTrees(r, ['col2']))
    expect(roots.fields.has('row1|col2')).toBe(false)
    expect(roots.fields.get('row1|col1')).toEqual({ type: 'string', value: 'First' })
    expect(readBlock(wasm, 'row1')).toEqual({
      id: 'row1',
      type: 'row',
      col1: { type: 'string', value: 'First' },
      parent: 'tb1',
    })

    // Retyping row1 to text drops its old row cell fields.
    write((r) =>
      addPageBlocks(r, [{ parent: 'tb1', block: { id: 'row1', type: 'text', value: 'hi' } }]),
    )
    expect(roots.fields.has('row1|col1')).toBe(false)
  })

  // FR-CHECK-085, FR-CHECK-080, FR-CHECK-099
  it('writes formatted NewPageBlock.label into text:labels, ensures an empty label doc, and drops the label on retype', () => {
    const rich = '<rich-text v="1"><p>Buy <b>milk</b></p></rich-text>'
    const updatedRich = '<rich-text v="1"><p><i>Oat</i> milk</p></rich-text>'
    const { doc, wasm, write } = page([{ id: 'cl1', type: 'checklist' }])

    write((r) =>
      addPageBlocks(r, [
        {
          parent: 'cl1',
          block: { id: 'e1', type: 'entry', checked: false, label: 'Buy milk' },
          label: rich,
        },
        {
          parent: 'cl1',
          block: { id: 'e2', type: 'entry', checked: true, label: 'Bread' },
        },
      ]),
    )

    const reader = entryLabelReader(doc)
    expect(reader('e1')).toBe('Buy milk')
    expect(readLabelRichText(wasm, 'e1')).toBe(rich)
    expect(reader('e2')).toBe('Bread')
    expect(readLabelRichText(wasm, 'e2')).toBe('<rich-text v="1"><p>Bread</p></rich-text>')

    // Adding with another rich label overwrites the entry's label in text:labels.
    write((r) =>
      addPageBlocks(r, [
        {
          parent: 'cl1',
          block: { id: 'e1', type: 'entry', checked: false, label: 'Oat milk' },
          label: updatedRich,
        },
      ]),
    )
    expect(readLabelRichText(wasm, 'e1')).toBe(updatedRich)

    // Retyping an entry to a non-entry drops its entry fields and its label.
    write((r) =>
      addPageBlocks(r, [
        { parent: 'cl1', block: { id: 'e1', type: 'text', value: 'Note' } },
      ]),
    )
    expect(readLabelRichText(wasm, 'e1')).toBeUndefined()
    expect(pageBlockRoots(doc).fields.has('e1|checked')).toBe(false)
  })

  // FR-COLLAB-085, FR-COLLAB-086, FR-COLLAB-087: JS pageBlocks routes canvas
  // height, canvas_object fields, and canvas-hosted checklist/table fields
  // through map:fields identically to the Rust core and drops them on retype.
  it('routes canvas height, canvas_object fields, and canvas-hosted checklist/table fields through map:fields', () => {
    const { doc, wasm, write } = page([{ id: 'cv1', type: 'canvas', height: 520 }])
    const roots = pageBlockRoots(doc)
    expect(roots.blocks.get('cv1')).toEqual({ id: 'cv1', type: 'canvas' })
    expect(roots.fields.get('cv1|height')).toBe(520)
    expect(shownPageBlocks(doc)).toEqual([{ id: 'cv1', type: 'canvas', height: 520 }])
    expect(readBlock(wasm, 'cv1')).toEqual({ id: 'cv1', type: 'canvas', height: 520 })

    write((r) =>
      addPageBlocks(r, [
        {
          parent: 'cv1',
          block: {
            id: 'obj1',
            type: 'canvas_object',
            shape: { type: 'string', value: 'rectangle' },
            x: { type: 'float', value: 40 },
          },
        },
        {
          parent: 'cv1',
          block: {
            id: 'cl1',
            type: 'checklist',
            shape: { type: 'string', value: 'block' },
            x: { type: 'float', value: 120 },
            block: { type: 'checklist' },
          },
        },
        {
          parent: 'cv1',
          block: {
            id: 'tb1',
            type: 'table',
            shape: { type: 'string', value: 'block' },
            y: { type: 'float', value: 200 },
            block: { type: 'table' },
          },
        },
      ]),
    )

    expect(roots.blocks.get('obj1')).toEqual({ id: 'obj1', type: 'canvas_object' })
    expect(roots.fields.get('obj1|x')).toEqual({ type: 'float', value: 40 })
    expect(roots.blocks.get('cl1')).toEqual({ id: 'cl1', type: 'checklist' })
    expect(roots.fields.get('cl1|x')).toEqual({ type: 'float', value: 120 })
    expect(roots.blocks.get('tb1')).toEqual({ id: 'tb1', type: 'table' })
    expect(roots.fields.get('tb1|y')).toEqual({ type: 'float', value: 200 })
    expect(readBlock(wasm, 'obj1')).toEqual({
      id: 'obj1',
      type: 'canvas_object',
      shape: { type: 'string', value: 'rectangle' },
      x: { type: 'float', value: 40 },
      parent: 'cv1',
    })
    expect(readBlock(wasm, 'cl1')).toEqual({
      id: 'cl1',
      type: 'checklist',
      shape: { type: 'string', value: 'block' },
      x: { type: 'float', value: 120 },
      block: { type: 'checklist' },
      parent: 'cv1',
    })
    expect(readBlock(wasm, 'tb1')).toEqual({
      id: 'tb1',
      type: 'table',
      shape: { type: 'string', value: 'block' },
      y: { type: 'float', value: 200 },
      block: { type: 'table' },
      parent: 'cv1',
    })

    // Retyping drops routed fields.
    write((r) =>
      addPageBlocks(r, [
        { parent: 'cv1', block: { id: 'obj1', type: 'text', value: 'gone' } },
        { parent: 'cv1', block: { id: 'cl1', type: 'text', value: 'gone' } },
      ]),
    )
    expect(roots.fields.has('obj1|x')).toBe(false)
    expect(roots.fields.has('cl1|x')).toBe(false)

    // setPageBlock / insertPageBlocks / setPageBlocks strip `parent` on
    // `canvas_object` and route `entry.label` solely into `text:labels`.
    write((r) =>
      insertPageBlocks(
        r,
        [
          {
            id: 'top-obj',
            type: 'canvas_object',
            parent: 'cv1',
            label: 'old',
            x: { type: 'float', value: 12 },
          },
        ],
        0,
      ),
    )
    expect(roots.fields.has('top-obj|parent')).toBe(false)
    expect(roots.fields.get('top-obj|x')).toEqual({ type: 'float', value: 12 })

    write((r) => setPageBlock(r, { id: 'top-obj', type: 'entry', label: 'Task' }))
    expect(roots.fields.has('top-obj|label')).toBe(false)
    expect(roots.fields.has('top-obj|x')).toBe(false)
    expect(readLabelRichText(wasm, 'top-obj')).toBe(
      '<rich-text v="1"><p>Task</p></rich-text>',
    )
  })
})

describe('poll_option and comment child blocks written through the JavaScript replica', () => {
  // DR-0099, FR-POLL-005, FR-COMMENT-004
  it('routes poll_option and comment fields through map:fields, merges concurrent edits, and drops fields on retype', () => {
    const poll = { id: 'poll1', type: 'poll', poll: { question: 'Lunch?', multiple: true } }
    const comments = { id: 'cmts1', type: 'comments', comments: { title: 'Notes' } }
    const local = page([poll, comments])

    local.write((r) =>
      addPageBlocks(r, [
        {
          parent: 'poll1',
          block: { id: 'opt1', type: 'poll_option', label: 'Tacos' },
        },
        {
          parent: 'poll1',
          block: { id: 'opt2', type: 'poll_option', label: 'Ramen' },
        },
        {
          parent: 'cmts1',
          block: {
            id: 'c1',
            type: 'comment',
            author: 'u-alice',
            body: 'Initial note',
            createdAt: '2026-12-11T10:00:00Z',
          },
        },
      ]),
    )

    const roots = pageBlockRoots(local.doc)
    // Records store only id + type; all other fields live in map:fields (never text:labels).
    expect(roots.blocks.get('opt1')).toEqual({ id: 'opt1', type: 'poll_option' })
    expect(roots.fields.get('opt1|label')).toBe('Tacos')
    expect(readLabelRichText(local.wasm, 'opt1')).toBeUndefined()
    expect(roots.blocks.get('c1')).toEqual({ id: 'c1', type: 'comment' })
    expect(roots.fields.get('c1|author')).toBe('u-alice')
    expect(roots.fields.get('c1|body')).toBe('Initial note')
    expect(readBlocksInside(local.wasm, 'poll1')).toEqual([
      { id: 'opt1', type: 'poll_option', label: 'Tacos', parent: 'poll1' },
      { id: 'opt2', type: 'poll_option', label: 'Ramen', parent: 'poll1' },
    ])
    expect(readBlocksInside(local.wasm, 'cmts1')).toEqual([
      {
        id: 'c1',
        type: 'comment',
        author: 'u-alice',
        body: 'Initial note',
        createdAt: '2026-12-11T10:00:00Z',
        parent: 'cmts1',
      },
    ])

    // Fork a second replica (JS Y.Doc + WASM) from the synced state.
    const peerDoc = new Y.Doc()
    Y.applyUpdate(peerDoc, Y.encodeStateAsUpdate(local.doc), REMOTE_ORIGIN)
    const peerWasm = new WasmCrdtDocument()
    peerWasm.applyUpdate(local.wasm.encodeState())

    const localBefore = Y.encodeStateVector(local.doc)
    const peerBefore = Y.encodeStateVector(peerDoc)

    // Local replica votes as userA, edits c1 body, and adds comment c2.
    local.write((r) => {
      r.fields.set('opt1|vote:userA', true)
      r.fields.set('c1|body', 'Initial note (edited)')
      r.fields.set('c1|editedAt', '2026-12-11T10:05:00Z')
      addPageBlocks(r, [
        {
          parent: 'cmts1',
          block: {
            id: 'c2',
            type: 'comment',
            author: 'u-bob',
            body: 'From local',
            createdAt: '2026-12-11T10:01:00Z',
          },
        },
      ])
    })

    // Peer replica votes as userB, renames opt1, resolves c1, and adds comment c3.
    peerDoc.transact(() => {
      const peerRoots = pageBlockRoots(peerDoc)
      peerRoots.fields.set('opt1|vote:userB', true)
      peerRoots.fields.set('opt1|label', 'Street Tacos')
      peerRoots.fields.set('c1|resolved', true)
      addPageBlocks(peerRoots, [
        {
          parent: 'cmts1',
          block: {
            id: 'c3',
            type: 'comment',
            author: 'u-carol',
            body: 'From peer',
            createdAt: '2026-12-11T10:02:00Z',
          },
        },
      ])
    }, PAGE_STRUCTURE_ORIGIN)

    // Exchange updates between JS docs and WASM replicas.
    const fromLocal = Y.encodeStateAsUpdate(local.doc, localBefore)
    const fromPeer = Y.encodeStateAsUpdate(peerDoc, peerBefore)
    Y.applyUpdate(local.doc, fromPeer, REMOTE_ORIGIN)
    local.wasm.applyUpdate(fromPeer)
    Y.applyUpdate(peerDoc, fromLocal, REMOTE_ORIGIN)
    peerWasm.applyUpdate(fromPeer)
    peerWasm.applyUpdate(fromLocal)

    expect(readBlocksInside(local.wasm, 'poll1')).toEqual(
      readBlocksInside(peerWasm, 'poll1'),
    )
    expect(readBlock(local.wasm, 'opt1')).toEqual({
      id: 'opt1',
      type: 'poll_option',
      label: 'Street Tacos',
      'vote:userA': true,
      'vote:userB': true,
      parent: 'poll1',
    })
    expect(readBlocksInside(local.wasm, 'cmts1')).toEqual(
      readBlocksInside(peerWasm, 'cmts1'),
    )
    expect(
      readBlocksInside(local.wasm, 'cmts1')
        .map(({ id }) => id)
        .toSorted(),
    ).toEqual(['c1', 'c2', 'c3'])
    expect(readBlock(local.wasm, 'c1')).toEqual({
      id: 'c1',
      type: 'comment',
      author: 'u-alice',
      body: 'Initial note (edited)',
      createdAt: '2026-12-11T10:00:00Z',
      editedAt: '2026-12-11T10:05:00Z',
      resolved: true,
      parent: 'cmts1',
    })

    // Retyping poll_option and comment drops all old map:fields entries.
    local.write((r) =>
      addPageBlocks(r, [
        { parent: 'poll1', block: { id: 'opt1', type: 'text', value: 'Plain' } },
        { parent: 'cmts1', block: { id: 'c1', type: 'text', value: 'Archived' } },
      ]),
    )
    expect([...roots.fields.keys()].filter((k) => k.startsWith('opt1|'))).toEqual([])
    expect([...roots.fields.keys()].filter((k) => k.startsWith('c1|'))).toEqual([])
    expect(readBlock(local.wasm, 'opt1')).toEqual({
      id: 'opt1',
      type: 'text',
      value: 'Plain',
      parent: 'poll1',
    })
    expect(readBlock(local.wasm, 'c1')).toEqual({
      id: 'c1',
      type: 'text',
      value: 'Archived',
      parent: 'cmts1',
    })
  })

  // DR-0099, FR-COLLAB-037, FR-POLL-005, FR-COMMENT-004
  it('cascades removal of poll and comments blocks to all child blocks and their map:fields entries in one update', () => {
    const poll = { id: 'poll1', type: 'poll', poll: { question: 'Ship?' } }
    const comments = { id: 'cmts1', type: 'comments', comments: { title: 'Thread' } }
    const { doc, wasm, write, sent, ids } = page([text, poll, comments])
    const roots = pageBlockRoots(doc)

    write((r) =>
      addPageBlocks(r, [
        {
          parent: 'poll1',
          block: { id: 'opt1', type: 'poll_option', label: 'Yes', 'vote:u1': true },
        },
        {
          parent: 'poll1',
          block: { id: 'opt2', type: 'poll_option', label: 'No', 'vote:u2': true },
        },
        {
          parent: 'cmts1',
          block: {
            id: 'c1',
            type: 'comment',
            author: 'u1',
            body: 'Ready',
            createdAt: '2026-12-11T10:00:00Z',
          },
        },
      ]),
    )
    const beforeRemove = sent.length

    write((r) => expect(removePageBlockTrees(r, ['poll1'])).toBe(3))
    expect(sent.length - beforeRemove).toBe(1)
    expect(ids()).toEqual(['b4', 'cmts1'])
    expect(readBlocksInside(wasm, 'poll1')).toEqual([])
    expect(readBlock(wasm, 'opt1')).toBeNull()
    expect(
      [...roots.fields.keys()].filter((k) => k.startsWith('opt1|') || k.startsWith('opt2|')),
    ).toEqual([])
    expect(readBlocksInside(wasm, 'cmts1').map(({ id }) => id)).toEqual(['c1'])

    write((r) => expect(removePageBlock(r, 'cmts1')).toBe(true))
    expect(ids()).toEqual(['b4'])
    expect(roots.blocks.size).toBe(1)
    expect(roots.parents.size).toBe(0)
    expect(roots.fields.size).toBe(0)
    expect(readBlocksInside(wasm, 'cmts1')).toEqual([])
    expect(readBlock(wasm, 'c1')).toBeNull()
  })

  // DR-0104, FR-COLLAB-091, FR-COLLAB-092, FR-MAP-026, FR-MAP-033
  it('routes map height and map_object fields through map:fields, drops fields on retype, and cascades deletion with WASM parity', () => {
    const map = { id: 'm1', type: 'map', height: 420 }
    const { doc, wasm, write, ids } = page([text, map])
    const roots = pageBlockRoots(doc)

    expect(roots.blocks.get('m1')).toEqual({ id: 'm1', type: 'map' })
    expect(roots.fields.get('m1|height')).toBe(420)
    expect(readBlock(wasm, 'm1')).toEqual({ id: 'm1', type: 'map', height: 420 })

    write((r) =>
      addPageBlocks(r, [
        {
          parent: 'm1',
          block: {
            id: 'p1',
            type: 'map_object',
            kind: 'pin',
            coordinates: { lat: 52.3702, lng: 4.8952 },
            name: 'Amsterdam',
            icon: 'star',
            color: 'red',
          },
        },
        {
          parent: 'm1',
          block: {
            id: 'p2',
            type: 'map_object',
            kind: 'pin',
            coordinates: { lat: 51.9244, lng: 4.4777 },
            name: 'Rotterdam',
            icon: 'pin',
            color: 'blue',
          },
        },
        {
          parent: 'm1',
          block: {
            id: 'l1',
            type: 'map_object',
            kind: 'link',
            start: 'p1',
            end: 'p2',
            name: 'Route',
            color: 'blue',
            stroke_style: 'solid',
            arrow: 'end',
          },
        },
      ]),
    )

    expect(roots.blocks.get('p1')).toEqual({ id: 'p1', type: 'map_object' })
    expect(roots.fields.get('p1|name')).toBe('Amsterdam')
    expect(roots.fields.get('l1|start')).toBe('p1')
    expect(readBlocksInside(wasm, 'm1')).toHaveLength(3)

    // Updating map height writes only `m1|height` in `map:fields` and fires `observePageBlocks`.
    let heightObserved = 0
    const stopObserving = observePageBlocks(doc, () => {
      heightObserved += 1
    })
    write((r) => setPageBlock(r, { id: 'm1', type: 'map', height: 560 }))
    stopObserving()
    expect(heightObserved).toBeGreaterThan(0)
    expect(roots.fields.get('m1|height')).toBe(560)
    expect(readBlock(wasm, 'm1')).toEqual({ id: 'm1', type: 'map', height: 560 })

    // DR-0107, FR-COLLAB-091: map display fields also route solely through
    // `map:fields`, trigger `observePageBlocks`, and drop on retype to `canvas`.
    let displayObserved = 0
    const stopDisplayObs = observePageBlocks(doc, () => {
      displayObserved += 1
    })
    write((r) =>
      setPageBlock(r, {
        id: 'm1',
        type: 'map',
        height: 560,
        basemap: 'satellite',
        projection: 'globe',
        terrain: true,
        labels: false,
      }),
    )
    stopDisplayObs()
    expect(displayObserved).toBeGreaterThan(0)
    expect(roots.blocks.get('m1')).toEqual({ id: 'm1', type: 'map' })
    expect(roots.fields.get('m1|basemap')).toBe('satellite')
    expect(roots.fields.get('m1|projection')).toBe('globe')
    expect(roots.fields.get('m1|terrain')).toBe(true)
    expect(roots.fields.get('m1|labels')).toBe(false)
    expect(shownPageBlocks(doc).find((b) => b.id === 'm1')).toEqual({
      id: 'm1',
      type: 'map',
      height: 560,
      basemap: 'satellite',
      projection: 'globe',
      terrain: true,
      labels: false,
    })
    expect(readBlock(wasm, 'm1')).toEqual({
      id: 'm1',
      type: 'map',
      height: 560,
      basemap: 'satellite',
      projection: 'globe',
      terrain: true,
      labels: false,
    })

    // Retyping `map` -> `canvas` preserves `height` but drops map display fields.
    write((r) => setPageBlock(r, { id: 'm1', type: 'canvas', height: 560 }))
    expect(roots.fields.get('m1|height')).toBe(560)
    expect(roots.fields.has('m1|basemap')).toBe(false)
    expect(roots.fields.has('m1|projection')).toBe(false)
    expect(roots.fields.has('m1|terrain')).toBe(false)
    expect(roots.fields.has('m1|labels')).toBe(false)
    write((r) => setPageBlock(r, { id: 'm1', type: 'map', height: 560 }))
    expect(roots.fields.get('m1|height')).toBe(560)

    const retypeMap = page([{ id: 'm2', type: 'map', height: 300 }])
    retypeMap.write((r) =>
      setPageBlock(r, { id: 'm2', type: 'text', value: 'Plain text' }),
    )
    expect(pageBlockRoots(retypeMap.doc).fields.has('m2|height')).toBe(false)
    expect(readBlock(retypeMap.wasm, 'm2')).toEqual({
      id: 'm2',
      type: 'text',
      value: 'Plain text',
    })

    // Retyping `map_object` drops all of its old `map:fields` keys.
    write((r) =>
      addPageBlocks(r, [
        { parent: 'm1', block: { id: 'l1', type: 'text', value: 'Plain' } },
      ]),
    )
    expect([...roots.fields.keys()].filter((k) => k.startsWith('l1|'))).toEqual([])
    expect(readBlock(wasm, 'l1')).toEqual({
      id: 'l1',
      type: 'text',
      value: 'Plain',
      parent: 'm1',
    })

    // Cascade-deleting parent `map` removes all child `map_object` blocks and their `map:fields`.
    write((r) => expect(removePageBlockTrees(r, ['m1'])).toBe(4))
    expect(ids()).toEqual(['b4'])
    expect(roots.fields.size).toBe(0)
    expect(roots.parents.size).toBe(0)
    expect(readBlocksInside(wasm, 'm1')).toEqual([])
    expect(readBlock(wasm, 'p1')).toBeNull()
  })
})
