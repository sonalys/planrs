import { Editor, Mark } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  initWasm,
  parseSnapshot,
  readBlock,
  readLabelRichText,
  WasmCrdtDocument,
  type WasmEditorBridge,
} from '@/lib/api/wasm'
import { Awareness } from '@/lib/collab/collabAwareness'
import {
  applyEditorPageBlockOps,
  registerFlowUndoBridge,
} from '@/lib/collab/crdtBus'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
import {
  createYrsCollaborationExtension,
  yrsEditorSyncPluginKey,
} from '@/lib/editor/yrsEditorBinding'
import RichTextEditor from './RichTextEditor.svelte'

const user = { name: 'Alice', color: '#ff0000' }

describe('RichTextEditor rich-text roots', () => {
  beforeAll(() => initWasm())

  it('binds the page body and a checklist label to text: roots', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const labelSection = 'checklist:0190a000-0000-7000-8000-000000000301'
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      render(RichTextEditor, {
        value: '',
        ariaLabel: 'Page body',
        flowSections: [
          {
            id: '0190a000-0000-7000-8000-000000000302',
            type: 'text',
            value: '<p>Body text</p>',
          },
        ],
        collaboration: { doc, section: PAGE_BODY_ROOT, awareness, user },
        onFlowSectionsChange: () => {},
        onchange: () => {},
      })
      render(RichTextEditor, {
        value: '<p>Label</p>',
        ariaLabel: 'Item label',
        compact: true,
        inlineOnly: true,
        singleLine: true,
        nativeSelection: true,
        collaboration: { doc, section: labelSection, awareness, user },
        onchange: () => {},
      })
      await vi.advanceTimersByTimeAsync(400)
    } finally {
      vi.useRealTimers()
    }
    const body = await screen.findByRole('textbox', { name: 'Page body' })
    const label = await screen.findByRole('textbox', { name: 'Item label' })
    await waitFor(
      () => {
        expect(body).toHaveTextContent('Body text')
        expect(label).toHaveTextContent('Label')
      },
      { timeout: 2000 },
    )

    await userEvent.click(label)
    await userEvent.keyboard('x')
    await userEvent.click(body)
    await userEvent.keyboard('y')
    await waitFor(() => {
      expect(doc.rootPmDocJson(richTextRoot(labelSection))).toContain('x')
      expect(doc.rootPmDocJson(richTextRoot(PAGE_BODY_ROOT))).toContain('y')
    })

    expect(richTextRoot(PAGE_BODY_ROOT)).toBe('text:body')
    expect(richTextRoot(labelSection)).toBe(`text:${labelSection}`)
    expect(doc.rootHasContent('text:body')).toBe(true)
    expect(doc.rootPmDocJson('text:body')).toContain('Body text')
    expect(doc.rootHasContent(`text:${labelSection}`)).toBe(true)
    doc.free()
  })
})

