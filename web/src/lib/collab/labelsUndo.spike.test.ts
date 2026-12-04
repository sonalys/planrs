import { Editor, Mark } from '@tiptap/core'
import Collaboration from '@tiptap/extension-collaboration'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import { ySyncPluginKey, yUndoPluginKey } from '@tiptap/y-tiptap'
import { afterEach, describe, expect, it } from 'vitest'
import * as Y from 'yjs'
import {
  addPageBlocks,
  pageBlockRoots,
  pageBlockTypes,
  REMOTE_ORIGIN,
  removePageBlock,
} from './pageBlocks'
import { richTextRoot } from './pageBody'

/*
 * Spike evidence for DR-0068, "Settled by the spike" (before package 5): can
 * `text:labels` join the page's undo history, so that removing a checklist
 * entry and its `label` is one undo step and undo brings both back?
 *
 * Nothing in the app binds `text:labels` yet. These tests build what package
 * 5 would: a page editor bound to the body, whose y-tiptap undo manager also
 * holds the block roots (`RichTextEditor.svelte`, `addToScope(pageBlockTypes
 * (...))`), and label editors bound, through Tiptap's Collaboration
 * extension, to the `doc` element inside a `label` (DR-0068 (d)).
 *
 * This file is temporary. Package 5 moves its pins of library behaviour (an
 * editor bound to a removed label stays dead; typing in a label is recorded
 * by both managers; the stale step, and the older step the page's next undo
 * takes with it; a lent manager destroyed with its editor) into
 * `RichTextEditor.roots.collab.test.ts`, and deletes this file: the rest is
 * covered by package 5's own tests (FR-CHECK-080, FR-CHECK-082).
 *
 * The four groups answer the spike's four questions: the scope, binding an
 * element, two undo managers over one label, and another replica's changes
 * (the core's writes reach the editor's replica as remote ones too).
 */

const LABELS_ROOT = richTextRoot('labels')
const BODY_ROOT = richTextRoot('body')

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
  document.body.replaceChildren()
})

/**
 * Mount an editor: without an element Tiptap makes no view, and the binding
 * (a plugin view) never runs.
 */
function mounted(collaboration: Parameters<typeof Collaboration.configure>[0]): Editor {
  const editor = new Editor({
    element: document.body.appendChild(document.createElement('div')),
    extensions: [PageDocument, P, Text, B, Collaboration.configure(collaboration)],
  })
  editors.push(editor)
  return editor
}

/** A page editor bound to the body root, as the page's editor is bound. */
function pageEditor(doc: Y.Doc): Editor {
  return mounted({ document: doc, field: BODY_ROOT, yUndoOptions })
}

/**
 * A label editor bound to a `doc` element, as package 5's label editor binds
 * it (Collaboration's `fragment` option). `undoManager` lends it another
 * editor's manager instead of the one its undo plugin would make.
 */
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

/**
 * The page editor's manager holding the body, the block roots (as
 * `RichTextEditor.svelte` adds them), and the labels root.
 */
function pageHistory(doc: Y.Doc, editor: Editor): Y.UndoManager {
  const manager = managerOf(editor)
  manager.addToScope(pageBlockTypes(doc))
  manager.addToScope(doc.getXmlFragment(LABELS_ROOT))
  return manager
}

/** `<label id="<id>"><doc><p>…</p></doc></label>`, its text in runs. */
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

/** The live `label` elements of the labels root, in order. */
function labelsOf(doc: Y.Doc): Y.XmlElement[] {
  return doc
    .getXmlFragment(LABELS_ROOT)
    .toArray()
    .filter(
      (child): child is Y.XmlElement =>
        child instanceof Y.XmlElement && child.nodeName === 'label',
    )
}

/** The first `label` carrying `id`, as a reader finds it (FR-CHECK-086). */
function findLabel(doc: Y.Doc, id: string): Y.XmlElement | undefined {
  return labelsOf(doc).find((label) => label.getAttribute('id') === id)
}

function docOf(label: Y.XmlElement | undefined): Y.XmlElement {
  const first = label?.get(0)
  if (!(first instanceof Y.XmlElement) || first.nodeName !== 'doc') {
    throw new Error('the label holds no doc')
  }
  return first
}

