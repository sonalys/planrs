import { Editor, Mark } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap'
import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import {
  entryLabelElement,
  holdLabelsInPageHistory,
  LABELS_ROOT,
} from '@/lib/collab/entryLabels.svelte'
import {
  addPageBlocks,
  pageBlockRoots,
  pageBlockTypes,
  REMOTE_ORIGIN,
  removePageBlock,
  setPageBlocks,
  shownPageBlocks,
} from '@/lib/collab/pageBlocks'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import type { RichTextSelectionHandle } from '@/lib/editor/richTextSelection'
import RichTextEditor from './RichTextEditor.svelte'

/*
 * NFR-RELIABILITY-025: rich text lives in Yjs roots named `text:<section>`.
 * The server refuses an element or text put into any other root, so an editor
 * bound to an unprefixed root could not save anything.
 */

const user = { name: 'Alice', color: '#ff0000' }

/** The live XML elements and texts held directly by one root type. */
function sharedRichText(type: { _start: Y.Item | null }): unknown[] {
  const found: unknown[] = []
  for (let item = type._start; item !== null; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentType)) continue
    const child = item.content.type
    if (child instanceof Y.XmlElement || child instanceof Y.XmlText) {
      found.push(child)
    }
  }
  return found
}

describe('RichTextEditor rich-text roots', () => {
  // NFR-RELIABILITY-025
  it('binds the page body and a checklist label to text: roots', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const labelSection = 'checklist:0190a000-0000-7000-8000-000000000301'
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
      expect(
        doc.getXmlFragment(richTextRoot(labelSection)).toString(),
      ).toContain('x')
      expect(
        doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)).toString(),
      ).toContain('y')
    })

    expect(richTextRoot(PAGE_BODY_ROOT)).toBe('text:body')
    expect(richTextRoot(labelSection)).toBe(`text:${labelSection}`)
    expect(doc.share.get('text:body')).toBeInstanceOf(Y.XmlFragment)
    expect(doc.getXmlFragment('text:body').toString()).toContain(
      'Body text',
    )
    expect(doc.share.get(`text:${labelSection}`)).toBeInstanceOf(Y.XmlFragment)
    // No element or text sits in a root without the `text:` prefix.
    for (const [name, type] of doc.share) {
      if (name.startsWith('text:')) continue
      expect(type, name).not.toBeInstanceOf(Y.XmlFragment)
      expect(sharedRichText(type), name).toEqual([])
    }
  })
})

/*
 * DR-0068, settled by the spike and taken over by package 5 step 5d-1: how
 * Tiptap's Collaboration binding and its undo managers behave with labels in
 * `text:labels`, which the label editor and the page's history are built
 * on. The page editor binds the body, its manager holding the block roots
 * and the labels root (`holdLabelsInPageHistory`, as `RichTextEditor.svelte`
 * arranges it); a label editor binds the `doc` inside a `label`
 * (Collaboration's `fragment` option), with a manager of its own.
 */
