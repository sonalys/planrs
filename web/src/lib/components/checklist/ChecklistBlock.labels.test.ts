import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { tick } from 'svelte'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { initWasm } from '@/lib/api/wasm'
import { LABELS_ROOT } from '@/lib/collab/entryLabels.svelte'
import { REMOTE_ORIGIN } from '@/lib/collab/pageBlocks'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import type { DocumentId } from '@/lib/models/ids'
import ChecklistBlock from './ChecklistBlock.svelte'
import { checklistLabelProps, entryRow } from '@/test/checklistLabels'

/*
 * DR-0068 package 5 (steps 5d-1 and 5d-2): a checklist row's label editor
 * binds the `doc` of its entry's first label in `text:labels` (FR-CHECK-079,
 * FR-CHECK-086) and no root of its own, writes typing as it is typed and
 * nothing on blur (FR-CHECK-087), and is keyed by its label so a removal
 * unmounts it before it writes (FR-CHECK-082). A row with no label to bind
 * shows its label's plain text, read-only; a label the editor cannot
 * represent blocks that label only, never the page.
 */

const ENTRY = '0190a000-0000-7000-8000-000000000501' as DocumentId
const user = { name: 'Alice', color: '#ff0000' }

function labelElement(id: string, text: string): Y.XmlElement {
  const run = new Y.XmlText()
  run.insert(0, text)
  const paragraph = new Y.XmlElement(PARAGRAPH_NODE)
  paragraph.insert(0, [run])
  const doc = new Y.XmlElement('doc')
  doc.insert(0, [paragraph])
  const label = new Y.XmlElement('label')
  label.setAttribute('id', id)
  label.insert(0, [doc])
  return label
}

/** The page's document as another replica made it: no history holds it. */
function page(labels: Array<[string, string]>): Y.Doc {
  const source = new Y.Doc()
  source
    .getXmlFragment(LABELS_ROOT)
    .insert(0, labels.map(([id, text]) => labelElement(id, text)))
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE_ORIGIN)
  return doc
}

/** Apply what `change` does to a peer of `doc`, as another person. */
function fromPeer(doc: Y.Doc, change: (peer: Y.Doc) => void): void {
  const peer = new Y.Doc()
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
  const before = Y.encodeStateVector(peer)
  change(peer)
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, before), REMOTE_ORIGIN)
}

/** The updates `doc` makes itself (not another replica's). */
function ownUpdates(doc: Y.Doc): Uint8Array[] {
  const updates: Uint8Array[] = []
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE_ORIGIN) updates.push(update)
  })
  return updates
}

function entry(label: string): ChecklistItemState {
  return {
    key: `block:list:${ENTRY}`,
    index: 0,
    indent: 0,
    targetId: ENTRY,
    mapping: { label: 'label', done: 'checked' },
    values: { label, checked: false },
    labelIsProperty: true,
    label,
    done: false,
    loaded: true,
    status: 'live',
  }
}

function setup(
  doc: Y.Doc,
  label: string,
  onSchemaBlocked: (() => void) | undefined = undefined,
) {
  const awareness = new Awareness(doc)
  const noop = vi.fn()
  const result = render(ChecklistBlock, {
    items: [entry(label)],
    draft: null,
    supported: true,
    labelName: 'Checklist item',
    dragKey: null,
    drop: null,
    dropActive: false,
    reorderable: true,
    canWriteSource: () => true,
    itemCanWrite: () => true,
    collaborationFor: (section: string) => ({
      doc,
      section,
      awareness,
      user,
      onSchemaBlocked,
    }),
    remoteSelections: {},
    linkOptions: [],
    currentUser: null,
    users: [],
    referenceValues: {},
    resolveReferenceValue: async () => '',
    resolveReferencePropertyValue: async () => '',
    openDocumentReference: noop,
    openUser: noop,
    loadReferenceTarget: async () => ({ properties: [], sections: [] }),
    onToggle: noop,
    onIndent: noop,
    onRemove: noop,
    onEnterItem: noop,
    onDraftEnter: noop,
    onDraftLabel: noop,
    onDraftBlur: noop,
    onDraftNavigate: noop,
    onDraftIndent: noop,
    onBackspaceEmptyItem: noop,
    onDraftBackspace: noop,
    onReorderKeydown: noop,
    onReferencesChange: noop,
    onPasteEntries: noop,
    onFocusAdjacent: noop,
    onDragStart: noop,
    onDragEnd: noop,
    onSlotDragOver: noop,
    onSlotDrop: noop,
  })
  return result
}

async function labelEditor(text: string): Promise<HTMLElement> {
  const editor = await screen.findByRole('textbox', { name: 'Checklist item' }, { timeout: 3000 })
  await waitFor(() => expect(editor).toHaveTextContent(text), { timeout: 3000 })
  return editor
}

