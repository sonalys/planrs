import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { initWasm } from '@/lib/api/wasm'
import {
  addEntryLabel,
  entryLabelElement,
  entryLabelReader,
  LABELS_ROOT,
  labelDocElement,
  removeEntryLabels,
} from './entryLabels.svelte'

/*
 * DR-0068 5d-1: the web's readers of `text:labels` read it as the core does
 * (`label_elements`, `label_element`, `remove_labels` in `src/crdt.rs`):
 * the first label naming an entry is its label (FR-CHECK-086), whatever
 * else the root holds is skipped, and a removal takes every label naming the
 * entry (FR-CHECK-080). A label editor's first edit is handed as the XML
 * text form (FR-CHECK-081).
 */

function label(id: unknown, doc = true): Y.XmlElement {
  const element = new Y.XmlElement('label')
  element.setAttribute('id', id as string)
  if (doc) element.insert(0, [new Y.XmlElement('doc')])
  return element
}

describe('entry labels in text:labels', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('finds the first label naming an entry, skipping what is no label', () => {
    const doc = new Y.Doc()
    const root = doc.getXmlFragment(LABELS_ROOT)
    const first = label('e1')
    root.insert(0, [
      new Y.XmlText('stray'),
      new Y.XmlElement('note'),
      label(''),
      first,
      label('e1'),
    ])
    expect(entryLabelElement(doc, 'e1')).toBe(first)
    expect(entryLabelElement(doc, 'e2')).toBeNull()
    expect(labelDocElement(first)?.nodeName).toBe('doc')
    expect(labelDocElement(label('e3', false))).toBeNull()
  })

  it('removes every label naming the removed entries and nothing else', () => {
    const doc = new Y.Doc()
    const root = doc.getXmlFragment(LABELS_ROOT)
    root.insert(0, [label('e1'), label('e2'), label('e1'), new Y.XmlText('x')])
    expect(removeEntryLabels(doc, new Set(['e1']))).toBe(2)
    expect(root.toArray().map((child) => child.toString())).toEqual([
      '<label id="e2"><doc></doc></label>',
      'x',
    ])
  })

  // FR-CHECK-088: two people editing different words of one label keep both
  // edits once each copy holds the other's.
  it('keeps two people\'s edits of different words of one label', () => {
    const first = new Y.Doc()
    const label = new Y.XmlElement('label')
    label.setAttribute('id', 'e1')
    const inner = new Y.XmlElement('doc')
    const paragraph = new Y.XmlElement('p')
    const run = new Y.XmlText()
    run.insert(0, 'buy milk today')
    paragraph.insert(0, [run])
    inner.insert(0, [paragraph])
    label.insert(0, [inner])
    first.getXmlFragment(LABELS_ROOT).insert(0, [label])
    const second = new Y.Doc()
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first))
    const text = (doc: Y.Doc) => {
      const found = entryLabelElement(doc, 'e1')
      const held = found ? labelDocElement(found) : null
      if (!held) throw new Error('the entry has no label')
      return (held.get(0) as Y.XmlElement).get(0) as Y.XmlText
    }
    text(first).insert(0, 'Please ')
    text(second).insert('buy milk'.length, ' and eggs')
    Y.applyUpdate(first, Y.encodeStateAsUpdate(second))
    Y.applyUpdate(second, Y.encodeStateAsUpdate(first))
    expect(text(first).toString()).toBe('Please buy milk and eggs today')
    expect(text(second).toString()).toBe(text(first).toString())
  })

  // FR-CHECK-079, FR-CHECK-086: one pass over the labels serves every
  // entry read from it; of two labels naming one entry, the first.
  it('reads every entry\'s label from one pass over the labels root', () => {
    const doc = new Y.Doc()
    doc.transact(() => {
      addEntryLabel(doc, 'e1', 'Buy milk')
      addEntryLabel(doc, 'e2', 'Call Ana')
      const second = new Y.XmlElement('label')
      second.setAttribute('id', 'e1')
      doc.getXmlFragment(LABELS_ROOT).push([second])
    })
    const labelOf = entryLabelReader(doc)
    expect(['e1', 'e2', 'e3', 'e1'].map(labelOf)).toEqual(['Buy milk', 'Call Ana', '', 'Buy milk'])
    expect(entryLabelReader(new Y.Doc())('e1')).toBe('')
  })
})
