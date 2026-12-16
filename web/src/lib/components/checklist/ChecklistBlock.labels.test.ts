import { render, screen, waitFor } from '@testing-library/svelte'
import userEvent from '@testing-library/user-event'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { tick } from 'svelte'
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
} from '@/lib/collab/collabAwareness'
import {
  initWasm,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { SELECTION_FIELD } from '@/lib/collab/awareness'
import {
  applyRemoteCrdtUpdate,
  onCrdtLocalUpdate,
} from '@/lib/collab/crdtBus'
import { activeSelectionReport } from '@/lib/collab/textSelectionState'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import type { DocumentId } from '@/lib/models/ids'
import ChecklistBlock from './ChecklistBlock.svelte'
import { checklistLabelProps, entryRow } from '@/test/checklistLabels'

const ENTRY = '0190a000-0000-7000-8000-000000000501' as DocumentId
const user = { name: 'Alice', color: '#ff0000' }

function page(labels: Array<[string, string]>): WasmCrdtDocument {
  const source = new WasmCrdtDocument()
  source.setPageBlocks(JSON.stringify([{ id: 'list', type: 'checklist' }]))
  if (labels.length > 0) {
    source.addBlocks(
      JSON.stringify(
        labels.map(([id, text]) => ({
          block: { id, type: 'entry', label: text, checked: false },
          parent: 'list',
        })),
      ),
    )
  }
  const doc = new WasmCrdtDocument()
  doc.loadSnapshot(source.encodeState())
  source.free()
  return doc
}

function fromPeer(
  doc: WasmCrdtDocument,
  change: (peer: WasmCrdtDocument) => Uint8Array,
): void {
  const peer = new WasmCrdtDocument()
  peer.loadSnapshot(doc.encodeState())
  const update = change(peer)
  peer.free()
  applyRemoteCrdtUpdate(doc, update)
}

function ownUpdates(doc: WasmCrdtDocument): Uint8Array[] {
  const updates: Uint8Array[] = []
  onCrdtLocalUpdate(doc, (update) => {
    updates.push(update)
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
  doc: WasmCrdtDocument,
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

describe('a checklist label in text:labels (DR-0068 5d-1)', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it("binds the doc of its entry's label, writes typing there, makes no root, and saves nothing on blur", async () => {
    const doc = page([[ENTRY, 'Buy milk']])
    setup(doc, 'Buy milk')
    const editor = await labelEditor('Buy milk')

    await userEvent.click(editor)
    await userEvent.keyboard('!')
    await waitFor(() => expect(readLabelRichText(doc, ENTRY)).toContain('!'))
    const typed = readLabelRichText(doc, ENTRY)
    ;(document.activeElement as HTMLElement | null)?.blur()
    await tick()

    expect(readLabelRichText(doc, ENTRY)).toBe(typed)
    expect(doc.rootHasContent(`text:checklist:${ENTRY}`)).toBe(false)
    doc.free()
  })

  it('unmounts the editor when another person removes the label, and writes nothing into it', async () => {
    const doc = page([[ENTRY, 'Buy milk']])
    setup(doc, 'Buy milk')
    const editor = await labelEditor('Buy milk')
    await userEvent.click(editor)
    const updates = ownUpdates(doc)

    fromPeer(doc, (peer) => peer.removeBlockTrees(JSON.stringify([ENTRY])))
    await tick()

    expect(editor.isConnected).toBe(false)
    expect(doc.hasLabel(ENTRY)).toBe(false)
    expect(updates).toEqual([])
    doc.free()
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
    expect(doc.hasLabel(ENTRY)).toBe(false)
    expect(updates).toEqual([])
    doc.free()
  })
  it('shows a row with no page document as its plain text, read-only, so nothing typed is dropped', async () => {
    const doc = new WasmCrdtDocument()
    render(
      ChecklistBlock,
      checklistLabelProps(doc, [entryRow(ENTRY, 'Buy milk')], {
        collaborationFor: () => null,
      }),
    )
    const editor = await labelEditor('Buy milk')
    expect(editor).toHaveAttribute('contenteditable', 'false')
    doc.free()
  })

  it('blocks only a label the editor cannot represent, never the page', async () => {
    const source = new WasmCrdtDocument()
    source.writeLabelPmDocJson(
      ENTRY,
      JSON.stringify({ type: 'doc', content: [{ type: 'marquee' }] }),
    )
    const doc = new WasmCrdtDocument()
    doc.loadSnapshot(source.encodeState())
    source.free()
    const onSchemaBlocked = vi.fn()
    setup(doc, '', onSchemaBlocked)
    const editor = await screen.findByRole('textbox', {
      name: 'Checklist item',
    })
    await waitFor(() =>
      expect(editor).toHaveAttribute('contenteditable', 'false'),
    )
    expect(onSchemaBlocked).not.toHaveBeenCalled()
    doc.free()
  })

  it('updates and rebinds cleanly when a remote peer edits or replaces a label', async () => {
    const doc = page([[ENTRY, 'Second']])
    setup(doc, 'Second')
    const editor = await labelEditor('Second')

    fromPeer(doc, (peer) => {
      const bridge = peer.createLabelBridge(ENTRY)
      const update = bridge.replaceChildren(
        [],
        0,
        1,
        JSON.stringify([
          { type: 'p', content: [{ type: 'text', text: 'First' }] },
        ]),
      )
      bridge.free()
      return update
    })
    await waitFor(() => expect(editor).toHaveTextContent('First'))

    await userEvent.click(editor)
    await userEvent.keyboard('!')
    await waitFor(() => expect(readLabelRichText(doc, ENTRY)).toContain('!'))
    doc.free()
  })

  it('places remote carets inline inside checklist paragraphs without duplicating carets on lower rows', async () => {
    const firstId = '0190a000-0000-7000-8000-000000000601' as DocumentId
    const secondId = '0190a000-0000-7000-8000-000000000602' as DocumentId
    const docA = page([
      [firstId, 'First item'],
      [secondId, 'Second item'],
    ])
    const docB = new WasmCrdtDocument()
    docB.loadSnapshot(docA.encodeState())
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
      expect(
        editorsB[1]?.querySelector('.collaboration-selection'),
      ).not.toBeNull()
    })
    expect(editorsA).toHaveLength(2)
    selection?.removeAllRanges()
    docA.free()
    docB.free()
  })
})
