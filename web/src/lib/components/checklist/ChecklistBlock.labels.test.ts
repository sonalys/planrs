import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { tick } from 'svelte'
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from '@/lib/collab/collabAwareness'
import * as Y from 'yjs'
import { initWasm } from '@/lib/api/wasm'
import { SELECTION_FIELD } from '@/lib/collab/awareness'
import { LABELS_ROOT } from '@/lib/collab/entryLabels.svelte'
import { REMOTE_ORIGIN } from '@/lib/collab/pageBlocks'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import type { DocumentId } from '@/lib/models/ids'
import ChecklistBlock from './ChecklistBlock.svelte'
import { checklistLabelProps, entryRow } from '@/test/checklistLabels'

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

function page(labels: Array<[string, string]>): Y.Doc {
  const source = new Y.Doc()
  source.getXmlFragment(LABELS_ROOT).insert(
    0,
    labels.map(([id, text]) => labelElement(id, text)),
  )
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE_ORIGIN)
  return doc
}

function fromPeer(doc: Y.Doc, change: (peer: Y.Doc) => void): void {
  const peer = new Y.Doc()
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
  const before = Y.encodeStateVector(peer)
  change(peer)
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, before), REMOTE_ORIGIN)
}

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
  const editor = await screen.findByRole(
    'textbox',
    { name: 'Checklist item' },
    { timeout: 3000 },
  )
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

  it("binds the doc of its entry's label, writes typing there, makes no root, and saves nothing on blur", async () => {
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
  it('shows an entry with no label to bind as its plain text, read-only, and writes nothing', async () => {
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
  it('shows a row with no page document as its plain text, read-only, so nothing typed is dropped', async () => {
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
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })
    await waitFor(() =>
      expect(editor).toHaveAttribute('contenteditable', 'false'),
    )
    expect(onSchemaBlocked).not.toHaveBeenCalled()
  })

  it('shows the first of two labels naming the entry, and rebinds when another becomes the first', async () => {
    const doc = page([[ENTRY, 'Second']])
    setup(doc, 'Second')
    const editor = await labelEditor('Second')

    fromPeer(doc, (peer) =>
      peer
        .getXmlFragment(LABELS_ROOT)
        .insert(0, [labelElement(ENTRY, 'First')]),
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

  it('places remote carets inline inside checklist paragraphs without duplicating carets on lower rows', async () => {
    const firstId = '0190a000-0000-7000-8000-000000000601' as DocumentId
    const secondId = '0190a000-0000-7000-8000-000000000602' as DocumentId
    const docA = page([
      [firstId, 'First item'],
      [secondId, 'Second item'],
    ])
    const docB = new Y.Doc()
    Y.applyUpdate(docB, Y.encodeStateAsUpdate(docA), REMOTE_ORIGIN)
    const awarenessA = new Awareness(docA)
    const awarenessB = new Awareness(docB)

    const itemsA = [
      entryRow(firstId, 'First item'),
      entryRow(secondId, 'Second item'),
    ]
    const itemsB = [
      entryRow(firstId, 'First item'),
      entryRow(secondId, 'Second item'),
    ]

    const renderedA = render(
      ChecklistBlock,
      checklistLabelProps(docA, itemsA, {
        collaborationFor: (section: string) => ({
          doc: docA,
          section,
          awareness: awarenessA,
          user: { name: 'Alice', color: '#ff0000' },
        }),
      }),
    )
    const renderedB = render(
      ChecklistBlock,
      checklistLabelProps(docB, itemsB, {
        collaborationFor: (section: string) => ({
          doc: docB,
          section,
          awareness: awarenessB,
          user: { name: 'Bob', color: '#0000ff' },
        }),
      }),
    )

    const editorsA = await waitFor(() => {
      const found = [
        ...renderedA.container.querySelectorAll<HTMLElement>(
          '.check-label-editor .rich-text-content',
        ),
      ]
      expect(found).toHaveLength(2)
      expect(found[0]?.textContent).toContain('First item')
      expect(found[1]?.textContent).toContain('Second item')
      return found
    })
    const editorsB = await waitFor(() => {
      const found = [
        ...renderedB.container.querySelectorAll<HTMLElement>(
          '.check-label-editor .rich-text-content',
        ),
      ]
      expect(found).toHaveLength(2)
      expect(found[0]?.textContent).toContain('First item')
      expect(found[1]?.textContent).toContain('Second item')
      return found
    })

    const range = document.createRange()
    range.setStart(renderedA.container, 0)
    range.setEnd(renderedA.container, renderedA.container.childNodes.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    const report = activeSelectionReport()
    expect(report?.parts.length).toBeGreaterThanOrEqual(2)
    awarenessA.setLocalStateField(SELECTION_FIELD, report)
    applyAwarenessUpdate(
      awarenessB,
      encodeAwarenessUpdate(awarenessA, [awarenessA.clientID]),
      'remote',
    )

    await waitFor(() => {
      const caretsB = renderedB.container.querySelectorAll('.collaboration-caret')
      expect(caretsB).toHaveLength(1)
      expect(caretsB[0]?.closest('p')).not.toBeNull()
      expect(caretsB[0]?.parentElement).not.toBe(editorsB[0])
      expect(editorsB[1]?.querySelector('.collaboration-caret')).toBeNull()
      expect(editorsB[1]?.querySelector('.collaboration-selection')).not.toBeNull()
    })
    expect(editorsA).toHaveLength(2)
    selection?.removeAllRanges()
  })
})
