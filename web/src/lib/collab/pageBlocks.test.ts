import { beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  parseSnapshot,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { applyEditorPageBlockOps, onCrdtLocalUpdate } from './crdtBus'
import { PAGE_BODY_ROOT, richTextRoot } from './pageBody'

const heading = { id: 'b1', type: 'heading', level: 2, value: 'Title' }
const checklist = { id: 'b2', type: 'checklist' }
const table = {
  id: 'b3',
  type: 'table',
  table: { columns: [{ id: 'c1', name: 'A' }], rows: [], cells: {} },
}
const text = { id: 'b4', type: 'text', value: '<p>tail</p>' }

function page(blocks: object[]) {
  const doc = new WasmCrdtDocument()
  doc.defineShape('page', JSON.stringify({ checklist: 'array' }))
  blocks.forEach((block, index) => {
    doc.insertPageBlock(index, JSON.stringify(block))
  })
  const sent: Uint8Array[] = []
  const unsub = onCrdtLocalUpdate(doc, (update) => {
    sent.push(update)
  })
  return {
    doc,
    sent,
    unsub,
    ids: () => parseSnapshot(doc).blocks?.map((block) => block.id) ?? [],
  }
}

beforeAll(async () => {
  await initWasm()
})

describe('page blocks written through WasmCrdtDocument editor ops', () => {
  it('distinguishes rich-text typing from structural block list changes', () => {
    const { doc, ids, unsub } = page([heading, text])
    doc.takeStructureChanged()

    const bridge = doc.createEditorBridge(richTextRoot(PAGE_BODY_ROOT), true)
    bridge.replaceChildren(
      [],
      0,
      0,
      JSON.stringify([
        { type: 'paragraph', content: [{ type: 'text', text: 'typed' }] },
      ]),
    )
    expect(doc.takeStructureChanged()).toBe(false)

    applyEditorPageBlockOps(
      doc,
      [{ op: 'moveBlockToIndex', id: 'b4', index: 0 }],
      true,
    )
    expect(doc.takeStructureChanged()).toBe(true)
    expect(ids()).toEqual(['b4', 'b1'])

    bridge.free()
    unsub()
    doc.free()
  })

  it('inserts, replaces, moves, and removes blocks and restores labels on undo', () => {
    const { doc, sent, ids, unsub } = page([heading, checklist, text])
    const bridge = doc.createEditorBridge(richTextRoot(PAGE_BODY_ROOT), true)

    applyEditorPageBlockOps(
      doc,
      [
        {
          op: 'addInside',
          items: [
            {
              parent: 'b2',
              block: { id: 'e1', type: 'entry', label: 'Milk', checked: false },
              label: '<rich-text v="1"><p><b>Milk</b></p></rich-text>',
            },
          ],
        },
      ],
      false,
    )
    expect(readBlocksInside(doc, 'b2').map((b) => b.id)).toEqual(['e1'])
    expect(readLabelRichText(doc, 'e1')).toBe(
      '<rich-text v="1"><p><b>Milk</b></p></rich-text>',
    )

    bridge.stopCapturing()
    applyEditorPageBlockOps(
      doc,
      [
        { op: 'insertBlocks', blocks: [table], after: 'b1' },
        { op: 'setBlock', block: { ...heading, level: 3 } },
        { op: 'removeTrees', ids: ['b2'] },
      ],
      true,
    )
    expect(ids()).toEqual(['b1', 'b3', 'b4'])
    expect(parseSnapshot(doc).blocks?.[0]).toEqual({ ...heading, level: 3 })
    expect(doc.hasLabel('e1')).toBe(false)
    expect(sent.length).toBeGreaterThan(0)

    const undone = bridge.undo()
    expect(undone.changed).toBe(true)
    undone.free()
    expect(ids()).toEqual(['b1', 'b2', 'b4'])
    expect(readBlocksInside(doc, 'b2').map((b) => b.id)).toEqual(['e1'])
    expect(readLabelRichText(doc, 'e1')).toBe(
      '<rich-text v="1"><p><b>Milk</b></p></rich-text>',
    )

    const redone = bridge.redo()
    expect(redone.changed).toBe(true)
    redone.free()
    expect(ids()).toEqual(['b1', 'b3', 'b4'])
    expect(doc.hasLabel('e1')).toBe(false)

    bridge.free()
    unsub()
    doc.free()
  })

  it('moves blocks before and after targets atomically', () => {
    const { doc, ids, unsub } = page([heading, checklist, table, text])
    applyEditorPageBlockOps(
      doc,
      [{ op: 'moveBlocksAfter', ids: ['b4', 'b3'], after: 'b1' }],
      false,
    )
    expect(ids()).toEqual(['b1', 'b4', 'b3', 'b2'])

    applyEditorPageBlockOps(
      doc,
      [{ op: 'moveBlocksBefore', ids: ['b2'], before: 'b4' }],
      false,
    )
    expect(ids()).toEqual(['b1', 'b2', 'b4', 'b3'])

    unsub()
    doc.free()
  })
})
