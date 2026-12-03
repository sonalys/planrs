import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { initWasm, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  insertPageBlock,
  movePageBlock,
  movePageBlocksAfter,
  PAGE_STRUCTURE_ORIGIN,
  type PageBlockRoots,
  pageBlockIndex,
  pageBlockRoots,
  REMOTE_ORIGIN,
  removePageBlock,
  repairPageBlocks,
  setPageBlock,
  setPageBlocks,
  shownPageBlocks,
} from './pageBlocks'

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
    const paragraph = new Y.XmlElement('paragraph')
    doc.getXmlFragment('text:page-body').insert(0, [paragraph])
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
    const update = wasm.setSection('checklist', JSON.stringify([{ $ref: 'e1' }]))
    Y.applyUpdate(doc, update, REMOTE_ORIGIN)
    Y.applyUpdate(doc, wasm.removePageBlock(0), REMOTE_ORIGIN)

    expect(jsIds()).toEqual(['b4'])
    expect(ids()).toEqual(jsIds())
    expect(doc.getMap('map:sections').get('checklist')).toEqual([{ $ref: 'e1' }])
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