function labelsXml(doc: Y.Doc): string {
  return doc.getXmlFragment(LABELS_ROOT).toString()
}

describe('a checklist label in text:labels (DR-0068 5d-1)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('binds the doc of its entry\'s label, writes typing there, makes no root, and saves nothing on blur', async () => {
    // FR-CHECK-079, FR-CHECK-087
    const doc = page([[ENTRY, 'Buy milk']])
    const roots = [...doc.share.keys()].toSorted()
    setup(doc, 'Buy milk')
    const editor = await labelEditor('Buy milk')

    await userEvent.click(editor)
    await userEvent.keyboard('!')
    await waitFor(() => expect(labelsXml(doc)).toContain('!'))
    const typed = labelsXml(doc)
    ;(document.activeElement as HTMLElement | null)?.blur()
    await tick()

    expect(labelsXml(doc)).toBe(typed)
    expect([...doc.share.keys()].toSorted()).toEqual(roots)
  })

  it('unmounts the editor when another person removes the label, and writes nothing into it', async () => {
    // FR-CHECK-082
    const doc = page([[ENTRY, 'Buy milk']])
    setup(doc, 'Buy milk')
    const editor = await labelEditor('Buy milk')
    await userEvent.click(editor)
    const updates = ownUpdates(doc)

    fromPeer(doc, (peer) => peer.getXmlFragment(LABELS_ROOT).delete(0, 1))
    await tick()

    expect(editor.isConnected).toBe(false)
    expect(labelsXml(doc)).toBe('')
    expect(updates).toEqual([])
  })

  // FR-CHECK-099
  it('shows an entry with no label to bind as its plain text, read-only, and writes nothing', async () => {
    // DR-0068 5d-2: a view of another page's checklist, or an entry another
    // client left with no label, shows the label as the core reads it.
    const doc = page([])
    const updates = ownUpdates(doc)
    setup(doc, 'Plain <b>text</b>')
    const editor = await labelEditor('Plain <b>text</b>')
    expect(editor.querySelector('b')).toBeNull()
    expect(editor).toHaveAttribute('contenteditable', 'false')
    await userEvent.click(editor)
    await userEvent.keyboard('!')
    await tick()
    expect(editor).toHaveTextContent('Plain <b>text</b>')
    expect(labelsXml(doc)).toBe('')
    expect(updates).toEqual([])
  })

  // FR-CHECK-099
  it('shows a row with no page document as its plain text, read-only, so nothing typed is dropped', async () => {
    // DR-0068 5d-2: with no page document open, nothing would write what is
    // typed in the row.
    const doc = new Y.Doc()
    render(
      ChecklistBlock,
      checklistLabelProps(doc, [entryRow(ENTRY, 'Buy milk')], {
        collaborationFor: () => null,
      }),
    )
    const editor = await labelEditor('Buy milk')
    expect(editor).toHaveAttribute('contenteditable', 'false')
  })

  it('blocks only a label the editor cannot represent, never the page', async () => {
    // DR-0068 5d-2 (the 5d-1 review): the label's binding carries no
    // page-wide block (FR-EDITOR-048 stays the body's).
    const misfit = new Y.XmlElement('label')
    misfit.setAttribute('id', ENTRY)
    const inner = new Y.XmlElement('doc')
    inner.insert(0, [new Y.XmlElement('marquee')])
    misfit.insert(0, [inner])
    const source = new Y.Doc()
    source.getXmlFragment(LABELS_ROOT).insert(0, [misfit])
    const doc = new Y.Doc()
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE_ORIGIN)
    const onSchemaBlocked = vi.fn()
    setup(doc, '', onSchemaBlocked)
    const editor = await screen.findByRole('textbox', { name: 'Checklist item' })
    await waitFor(() => expect(editor).toHaveAttribute('contenteditable', 'false'))
    expect(onSchemaBlocked).not.toHaveBeenCalled()
  })

  it('shows the first of two labels naming the entry, and rebinds when another becomes the first', async () => {
    // FR-CHECK-086
    const doc = page([[ENTRY, 'Second']])
    setup(doc, 'Second')
    const editor = await labelEditor('Second')

    fromPeer(doc, (peer) =>
      peer.getXmlFragment(LABELS_ROOT).insert(0, [labelElement(ENTRY, 'First')]),
    )
    await tick()

    expect(editor.isConnected).toBe(false)
    const first = await labelEditor('First')
    await userEvent.click(first)
    await userEvent.keyboard('!')
    await waitFor(() => {
      const labels = doc.getXmlFragment(LABELS_ROOT).toArray() as Y.XmlElement[]
      expect(labels[0]?.toString()).toContain('!')
      expect(labels[1]?.toString()).not.toContain('!')
    })
  })
})