describe('labels in text:labels with the Collaboration binding', () => {
  /** The format's names (DR-0068 (c)): a text block is a `p`, bold is `b`. */
  const P = Paragraph.extend({ name: 'p' })
  const PageDocument = Document.extend({ content: 'p+' })
  const B = Mark.create({ name: 'b', renderHTML: () => ['b', 0] })
  /** The undo plugin's protected nodes, overridden for the renamed `p`. */
  const yUndoOptions = { protectedNodes: new Set(['p']) }
  const editors: Editor[] = []

  afterEach(() => {
    for (const editor of editors.splice(0)) {
      if (!editor.isDestroyed) editor.destroy()
    }
  })

  /** Without an element Tiptap makes no view, and the binding never runs. */
  function mounted(
    collaboration: Parameters<typeof Collaboration.configure>[0],
  ): Editor {
    const editor = new Editor({
      element: document.body.appendChild(document.createElement('div')),
      extensions: [PageDocument, P, Text, B, Collaboration.configure(collaboration)],
    })
    editors.push(editor)
    return editor
  }

  function pageEditor(doc: Y.Doc): Editor {
    return mounted({ document: doc, field: richTextRoot('body'), yUndoOptions })
  }

  /** `undoManager` lends it another editor's manager. */
  function labelEditor(element: Y.XmlElement, undoManager?: Y.UndoManager): Editor {
    return mounted({
      fragment: element,
      yUndoOptions: undoManager ? { ...yUndoOptions, undoManager } : yUndoOptions,
    })
  }

  function managerOf(editor: Editor): Y.UndoManager {
    const manager = yUndoPluginKey.getState(editor.state)?.undoManager
    if (!manager) throw new Error('the editor has no undo manager')
    return manager
  }

  /** The page's manager holding the block roots and the labels root. */
  function pageHistory(doc: Y.Doc, editor: Editor, redoDropped = () => {}): Y.UndoManager {
    const manager = managerOf(editor)
    manager.addToScope(pageBlockTypes(doc))
    holdLabelsInPageHistory(doc, manager, redoDropped)
    return manager
  }

  /** The page's manager holding the labels root and taking every change. */
  function sharedPageHistory(doc: Y.Doc, editor: Editor): Y.UndoManager {
    const manager = managerOf(editor)
    manager.addToScope(pageBlockTypes(doc))
    manager.addToScope(doc.getXmlFragment(LABELS_ROOT))
    return manager
  }

  function labelElement(
    id: string,
    runs: ReadonlyArray<{ insert: string; attributes?: Record<string, unknown> }>,
  ): Y.XmlElement {
    const text = new Y.XmlText()
    text.applyDelta([...runs])
    const p = new Y.XmlElement('p')
    p.insert(0, [text])
    const doc = new Y.XmlElement('doc')
    doc.insert(0, [p])
    const label = new Y.XmlElement('label')
    label.setAttribute('id', id)
    label.insert(0, [doc])
    return label
  }

  function docOf(label: Y.XmlElement | null): Y.XmlElement {
    const first = label?.get(0)
    if (!(first instanceof Y.XmlElement) || first.nodeName !== 'doc') {
      throw new Error('the label holds no doc')
    }
    return first
  }

  /** Checklist `b2` with entries `e1` and `e2` and their labels, from a peer. */
  function checklistPage(): Y.Doc {
    const doc = new Y.Doc()
    const source = new Y.Doc()
    source.transact(() => {
      addPageBlocks(pageBlockRoots(source), [
        { block: { id: 'b2', type: 'checklist' } },
        { block: { id: 'e1', type: 'entry', checked: true }, parent: 'b2' },
        { block: { id: 'e2', type: 'entry', checked: false }, parent: 'b2' },
      ])
      source.getXmlFragment(LABELS_ROOT).insert(0, [
        labelElement('e1', [{ insert: 'Buy ' }, { insert: 'milk', attributes: { b: {} } }]),
        labelElement('e2', [{ insert: 'Bread' }]),
      ])
    })
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE_ORIGIN)
    return doc
  }

  function entryShown(doc: Y.Doc, id: string): boolean {
    const roots = pageBlockRoots(doc)
    return roots.blocks.has(id) && roots.order.toArray().includes(id)
  }

  /**
   * Remove entry `id` in one transaction of the binding's origin, as a
   * cross-section deletion does: its label goes with it (FR-CHECK-080).
   */
  function removeEntry(doc: Y.Doc, id: string): void {
    doc.transact(() => removePageBlock(pageBlockRoots(doc), id), ySyncPluginKey)
  }

  function typeAtEnd(editor: Editor, text: string): void {
    const end = editor.state.doc.content.size - 1
    editor.view.dispatch(editor.state.tr.insertText(text, end))
  }

  const MILK = '<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label>'

  // FR-CHECK-080
  it('removes an entry and its label as one page step, which undo brings back whole and redo takes again', () => {
    const doc = checklistPage()
    const body = pageEditor(doc)
    const page = pageHistory(doc, body)
    typeAtEnd(body, 'Hello')
    page.stopCapturing()
    removeEntry(doc, 'e1')
    expect(entryShown(doc, 'e1')).toBe(false)
    expect(entryLabelElement(doc, 'e1')).toBeNull()
    expect(page.undoStack).toHaveLength(2)

    page.undo()
    expect(entryShown(doc, 'e1')).toBe(true)
    expect(entryLabelElement(doc, 'e1')?.toString()).toBe(MILK)
    expect(body.getText()).toBe('Hello')

    page.redo()
    expect(entryShown(doc, 'e1')).toBe(false)
    expect(entryLabelElement(doc, 'e1')).toBeNull()
  })

  it('records typing in a label only in the label editor\'s manager', () => {
    const doc = checklistPage()
    const page = pageHistory(doc, pageEditor(doc))
    const label = labelEditor(docOf(entryLabelElement(doc, 'e1')))
    typeAtEnd(label, '!')
    expect(managerOf(label).undoStack).toHaveLength(1)
    expect(page.undoStack).toHaveLength(0)
  })

  it('drops the page\'s redo order when a label is typed into after a page undo', () => {
    // The page editor would otherwise read its next step as a redo.
    const doc = checklistPage()
    const body = pageEditor(doc)
    const dropped = vi.fn()
    const page = pageHistory(doc, body, dropped)
    typeAtEnd(body, 'Hello')
    page.undo()
    expect(page.redoStack).toHaveLength(1)
    const label = labelEditor(docOf(entryLabelElement(doc, 'e1')))

    typeAtEnd(label, '!')

    expect(page.redoStack).toHaveLength(0)
    expect(dropped).toHaveBeenCalledOnce()
    // The label's own undo is no edit of this tab, and drops nothing.
    typeAtEnd(body, 'Again')
    page.undo()
    label.commands.undo()
    expect(page.redoStack).toHaveLength(1)
    expect(dropped).toHaveBeenCalledOnce()
  })

  // FR-CHECK-082: only unmounting the row keeps a removed label unwritten.
  it('leaves an editor bound to a removed label dead once undo brings the label back', () => {
    const doc = checklistPage()
    const page = pageHistory(doc, pageEditor(doc))
    const old = labelEditor(docOf(entryLabelElement(doc, 'e1')))
    removeEntry(doc, 'e1')
    page.undo()
    const restored = entryLabelElement(doc, 'e1') as Y.XmlElement
    const updates: Uint8Array[] = []
    doc.on('update', (update: Uint8Array) => updates.push(update))

    typeAtEnd(old, '?')

    // The binding still writes, into the removed element: an update goes
    // out, and no reader sees what it holds.
    expect(old.getText()).toBe('Buy milk?')
    expect(updates.length).toBeGreaterThan(0)
    expect(restored.toString()).toBe(MILK)
    ;((docOf(restored).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'Go: ')
    expect(old.getText()).toBe('Buy milk?')
  })

  // Why the page's manager skips typing inside labels.
  it('records typing in a label in both managers when the page\'s takes every change', () => {
    const doc = checklistPage()
    const page = sharedPageHistory(doc, pageEditor(doc))
    const label = labelEditor(docOf(entryLabelElement(doc, 'e1')))
    typeAtEnd(label, '!')
    expect(managerOf(label).undoStack).toHaveLength(1)
    expect(page.undoStack).toHaveLength(1)
  })

  it('leaves a stale step in such a page manager once the label editor undoes, so the page\'s next undo takes back an older step as well', () => {
    const doc = checklistPage()
    const body = pageEditor(doc)
    const page = sharedPageHistory(doc, body)
    const label = labelEditor(docOf(entryLabelElement(doc, 'e1')))
    typeAtEnd(body, 'Hello')
    page.stopCapturing()
    typeAtEnd(label, '!')
    expect(page.undoStack).toHaveLength(2)

    label.commands.undo()
    expect(label.getText()).toBe('Buy milk')
    expect(page.undoStack).toHaveLength(2)

    page.undo()
    // The stale step changes nothing, so Yjs drops it and takes back the
    // body's typing in the same call.
    expect(body.getText()).toBe('')
    expect(page.undoStack).toHaveLength(0)
  })

  // Why no manager is lent to a label editor.
  it('stops the page\'s history when a label editor that borrowed the page manager is destroyed', () => {
    const doc = checklistPage()
    const body = pageEditor(doc)
    const page = pageHistory(doc, body)
    const label = labelEditor(docOf(entryLabelElement(doc, 'e1')), page)
    label.destroy()
    // Tiptap's undo plugin destroys the manager it was given.
    typeAtEnd(body, 'Hello')
    expect(page.undoStack).toHaveLength(0)
  })
})

