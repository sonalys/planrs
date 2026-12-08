import { render, screen, waitFor } from '@testing-library/svelte'
import { tick } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { LABELS_ROOT, labelDocElement } from '@/lib/collab/entryLabels.svelte'
import { REMOTE_ORIGIN } from '@/lib/collab/pageBlocks'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * DR-0068 5d-2, the 5d-1 review's obligations on a label's editor: its
 * single-line Enter leaves an IME's confirming Enter alone, and an editor
 * whose bound label was removed takes nothing more (FR-CHECK-082), not even a
 * change of whether it is editable.
 */

const user = { name: 'Alice', color: '#ff0000' }

/** A page document holding one label, made by another replica. */
function labelled(text: string): { doc: Y.Doc; label: Y.XmlElement } {
  const source = new Y.Doc()
  const run = new Y.XmlText()
  run.insert(0, text)
  const paragraph = new Y.XmlElement(PARAGRAPH_NODE)
  paragraph.insert(0, [run])
  const inner = new Y.XmlElement('doc')
  inner.insert(0, [paragraph])
  const element = new Y.XmlElement('label')
  element.setAttribute('id', 'e1')
  element.insert(0, [inner])
  source.getXmlFragment(LABELS_ROOT).insert(0, [element])
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE_ORIGIN)
  const label = doc.getXmlFragment(LABELS_ROOT).get(0) as Y.XmlElement
  return { doc, label }
}

function enter(init: KeyboardEventInit, keyCode?: number): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Enter',
    bubbles: true,
    cancelable: true,
    ...init,
  })
  if (keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { get: () => keyCode })
  }
  return event
}

describe('a label editor (DR-0068 5d-2)', () => {
  it('leaves an Enter that confirms an IME composition alone, and takes a plain one', async () => {
    const onEnter = vi.fn(() => 'keep' as const)
    render(RichTextEditor, {
      value: 'Buy milk',
      ariaLabel: 'Item label',
      singleLine: true,
      onEnter,
      onchange: () => {},
    })
    const editor = await screen.findByRole('textbox', { name: 'Item label' })
    await waitFor(() => expect(editor).toHaveTextContent('Buy milk'))

    editor.dispatchEvent(enter({ isComposing: true }))
    editor.dispatchEvent(enter({}, 229))
    expect(onEnter).not.toHaveBeenCalled()

    editor.dispatchEvent(enter({}))
    expect(onEnter).toHaveBeenCalledOnce()
  })

  it('takes nothing once its label is removed, not even a change of whether it is editable', async () => {
    const { doc, label } = labelled('Buy milk')
    const fragment = labelDocElement(label)
    if (!fragment) throw new Error('the label holds a doc')
    const onchange = vi.fn()
    const props = {
      value: '',
      ariaLabel: 'Item label',
      singleLine: true,
      readOnly: false,
      collaboration: {
        doc,
        section: 'checklist:e1',
        awareness: new Awareness(doc),
        user,
        fragment,
      },
      onchange,
    }
    const { rerender } = render(RichTextEditor, props)
    const editor = await screen.findByRole('textbox', { name: 'Item label' })
    await waitFor(() => expect(editor).toHaveTextContent('Buy milk'))
    const own: Uint8Array[] = []
    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin !== REMOTE_ORIGIN) own.push(update)
    })

    // Another person removes the label.
    const peer = new Y.Doc()
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
    const before = Y.encodeStateVector(peer)
    peer.getXmlFragment(LABELS_ROOT).delete(0, 1)
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, before), REMOTE_ORIGIN)
    onchange.mockClear()

    await rerender({ ...props, readOnly: true })
    await tick()
    expect(editor).toHaveAttribute('contenteditable', 'true')
    expect(onchange).not.toHaveBeenCalled()
    expect(own).toEqual([])
  })
})
