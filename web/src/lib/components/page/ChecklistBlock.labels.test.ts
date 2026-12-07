import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { tick } from 'svelte'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { initWasm, setLabelsInRootForTests } from '@/lib/api/wasm'
import { LABELS_ROOT, RICH_TEXT_START } from '@/lib/collab/entryLabels.svelte'
import { REMOTE_ORIGIN } from '@/lib/collab/pageBlocks'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import type { ChecklistItemState } from '@/lib/models/checklist'
import type { DocumentId } from '@/lib/models/ids'
import ChecklistBlock from './ChecklistBlock.svelte'

/*
 * DR-0068 package 5 step 5d-1, with the switch on (`setLabelsInRootForTests`):
 * a checklist row's label editor binds the `doc` of its entry's first label
 * in `text:labels` (FR-CHECK-079, FR-CHECK-086) and no root of its own
 * (FR-CHECK-084), writes typing as it is typed and nothing on blur
 * (FR-CHECK-087), is keyed by its label so a removal unmounts it before it
 * writes (FR-CHECK-082), and shows a label still in its field literally until
 * its first edit, which hands the label's XML text form (FR-CHECK-081). With
 * the switch off the row is as it was.
 *
 * The labels are written with the editor's own names until the schema is
 * renamed to the format's (DR-0068 package 5), as the editor writes them.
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

function setup(doc: Y.Doc, label: string) {
  const onSaveLabel = vi.fn()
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
    collaborationFor: (section: string) => ({ doc, section, awareness, user }),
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
    onSaveLabel,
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
  return { ...result, onSaveLabel }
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

  afterEach(() => {
    setLabelsInRootForTests(null)
  })

  it('binds the doc of its entry\'s label, writes typing there, makes no root, and saves nothing on blur', async () => {
    // FR-CHECK-079, FR-CHECK-084, FR-CHECK-087
    setLabelsInRootForTests(true)
    const doc = page([[ENTRY, 'Buy milk']])
    const roots = [...doc.share.keys()].toSorted()
    const { onSaveLabel } = setup(doc, 'Field text')
    const editor = await labelEditor('Buy milk')

    await userEvent.click(editor)
    await userEvent.keyboard('!')
    await waitFor(() => expect(labelsXml(doc)).toContain('!'))
    ;(document.activeElement as HTMLElement | null)?.blur()
    await tick()

    expect(onSaveLabel).not.toHaveBeenCalled()
    expect([...doc.share.keys()].toSorted()).toEqual(roots)
    expect(doc.share.has(`text:checklist:${ENTRY}`)).toBe(false)
  })

  it('unmounts the editor when another person removes the label, and writes nothing into it', async () => {
    // FR-CHECK-082
    setLabelsInRootForTests(true)
    const doc = page([[ENTRY, 'Buy milk']])
    setup(doc, 'Field text')
    const editor = await labelEditor('Buy milk')
    await userEvent.click(editor)
    const updates = ownUpdates(doc)

    fromPeer(doc, (peer) => peer.getXmlFragment(LABELS_ROOT).delete(0, 1))
    await tick()

    expect(editor.isConnected).toBe(false)
    expect(labelsXml(doc)).toBe('')
    expect(updates).toEqual([])
  })

  it('shows a label still in its field literally, and hands its first edit as the label\'s XML text form', async () => {
    // FR-CHECK-081
    setLabelsInRootForTests(true)
    const doc = page([])
    const { onSaveLabel } = setup(doc, '<b>Old</b>')
    const editor = await labelEditor('<b>Old</b>')
    expect(editor.querySelector('b')).toBeNull()
    const updates = ownUpdates(doc)

    await userEvent.click(editor)
    await userEvent.keyboard('!')

    await waitFor(() => expect(onSaveLabel).toHaveBeenCalled())
    const [, xml] = onSaveLabel.mock.calls.at(-1) as [unknown, string]
    expect(xml.startsWith(RICH_TEXT_START)).toBe(true)
    expect(xml).toContain('!')
    expect(xml).toContain('&lt;b&gt;Old&lt;/b&gt;')
    // The editor showing the field writes nothing to the page's text.
    expect(updates).toEqual([])

    // The core writes the label (here as another replica would): the row
    // binds it, and its editor goes on at the caret.
    fromPeer(doc, (peer) =>
      peer.getXmlFragment(LABELS_ROOT).insert(0, [labelElement(ENTRY, 'Stored <b>Old</b>')]),
    )
    await tick()
    expect(editor.isConnected).toBe(false)
    const bound = await labelEditor('Stored <b>Old</b>')
    await waitFor(() => expect(bound.contains(document.activeElement)).toBe(true))
    await userEvent.keyboard('?')
    await waitFor(() => expect(labelsXml(doc)).toContain('?'))
  })

  it('shows the first of two labels naming the entry, and rebinds when another becomes the first', async () => {
    // FR-CHECK-086
    setLabelsInRootForTests(true)
    const doc = page([[ENTRY, 'Second']])
    setup(doc, 'Field text')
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

  it('leaves the row as it was with the switch off: the field shown, saved on blur, the root unread', async () => {
    const doc = page([[ENTRY, 'In the root']])
    const { onSaveLabel } = setup(doc, 'In the field')
    const editor = await labelEditor('In the field')
    await userEvent.click(editor)
    await userEvent.keyboard('!')
    ;(document.activeElement as HTMLElement | null)?.blur()
    await waitFor(() => expect(onSaveLabel).toHaveBeenCalled())
    expect(labelsXml(doc)).not.toContain('!')
  })
})