describe('RichTextEditor movePageBlocks CRDT sync and undo', () => {
  // FR-SECTION-153, FR-SECTION-114
  it('moves page blocks in both text:body and list:display-order as one undo/redo step and clamps at edges', async () => {
    const doc = new Y.Doc()
    const awareness = new Awareness(doc)
    const idA = '0190a000-0000-7000-8000-000000000601'
    const idB = '0190a000-0000-7000-8000-000000000602'
    const idC = '0190a000-0000-7000-8000-000000000603'
    const initial = [
      { id: idA, type: 'text' as const, value: '<p>First block</p>' },
      { id: idB, type: 'text' as const, value: '<p>Second block</p>' },
      { id: idC, type: 'text' as const, value: '<p>Third block</p>' },
    ]
    const roots = pageBlockRoots(doc)
    doc.transact(() => {
      setPageBlocks(roots, initial)
    }, REMOTE_ORIGIN)

    const handleRef: { current: RichTextSelectionHandle | null } = {
      current: null,
    }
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

    const body = await screen.findByRole('textbox', { name: 'Page body' })
    await waitFor(() => {
      expect(body).toHaveTextContent('First block')
      expect(body).toHaveTextContent('Third block')
      expect(handleRef.current?.movePageBlocks).toBeDefined()
    })

    const movePageBlocks = handleRef.current?.movePageBlocks
    if (!movePageBlocks) throw new Error('movePageBlocks missing')

    const bodyIds = () =>
      doc
        .getXmlFragment(richTextRoot(PAGE_BODY_ROOT))
        .toArray()
        .map((node) =>
          node instanceof Y.XmlElement ? String(node.getAttribute('id')) : '',
        )
    const orderIds = () =>
      shownPageBlocks(roots).map((block) => String(block.id))

    expect(bodyIds()).toEqual([idA, idB, idC])
    expect(orderIds()).toEqual([idA, idB, idC])

    // Clamping at top edge leaves both roots unchanged and records nothing.
    const clampedTop = movePageBlocks([idA], -1)
    expect(clampedTop).toEqual({
      status: 'clamped',
      ids: [idA],
      recorded: false,
    })
    expect(bodyIds()).toEqual([idA, idB, idC])
    expect(orderIds()).toEqual([idA, idB, idC])

    // FR-SECTION-114: moving one block edits list:display-order with one delete
    // and one insert rather than rewriting the whole list.
    const listDeltas: Array<Array<{ delete?: number; insert?: unknown }>> = []
    roots.order.observe((event) => {
      listDeltas.push(
        event.delta as Array<{ delete?: number; insert?: unknown }>,
      )
    })

    const movedDown = movePageBlocks([idA], 1)
    expect(movedDown).toEqual({
      status: 'moved',
      ids: [idA],
      recorded: true,
    })
    expect(bodyIds()).toEqual([idB, idA, idC])
    expect(orderIds()).toEqual([idB, idA, idC])
    expect(listDeltas).toHaveLength(1)
    expect(
      listDeltas[0]?.filter((part) => typeof part.delete === 'number'),
    ).toEqual([{ delete: 1 }])
    expect(
      listDeltas[0]?.filter((part) => Array.isArray(part.insert)),
    ).toEqual([{ insert: [idA] }])

    // Clamping at bottom edge leaves both roots unchanged.
    const clampedBottom = movePageBlocks([idC], 1)
    expect(clampedBottom).toEqual({
      status: 'clamped',
      ids: [idC],
      recorded: false,
    })

    // Moving a contiguous two-block slice [idB, idA] down past idC.
    const movedGroup = movePageBlocks([idB, idA], 1)
    expect(movedGroup).toEqual({
      status: 'moved',
      ids: [idB, idA],
      recorded: true,
    })
    expect(bodyIds()).toEqual([idC, idB, idA])
    expect(orderIds()).toEqual([idC, idB, idA])

    // Undo and redo each move in one step across both roots.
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
  })
})
