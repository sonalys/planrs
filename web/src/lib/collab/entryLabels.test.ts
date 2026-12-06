import { beforeAll, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import { initWasm } from '@/lib/api/wasm'
import {
  entryLabelElement,
  entryLabelXml,
  LABELS_ROOT,
  labelDocElement,
  RICH_TEXT_START,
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

  it('hands a label editor\'s content as the XML text form, markup typed as text', () => {
    const xml = entryLabelXml(
      {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a <b>' }] }],
      },
      'a <b>',
    )
    expect(xml.startsWith(RICH_TEXT_START)).toBe(true)
    expect(xml).toContain('a &lt;b&gt;')
    // JSON that is not read falls back to its plain text.
    expect(entryLabelXml({ type: 7 }, 'x < y')).toBe(
      '<rich-text v="1"><p>x &lt; y</p></rich-text>',
    )
  })
})
