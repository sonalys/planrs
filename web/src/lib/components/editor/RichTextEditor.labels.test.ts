import { render, screen, waitFor } from '@testing-library/svelte'
import { tick } from 'svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { initWasm, WasmCrdtDocument } from '@/lib/api/wasm'
import { Awareness } from '@/lib/collab/collabAwareness'
import {
  applyRemoteCrdtUpdate,
  disposeCrdtChannel,
  onCrdtLocalUpdate,
} from '@/lib/collab/crdtBus'
import RichTextEditor from './RichTextEditor.svelte'

const user = { name: 'Alice', color: '#ff0000' }

function labelled(text: string): WasmCrdtDocument {
  const source = new WasmCrdtDocument()
  source.setPageBlocks(JSON.stringify([{ id: 'list', type: 'checklist' }]))
  source.addBlocks(
    JSON.stringify([
      {
        block: { id: 'e1', type: 'entry', label: text, checked: false },
        parent: 'list',
      },
    ]),
  )
  const doc = new WasmCrdtDocument()
  doc.loadSnapshot(source.encodeState())
  source.free()
  return doc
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
  beforeAll(() => initWasm())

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
    const doc = labelled('Buy milk')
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
        labelId: 'e1',
      },
      onchange,
    }
    const { rerender, unmount } = render(RichTextEditor, props)
    const editor = await screen.findByRole('textbox', { name: 'Item label' })
    await waitFor(() => expect(editor).toHaveTextContent('Buy milk'))
    const own: Uint8Array[] = []
    onCrdtLocalUpdate(doc, (update) => {
      own.push(update)
    })
    const peer = new WasmCrdtDocument()
    peer.loadSnapshot(doc.encodeState())
    const removal = peer.removeBlockTrees(JSON.stringify(['e1']))
    peer.free()
    applyRemoteCrdtUpdate(doc, removal)
    onchange.mockClear()

    await rerender({ ...props, readOnly: true })
    await tick()
    expect(editor).toHaveAttribute('contenteditable', 'true')
    expect(onchange).not.toHaveBeenCalled()
    expect(own).toEqual([])
    unmount()
    disposeCrdtChannel(doc)
    doc.free()
  })
})