describe('labels in text:labels with the WASM bridge binding', () => {
  beforeAll(() => initWasm())

  const P = Paragraph.extend({ name: 'p' })
  const PageDocument = Document.extend({ content: 'p+' })
  const B = Mark.create({ name: 'b', renderHTML: () => ['b', 0] })

  const editors: Editor[] = []
  const cleanups: Array<() => void> = []

  afterEach(() => {
    for (const editor of editors.splice(0)) {
      if (!editor.isDestroyed) editor.destroy()
    }
    for (const cleanup of cleanups.splice(0)) cleanup()
  })

  function pageEditor(
    doc: WasmCrdtDocument,
    onRedoDropped = () => {},
  ): { editor: Editor; bridge: WasmEditorBridge } {
    const bridge = doc.createEditorBridge(richTextRoot('body'), true)
    const unregister = registerFlowUndoBridge(doc, bridge, onRedoDropped)
    cleanups.push(unregister)
    const editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [
        PageDocument,
        P,
        Text,
        B,
        createYrsCollaborationExtension({
          doc,
          bridge,
          ownsBridge: true,
        }),
      ],
    })
    editors.push(editor)
    return { editor, bridge }
  }

  function labelEditor(
    doc: WasmCrdtDocument,
    labelId: string,
  ): { editor: Editor; bridge: WasmEditorBridge } {
    const bridge = doc.createLabelBridge(labelId)
    const editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [
        PageDocument,
        P,
        Text,
        B,
        createYrsCollaborationExtension({
          doc,
          bridge,
          ownsBridge: true,
          labelId,
        }),
      ],
    })
    editors.push(editor)
    return { editor, bridge }
  }

  function checklistPage(): WasmCrdtDocument {
    const source = new WasmCrdtDocument()
    source.setPageBlocks(JSON.stringify([{ id: 'b2', type: 'checklist' }]))
    source.addBlocks(
      JSON.stringify([
        {
          block: { id: 'e1', type: 'entry', checked: true, label: 'Buy milk' },
          parent: 'b2',
          label: '<rich-text v="1"><p>Buy <b>milk</b></p></rich-text>',
        },
        {
          block: { id: 'e2', type: 'entry', checked: false, label: 'Bread' },
          parent: 'b2',
        },
      ]),
    )
    const doc = new WasmCrdtDocument()
    doc.loadSnapshot(source.encodeState())
    source.free()
    cleanups.push(() => doc.free())
    return doc
  }

  function entryShown(doc: WasmCrdtDocument, id: string): boolean {
    return readBlock(doc, id) !== null
  }

  function removeEntry(doc: WasmCrdtDocument, id: string): void {
    applyEditorPageBlockOps(doc, [{ op: 'removeTrees', ids: [id] }], true)
  }

  function typeAtEnd(editor: Editor, text: string): void {
    const end = editor.state.doc.content.size - 1
    editor.view.dispatch(editor.state.tr.insertText(text, end))
  }

  const MILK = '<rich-text v="1"><p>Buy <b>milk</b></p></rich-text>'

  it('removes an entry and its label as one page step, which undo brings back whole and redo takes again', () => {
    const doc = checklistPage()
    const { editor: body, bridge: page } = pageEditor(doc)
    typeAtEnd(body, 'Hello')
    page.stopCapturing()
    removeEntry(doc, 'e1')
    expect(entryShown(doc, 'e1')).toBe(false)
    expect(doc.hasLabel('e1')).toBe(false)
    expect(page.undoDepth()).toBe(2)

    expect(body.commands.undo()).toBe(true)
    expect(entryShown(doc, 'e1')).toBe(true)
    expect(readLabelRichText(doc, 'e1')).toBe(MILK)
    expect(body.getText()).toBe('Hello')

    expect(body.commands.redo()).toBe(true)
    expect(entryShown(doc, 'e1')).toBe(false)
    expect(doc.hasLabel('e1')).toBe(false)
  })

  it("records typing in a label only in the label editor's bridge", () => {
    const doc = checklistPage()
    const { bridge: page } = pageEditor(doc)
    const { editor: label, bridge: labelBridge } = labelEditor(doc, 'e1')
    typeAtEnd(label, '!')
    expect(labelBridge.undoDepth()).toBe(1)
    expect(page.undoDepth()).toBe(0)
  })

  it("drops the page's redo order when a label is typed into after a page undo", () => {
    const doc = checklistPage()
    const dropped = vi.fn()
    const { editor: body, bridge: page } = pageEditor(doc, dropped)
    typeAtEnd(body, 'Hello')
    expect(body.commands.undo()).toBe(true)
    expect(page.redoDepth()).toBe(1)
    const { editor: label } = labelEditor(doc, 'e1')

    typeAtEnd(label, '!')

    expect(page.redoDepth()).toBe(0)
    expect(dropped).toHaveBeenCalledOnce()
    typeAtEnd(body, 'Again')
    expect(body.commands.undo()).toBe(true)
    expect(label.commands.undo()).toBe(true)
    expect(page.redoDepth()).toBe(1)
    expect(dropped).toHaveBeenCalledOnce()
  })

  it('marks an old label bridge removed once the entry is deleted and restored by undo', () => {
    const doc = checklistPage()
    const { editor: body } = pageEditor(doc)
    const { bridge: oldBridge } = labelEditor(doc, 'e1')
    expect(oldBridge.isRemoved()).toBe(false)
    removeEntry(doc, 'e1')
    expect(oldBridge.isRemoved()).toBe(true)
    expect(body.commands.undo()).toBe(true)
    expect(oldBridge.isRemoved()).toBe(true)
    expect(readLabelRichText(doc, 'e1')).toBe(MILK)
    expect(yrsEditorSyncPluginKey.getState(body.state)).toBeDefined()
  })
})

