import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  labelsInRoot,
  readBlock,
  readLabelRichText,
  setLabelsInRootForTests,
  WasmCrdtDocument,
  writeEntryLabel,
} from './wasm'

/*
 * DR-0068 package 5 step 5d-1: the switch the web reads (`labelsInRoot`, the
 * core's `LABELS_IN_ROOT`, off until 5d-2), the tests' override of it, and
 * the core's label calls the label editor and the undo of a removal use:
 * reading a label's rich text, an add that puts it back (FR-CHECK-080), and
 * the first edit of a label still in its field (FR-CHECK-081).
 */

const RICH = '<rich-text v="1"><p>Buy <b>milk</b></p></rich-text>'

/** A page holding checklist `list` with entries `e1` and `e2`. */
function checklist(labels: Record<string, string>): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  document.addBlocks(
    JSON.stringify([
      { block: { id: 'list', type: 'checklist' } },
      ...Object.entries(labels).map(([id, label]) => ({
        block: { id, type: 'entry', checked: false, label },
        parent: 'list',
      })),
    ]),
  )
  return document
}

describe('labels in text:labels through wasm.ts', () => {
  beforeAll(async () => {
    await initWasm()
  })

  afterEach(() => {
    setLabelsInRootForTests(null)
  })

  it('is off until 5d-2, and a test turns it on in the core too', () => {
    expect(labelsInRoot()).toBe(false)
    const off = checklist({ e1: 'One' })
    expect(readLabelRichText(off, 'e1')).toBeUndefined()
    expect(() => writeEntryLabel(off, 'e1', 'x', false)).toThrow()

    setLabelsInRootForTests(true)
    expect(labelsInRoot()).toBe(true)
    // FR-CHECK-085: the core's add makes the label with its entry.
    const on = checklist({ e1: 'One' })
    expect(readLabelRichText(on, 'e1')).toBe('<rich-text v="1"><p>One</p></rich-text>')

    setLabelsInRootForTests(null)
    expect(labelsInRoot()).toBe(false)
  })

  it('writes the first edit of a label still in its field and removes the field in one update', () => {
    // FR-CHECK-081
    const document = checklist({ e1: '<b>Old</b>' })
    setLabelsInRootForTests(true)
    const update = writeEntryLabel(document, 'e1', RICH, true)
    expect(update.length).toBeGreaterThan(0)
    expect(readLabelRichText(document, 'e1')).toBe(RICH)
    expect(readBlock(document, 'e1')?.label).toBe('Buy milk')
    const copy = new WasmCrdtDocument()
    copy.applyUpdate(document.encodeState())
    expect(readBlock(copy, 'e1')?.label).toBe('Buy milk')
    // A removed entry takes nothing.
    expect(writeEntryLabel(document, 'gone', 'x', false).length).toBeLessThanOrEqual(2)
  })

  it('puts a removed entry back with its label\'s rich text in one add', () => {
    // FR-CHECK-080
    setLabelsInRootForTests(true)
    const document = checklist({ e1: 'One', e2: 'Two' })
    writeEntryLabel(document, 'e1', RICH, true)
    const label = readLabelRichText(document, 'e1')
    const { parent: _parent, ...entry } = readBlock(document, 'e1') ?? { id: '' }
    document.removeBlockTrees(JSON.stringify(['e1']))
    expect(readLabelRichText(document, 'e1')).toBeUndefined()
    document.addBlocks(
      JSON.stringify([{ block: entry, parent: 'list', before: 'e2', label }]),
    )
    expect(readLabelRichText(document, 'e1')).toBe(RICH)
  })
})
