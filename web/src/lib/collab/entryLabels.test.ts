import { beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { applyRemoteCrdtUpdate } from './crdtBus'
import { entryLabels } from './entryLabels.svelte'

describe('entry labels in text:labels', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('tracks label existence and notifies listeners only for touched labels', () => {
    const doc = new WasmCrdtDocument()
    const labels = entryLabels(doc)
    expect(labels.hasLabel('e1')).toBe(false)

    const touched: string[] = []
    const off1 = labels.onLabelChange('e1', () => touched.push('e1'))
    const off2 = labels.onLabelChange('e2', () => touched.push('e2'))

    const remote = new WasmCrdtDocument()
    const u1 = remote.writeLabelContent('e1', null, 'Buy milk')
    applyRemoteCrdtUpdate(doc, u1)
    expect(labels.hasLabel('e1')).toBe(true)
    expect(labels.hasLabel('e2')).toBe(false)

    const u2 = remote.writeLabelContent('e2', null, 'Call Ana')
    applyRemoteCrdtUpdate(doc, u2)
    expect(labels.hasLabel('e2')).toBe(true)

    const remoteBridge = remote.createLabelBridge('e1')
    const edit1 = remoteBridge.editText([0, 0], 0, 0, 'Fresh ', '{}', '[]')
    applyRemoteCrdtUpdate(doc, edit1)
    expect(touched).toEqual(['e1'])

    const remoteBridge2 = remote.createLabelBridge('e2')
    const edit2 = remoteBridge2.editText([0, 0], 0, 0, 'Now ', '{}', '[]')
    applyRemoteCrdtUpdate(doc, edit2)
    expect(touched).toEqual(['e1', 'e2'])

    remoteBridge.free()
    remoteBridge2.free()

    off1()
    off2()
    labels.dispose()
    remote.free()
    doc.free()
  })

  it("keeps two people's edits of different words of one label", () => {
    const first = new WasmCrdtDocument()
    first.writeLabelContent('e1', null, 'buy milk today')

    const second = new WasmCrdtDocument()
    second.applyUpdate(first.encodeState())

    const firstBridge = first.createLabelBridge('e1')
    const secondBridge = second.createLabelBridge('e1')
    const u1 = firstBridge.editText([0, 0], 0, 0, 'Please ', '{}', '[]')
    const u2 = secondBridge.editText(
      [0, 0],
      'buy milk'.length,
      0,
      ' and eggs',
      '{}',
      '[]',
    )
    first.applyUpdate(u2)
    second.applyUpdate(u1)

    expect(readLabelRichText(first, 'e1')).toBe(
      '<rich-text v="1"><p>Please buy milk and eggs today</p></rich-text>',
    )
    expect(readLabelRichText(second, 'e1')).toBe(readLabelRichText(first, 'e1'))

    firstBridge.free()
    secondBridge.free()
    first.free()
    second.free()
  })

  it('removes labels when the owning entry tree is removed', () => {
    const doc = new WasmCrdtDocument()
    doc.setPageBlocks(JSON.stringify([{ id: 'cl1', type: 'checklist' }]))
    doc.addBlocks(
      JSON.stringify([
        {
          block: { id: 'e1', type: 'entry', label: 'One', checked: false },
          parent: 'cl1',
          label: '<rich-text v="1"><p>One</p></rich-text>',
        },
        {
          block: { id: 'e2', type: 'entry', label: 'Two', checked: false },
          parent: 'cl1',
          label: '<rich-text v="1"><p>Two</p></rich-text>',
        },
      ]),
    )
    expect(doc.hasLabel('e1')).toBe(true)
    expect(doc.hasLabel('e2')).toBe(true)

    doc.removeBlockTrees(JSON.stringify(['e1']))
    expect(doc.hasLabel('e1')).toBe(false)
    expect(doc.hasLabel('e2')).toBe(true)
    expect(readLabelRichText(doc, 'e2')).toBe(
      '<rich-text v="1"><p>Two</p></rich-text>',
    )
    doc.free()
  })
})