function isRemoved(type: { _item: Y.Item | null }): boolean {
  return type._item?.deleted === true
}

/**
 * A page holding checklist `b2` with entries `e1` and `e2`, and their labels,
 * written by another replica (as the page arrives from the server): no
 * history holds any of it.
 */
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

/** Whether entry `id` is a block of checklist `b2` with its fields. */
function entryShown(doc: Y.Doc, id: string): boolean {
  const roots = pageBlockRoots(doc)
  return (
    roots.blocks.has(id) &&
    roots.order.toArray().includes(id) &&
    roots.parents.get(id) === 'b2' &&
    roots.fields.has(`${id}|checked`)
  )
}

/**
 * Remove entry `id` and its label in one transaction of the page editor's
 * binding origin, as a cross-section deletion removes blocks
 * (`applyCrossSectionDeletion`), the labels removed beside the blocks.
 */
function removeEntryWithLabel(doc: Y.Doc, id: string): void {
  doc.transact(() => {
    removePageBlock(pageBlockRoots(doc), id)
    const labels = doc.getXmlFragment(LABELS_ROOT)
    const at = labels.toArray().findIndex(
      (child) => child instanceof Y.XmlElement && child.getAttribute('id') === id,
    )
    if (at >= 0) labels.delete(at, 1)
  }, ySyncPluginKey)
}

/** Type `text` at the end of an editor's first text block. */
function typeAtEnd(editor: Editor, text: string): void {
  const end = editor.state.doc.content.size - 1
  editor.view.dispatch(editor.state.tr.insertText(text, end))
}

/**
 * The capture rule recommended for package 5: the page editor's manager takes
 * no transaction whose every change lies inside a label's `doc` (typing in a
 * label), which the label editor's own manager takes. A transaction that adds
 * or removes a `label`, or changes the body or the blocks, is still taken.
 */
function skipTypingInLabels(doc: Y.Doc, manager: Y.UndoManager): void {
  const labels = doc.getXmlFragment(LABELS_ROOT)
  const captures = manager.captureTransaction
  manager.captureTransaction = (transaction) => {
    if (!captures(transaction)) return false
    let changedAny = false
    for (const type of transaction.changed.keys()) {
      changedAny = true
      // A root has no item: the labels root itself is not inside a label.
      const insideLabels = type._item !== null && Y.isParentOf(labels, type._item)
      if (!insideLabels) return true
    }
    return !changedAny
  }
}

