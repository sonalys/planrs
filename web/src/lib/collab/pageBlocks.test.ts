import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { initWasm, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  insertPageBlock,
  PAGE_STRUCTURE_ORIGIN,
  pageBlocksOf,
  REMOTE_ORIGIN,
  removePageBlock,
  setPageBlock,
  setPageBlocks,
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
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === REMOTE_ORIGIN) return
    wasm.applyUpdate(update)
    sent.push(update)
  })
  return {
    doc,
    wasm,
    sent,
    blocks: pageBlocksOf(doc),
    write: (change: (blocks: Y.Array<string>) => void) =>
      doc.transact(() => change(pageBlocksOf(doc)), PAGE_STRUCTURE_ORIGIN),
    ids: () => parseSnapshot(wasm).blocks?.map((block) => block.id),
    jsIds: () =>
      pageBlocksOf(doc)
        .toArray()
        .map((block) => (JSON.parse(block) as { id: string }).id),
  }
}

beforeAll(async () => {
  await initWasm()
})

describe('page blocks written through the JavaScript replica', () => {
  it('reads the list the WASM replica wrote', () => {
    const { jsIds, ids } = page([heading, checklist, table, text])
    expect(jsIds()).toEqual(['b1', 'b2', 'b3', 'b4'])
    expect(ids()).toEqual(jsIds())
  })

  it('inserts, replaces, and removes a block as the WASM replica reads it', () => {
    const { write, ids, wasm } = page([heading, text])

    write((blocks) => insertPageBlock(blocks, 1, table))
    expect(ids()).toEqual(['b1', 'b3', 'b4'])
    expect(parseSnapshot(wasm).blocks?.[1]).toEqual(table)

    // Beyond the end: appended, as `insert_page_block` does.
    write((blocks) => insertPageBlock(blocks, 99, checklist))
    expect(ids()).toEqual(['b1', 'b3', 'b4', 'b2'])

    write((blocks) => setPageBlock(blocks, 0, { ...heading, level: 3 }))
    expect(parseSnapshot(wasm).blocks?.[0]).toEqual({ ...heading, level: 3 })

    write((blocks) => removePageBlock(blocks, 1))
    expect(ids()).toEqual(['b1', 'b4', 'b2'])

    write((blocks) => setPageBlocks(blocks, [text, heading]))
    expect(ids()).toEqual(['b4', 'b1'])
  })

  it('refuses an index outside the list and changes nothing', () => {
    const { write, ids, sent } = page([heading])
    expect(() => write((blocks) => removePageBlock(blocks, 1))).toThrow(
      'out of range',
    )
    expect(() => write((blocks) => setPageBlock(blocks, -1, text))).toThrow(
      'out of range',
    )
    expect(ids()).toEqual(['b1'])
    expect(sent).toEqual([])
  })

  it('sends several changes of one transaction as one update', () => {
    const { write, ids, sent } = page([heading, checklist, table, text])
    write((blocks) => {
      removePageBlock(blocks, 2)
      removePageBlock(blocks, 1)
      insertPageBlock(blocks, 0, { id: 'n1', type: 'text', value: '' })
    })
    expect(sent).toHaveLength(1)
    expect(ids()).toEqual(['n1', 'b1', 'b4'])
  })

  it('keeps a block a collaborator added while this replica changed the list', () => {
    const local = page([heading, text])
    const remote = new Y.Doc()
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(local.doc), REMOTE_ORIGIN)

    local.write((blocks) => removePageBlock(blocks, 0))
    insertPageBlock(pageBlocksOf(remote), 2, checklist)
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
    expect(doc.getMap('sections').get('checklist')).toEqual([{ $ref: 'e1' }])
  })
})