describe('RichTextEditor movePageBlocks CRDT sync and undo', () => {
  beforeAll(() => initWasm())

  it('moves page blocks in both text:body and list:display-order as one undo/redo step and clamps at edges', async () => {
    const doc = new WasmCrdtDocument()
    const awareness = new Awareness(doc)
    const idA = '0190a000-0000-7000-8000-000000000601'
    const idB = '0190a000-0000-7000-8000-000000000602'
    const idC = '0190a000-0000-7000-8000-000000000603'
    const initial = [
      { id: idA, type: 'text' as const, value: '<p>First block</p>' },
      { id: idB, type: 'text' as const, value: '<p>Second block</p>' },
      { id: idC, type: 'text' as const, value: '<p>Third block</p>' },
    ]
    doc.setPageBlocks(JSON.stringify(initial))

    const handleRef: { current: RichTextSelectionHandle | null } = {
      current: null,
    }
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      render(RichTextEditor, {
        value: '',
        ariaLabel: 'Page body',
        flowSections: initial,
        collaboration: { doc, section: PAGE_BODY_ROOT, awareness, user },
        onFlowSectionsChange: () => {},
        onchange: () => {},
        onselectionhandle: (handle) => {
          handleRef.current = handle
        },
      })
      await vi.advanceTimersByTimeAsync(400)
    } finally {
      vi.useRealTimers()
    }

    const body = await screen.findByRole('textbox', { name: 'Page body' })
    await waitFor(() => {
      expect(body).toHaveTextContent('First block')
      expect(body).toHaveTextContent('Third block')
      expect(handleRef.current?.movePageBlocks).toBeDefined()
    })

    const movePageBlocks = handleRef.current?.movePageBlocks
    if (!movePageBlocks) throw new Error('movePageBlocks missing')

    const bodyIds = () => {
      const parsed = JSON.parse(
        doc.rootPmDocJson(richTextRoot(PAGE_BODY_ROOT)),
      ) as { content?: Array<{ attrs?: { id?: string } }> }
      return (parsed.content ?? []).map((node) => String(node.attrs?.id ?? ''))
    }
    const orderIds = () =>
      (parseSnapshot(doc).blocks ?? []).map((block) => String(block.id))

    expect(bodyIds()).toEqual([idA, idB, idC])
    expect(orderIds()).toEqual([idA, idB, idC])
    const clampedTop = movePageBlocks([idA], -1)
    expect(clampedTop).toEqual({
      status: 'clamped',
      ids: [idA],
      recorded: false,
    })
    expect(bodyIds()).toEqual([idA, idB, idC])
    expect(orderIds()).toEqual([idA, idB, idC])

    const movedDown = movePageBlocks([idA], 1)
    expect(movedDown).toEqual({
      status: 'moved',
      ids: [idA],
      recorded: true,
    })
    expect(bodyIds()).toEqual([idB, idA, idC])
    expect(orderIds()).toEqual([idB, idA, idC])

    const clampedBottom = movePageBlocks([idC], 1)
    expect(clampedBottom).toEqual({
      status: 'clamped',
      ids: [idC],
      recorded: false,
    })
    const movedGroup = movePageBlocks([idB, idA], 1)
    expect(movedGroup).toEqual({
      status: 'moved',
      ids: [idB, idA],
      recorded: true,
    })
    expect(bodyIds()).toEqual([idC, idB, idA])
    expect(orderIds()).toEqual([idC, idB, idA])
    await userEvent.click(body)
    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(bodyIds()).toEqual([idB, idA, idC])
      expect(orderIds()).toEqual([idB, idA, idC])
    })

    await userEvent.keyboard('{Control>}z{/Control}')
    await waitFor(() => {
      expect(bodyIds()).toEqual([idA, idB, idC])
      expect(orderIds()).toEqual([idA, idB, idC])
    })

    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
    await waitFor(() => {
      expect(bodyIds()).toEqual([idB, idA, idC])
      expect(orderIds()).toEqual([idB, idA, idC])
    })

    await userEvent.keyboard('{Control>}{Shift>}z{/Shift}{/Control}')
    await waitFor(() => {
      expect(bodyIds()).toEqual([idC, idB, idA])
      expect(orderIds()).toEqual([idC, idB, idA])
    })
    doc.free()
  })
})