describe('DR-0068 spike: the labels root in the page history', () => {
  describe('one manager holds the body, the block roots, and the labels root', () => {
    it('takes the labels root into the page editor\'s scope beside the body and the block roots', () => {
      const doc = checklistPage()
      const manager = pageHistory(doc, pageEditor(doc))
      expect(manager.scope).toContain(doc.getXmlFragment(BODY_ROOT))
      for (const root of pageBlockTypes(doc)) expect(manager.scope).toContain(root)
      expect(manager.scope).toContain(doc.getXmlFragment(LABELS_ROOT))
    })

    it('records removing an entry and its label as one step', () => {
      const doc = checklistPage()
      const manager = pageHistory(doc, pageEditor(doc))
      removeEntryWithLabel(doc, 'e1')
      expect(entryShown(doc, 'e1')).toBe(false)
      expect(findLabel(doc, 'e1')).toBeUndefined()
      expect(manager.undoStack).toHaveLength(1)
    })

    it('brings the entry and its label back on one undo, the label\'s id and content as before', () => {
      // FR-CHECK-080
      const doc = checklistPage()
      const manager = pageHistory(doc, pageEditor(doc))
      const before = findLabel(doc, 'e1')
      const stored = before?.toString()
      const content = docOf(before).toJSON()
      expect(stored).toBe(
        '<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label>',
      )
      removeEntryWithLabel(doc, 'e1')

      manager.undo()

      expect(manager.undoStack).toHaveLength(0)
      expect(manager.redoStack).toHaveLength(1)
      expect(entryShown(doc, 'e1')).toBe(true)
      const restored = findLabel(doc, 'e1')
      expect(restored?.getAttribute('id')).toBe('e1')
      expect(restored?.toString()).toBe(stored)
      expect(docOf(restored).toJSON()).toBe(content)
      // Back in its place, before the next entry's label.
      expect(labelsOf(doc).map((label) => label.getAttribute('id'))).toEqual(['e1', 'e2'])
    })

    it('restores the label as a new element, the removed one staying removed', () => {
      const doc = checklistPage()
      const manager = pageHistory(doc, pageEditor(doc))
      const before = findLabel(doc, 'e1') as Y.XmlElement
      const beforeDoc = docOf(before)
      removeEntryWithLabel(doc, 'e1')
      manager.undo()
      const restored = findLabel(doc, 'e1') as Y.XmlElement
      expect(restored).not.toBe(before)
      expect(docOf(restored)).not.toBe(beforeDoc)
      expect(isRemoved(before)).toBe(true)
      expect(isRemoved(beforeDoc)).toBe(true)
    })

    it('removes the entry and its label again on one redo', () => {
      const doc = checklistPage()
      const manager = pageHistory(doc, pageEditor(doc))
      removeEntryWithLabel(doc, 'e1')
      manager.undo()
      manager.redo()
      expect(entryShown(doc, 'e1')).toBe(false)
      expect(findLabel(doc, 'e1')).toBeUndefined()
      expect(entryShown(doc, 'e2')).toBe(true)
      expect(findLabel(doc, 'e2')?.toString()).toBe(
        '<label id="e2"><doc><p>Bread</p></doc></label>',
      )
      expect(manager.undoStack).toHaveLength(1)
      expect(manager.redoStack).toHaveLength(0)
      // And undo after redo brings both back once more.
      manager.undo()
      expect(entryShown(doc, 'e1')).toBe(true)
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label>',
      )
    })
  })

  describe('a label editor binds the doc element of its label', () => {
    it('reads and writes the doc element inside a label, making no root', () => {
      const doc = checklistPage()
      const roots = [...doc.share.keys()].toSorted()
      const editor = labelEditor(docOf(findLabel(doc, 'e1')))
      expect(editor.getText()).toBe('Buy milk')
      typeAtEnd(editor, '!')
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk!</b></p></doc></label>',
      )
      expect([...doc.share.keys()].toSorted()).toEqual(roots)
    })

    it('shows another replica\'s typing in the bound label', () => {
      const doc = checklistPage()
      const editor = labelEditor(docOf(findLabel(doc, 'e1')))
      const peer = new Y.Doc()
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
      const peerText = docOf(findLabel(peer, 'e1')).get(0) as Y.XmlElement
      ;(peerText.get(0) as Y.XmlText).insert(0, 'Go: ')
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), REMOTE_ORIGIN)
      expect(editor.getText()).toBe('Go: Buy milk')
    })

    it('leaves an editor bound to a removed label dead once undo brings the label back', () => {
      // FR-CHECK-082: only unmounting the row keeps a removed label unwritten.
      const doc = checklistPage()
      const manager = pageHistory(doc, pageEditor(doc))
      const old = labelEditor(docOf(findLabel(doc, 'e1')))
      removeEntryWithLabel(doc, 'e1')
      manager.undo()
      const restored = findLabel(doc, 'e1') as Y.XmlElement
      const updates: Uint8Array[] = []
      doc.on('update', (update: Uint8Array) => updates.push(update))

      typeAtEnd(old, '?')

      // The binding still writes, into the removed element: an update goes
      // out, and no reader sees what it holds.
      expect(old.getText()).toBe('Buy milk?')
      expect(updates.length).toBeGreaterThan(0)
      expect(restored.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label>',
      )
      // Nor does the restored label's typing reach the old editor.
      ;((docOf(restored).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, 'Go: ')
      expect(old.getText()).toBe('Buy milk?')
    })

    it('binds an editor keyed by the restored element, which reads and writes it', () => {
      const doc = checklistPage()
      const manager = pageHistory(doc, pageEditor(doc))
      const before = findLabel(doc, 'e1')
      removeEntryWithLabel(doc, 'e1')
      manager.undo()
      // The row's key, the element the entry's id finds, has changed: it
      // mounts a new editor on the new element.
      const restored = findLabel(doc, 'e1') as Y.XmlElement
      expect(restored).not.toBe(before)
      const editor = labelEditor(docOf(restored))
      expect(editor.getText()).toBe('Buy milk')
      typeAtEnd(editor, '!')
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk!</b></p></doc></label>',
      )
    })
  })

  describe('two undo managers over one label', () => {
    it('records typing in a label in both the label editor\'s manager and the page\'s', () => {
      // Every y-prosemirror binding writes under one origin, `ySyncPluginKey`.
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      const label = labelEditor(docOf(findLabel(doc, 'e1')))
      const own = managerOf(label)
      expect(own).not.toBe(page)
      typeAtEnd(label, '!')
      expect(own.undoStack).toHaveLength(1)
      expect(page.undoStack).toHaveLength(1)
    })

    it('leaves a stale step in the page manager when the label editor undoes, so the page\'s next undo takes back an older step as well', () => {
      const doc = checklistPage()
      const body = pageEditor(doc)
      const page = pageHistory(doc, body)
      const label = labelEditor(docOf(findLabel(doc, 'e1')))
      typeAtEnd(body, 'Hello')
      page.stopCapturing()
      typeAtEnd(label, '!')
      expect(page.undoStack).toHaveLength(2)

      label.commands.undo()

      expect(label.getText()).toBe('Buy milk')
      // The label manager's undo is under its own origin, which the page
      // manager does not track: the page still holds the typing's step.
      expect(page.undoStack).toHaveLength(2)

      page.undo()

      // That step changes nothing now, so Yjs drops it and takes back the
      // body's typing in the same call: one undo, the older step gone.
      expect(body.getText()).toBe('')
      expect(page.undoStack).toHaveLength(0)
    })

    it('records typing in a label only in the label editor\'s manager when the page manager skips typing inside labels', () => {
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      skipTypingInLabels(doc, page)
      const label = labelEditor(docOf(findLabel(doc, 'e1')))
      typeAtEnd(label, '!')
      expect(managerOf(label).undoStack).toHaveLength(1)
      expect(page.undoStack).toHaveLength(0)
    })

    it('still records removing an entry and its label as one page step, and undoes and redoes it, when the page manager skips typing inside labels', () => {
      // FR-CHECK-080
      const doc = checklistPage()
      const body = pageEditor(doc)
      const page = pageHistory(doc, body)
      skipTypingInLabels(doc, page)
      typeAtEnd(body, 'Hello')
      page.stopCapturing()
      removeEntryWithLabel(doc, 'e1')
      expect(page.undoStack).toHaveLength(2)

      page.undo()
      expect(entryShown(doc, 'e1')).toBe(true)
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label>',
      )
      expect(body.getText()).toBe('Hello')

      page.redo()
      expect(entryShown(doc, 'e1')).toBe(false)
      expect(findLabel(doc, 'e1')).toBeUndefined()
    })

    it('records adding a label alone as one page step, and undoes and redoes it, when the page manager skips typing inside labels', () => {
      // Only the labels root changes: the transaction adds a child of it.
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      skipTypingInLabels(doc, page)
      doc.transact(() => {
        doc.getXmlFragment(LABELS_ROOT).push([labelElement('e3', [{ insert: 'Eggs' }])])
      }, ySyncPluginKey)
      expect(page.undoStack).toHaveLength(1)

      page.undo()
      expect(findLabel(doc, 'e3')).toBeUndefined()
      expect(labelsOf(doc).map((label) => label.getAttribute('id'))).toEqual(['e1', 'e2'])

      page.redo()
      expect(findLabel(doc, 'e3')?.toString()).toBe(
        '<label id="e3"><doc><p>Eggs</p></doc></label>',
      )
      expect(page.undoStack).toHaveLength(1)
      expect(page.redoStack).toHaveLength(0)
    })

    it('records adding an entry block and its label in one transaction as one page step, and undoes and redoes it, when the page manager skips typing inside labels', () => {
      // FR-CHECK-085: a label is created with its entry, in the same update.
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      skipTypingInLabels(doc, page)
      doc.transact(() => {
        addPageBlocks(pageBlockRoots(doc), [
          { block: { id: 'e3', type: 'entry', checked: false }, parent: 'b2' },
        ])
        doc.getXmlFragment(LABELS_ROOT).push([labelElement('e3', [{ insert: 'Eggs' }])])
      }, ySyncPluginKey)
      expect(entryShown(doc, 'e3')).toBe(true)
      expect(page.undoStack).toHaveLength(1)

      page.undo()
      expect(entryShown(doc, 'e3')).toBe(false)
      expect(findLabel(doc, 'e3')).toBeUndefined()
      expect(entryShown(doc, 'e1')).toBe(true)
      expect(findLabel(doc, 'e1')).toBeDefined()

      page.redo()
      expect(entryShown(doc, 'e3')).toBe(true)
      expect(findLabel(doc, 'e3')?.toString()).toBe(
        '<label id="e3"><doc><p>Eggs</p></doc></label>',
      )
    })

    it('loses a label\'s own steps when undo brings the label back as a new element', () => {
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      skipTypingInLabels(doc, page)
      const label = labelEditor(docOf(findLabel(doc, 'e1')))
      typeAtEnd(label, '!')
      removeEntryWithLabel(doc, 'e1')
      page.undo()
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk!</b></p></doc></label>',
      )
      // The old manager's scope is the removed `doc`: its step reaches nothing.
      expect(managerOf(label).undo()).toBeNull()
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk!</b></p></doc></label>',
      )
    })

    it('keeps typing in a label undoable across the removal and its undo when the label editor borrows the page manager', () => {
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      const label = labelEditor(docOf(findLabel(doc, 'e1')), page)
      expect(managerOf(label)).toBe(page)
      typeAtEnd(label, '!')
      page.stopCapturing()
      expect(page.undoStack).toHaveLength(1)
      removeEntryWithLabel(doc, 'e1')
      expect(page.undoStack).toHaveLength(2)

      page.undo()
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk!</b></p></doc></label>',
      )
      // Yjs follows the removed text to its restored copy.
      page.undo()
      expect(findLabel(doc, 'e1')?.toString()).toBe(
        '<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label>',
      )
    })

    it('stops the page\'s history when a label editor that borrowed the page manager is destroyed', () => {
      const doc = checklistPage()
      const body = pageEditor(doc)
      const page = pageHistory(doc, body)
      const label = labelEditor(docOf(findLabel(doc, 'e1')), page)
      label.destroy()
      // Tiptap's undo plugin destroys the manager it was given.
      typeAtEnd(body, 'Hello')
      expect(page.undoStack).toHaveLength(0)
    })
  })

  describe('another replica\'s changes stay out of this tab\'s history', () => {
    it('records none of another replica\'s changes to the labels root', () => {
      // The core's writes reach the editor's replica the same way, under
      // REMOTE_ORIGIN (`sendPageUpdate`), so no manager takes them either.
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      const peer = new Y.Doc()
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
      peer.transact(() => {
        removeEntryWithLabel(peer, 'e2')
        ;((docOf(findLabel(peer, 'e1')).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(
          0,
          'Go: ',
        )
        peer.getXmlFragment(LABELS_ROOT).push([labelElement('e3', [{ insert: 'Eggs' }])])
      })
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), REMOTE_ORIGIN)
      expect(labelsOf(doc).map((label) => label.getAttribute('id'))).toEqual(['e1', 'e3'])
      expect(page.undoStack).toHaveLength(0)
    })

    it('undoes only this tab\'s removal, keeping another replica\'s label changes made after it', () => {
      const doc = checklistPage()
      const page = pageHistory(doc, pageEditor(doc))
      removeEntryWithLabel(doc, 'e1')
      const peer = new Y.Doc()
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
      ;((docOf(findLabel(peer, 'e2')).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(
        5,
        ' rolls',
      )
      peer.getXmlFragment(LABELS_ROOT).push([labelElement('e3', [{ insert: 'Eggs' }])])
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)), REMOTE_ORIGIN)

      page.undo()

      expect(labelsOf(doc).map((label) => label.toString())).toEqual([
        '<label id="e1"><doc><p>Buy <b>milk</b></p></doc></label>',
        '<label id="e2"><doc><p>Bread rolls</p></doc></label>',
        '<label id="e3"><doc><p>Eggs</p></doc></label>',
      ])
      expect(page.undoStack).toHaveLength(0)
    })
  })
})
