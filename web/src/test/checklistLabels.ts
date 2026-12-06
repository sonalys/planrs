import { vi } from 'vitest'
import { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { LABELS_ROOT } from '@/lib/collab/entryLabels.svelte'
import { REMOTE_ORIGIN } from '@/lib/collab/pageBlocks'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import type { ChecklistItemState } from '@/lib/models/checklist'
import type { DocumentId } from '@/lib/models/ids'

/*
 * DR-0068 5d-1: a page document holding entries' labels in `text:labels`,
 * and checklist rows reading it, for the label editor's tests. Labels are
 * written with the editor's own names until the schema is renamed to the
 * format's (DR-0068 package 5), as the editor writes them.
 */

const user = { name: 'Alice', color: '#ff0000' }

/** `<label id="<id>"><doc><paragraph>text</paragraph></doc></label>`. */
export function labelElement(id: string, text: string): Y.XmlElement {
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

/**
 * A page's document holding `labels`, as another replica made it, so no
 * history holds them; `before` writes anything else first.
 */
export function labelsPage(
  labels: Array<[string, string]>,
  before: (source: Y.Doc) => void = () => {},
): Y.Doc {
  const source = new Y.Doc()
  before(source)
  source
    .getXmlFragment(LABELS_ROOT)
    .insert(0, labels.map(([id, text]) => labelElement(id, text)))
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE_ORIGIN)
  return doc
}

/** Apply what `change` does to a peer of `doc`, as another person. */
export function fromPeer(doc: Y.Doc, change: (peer: Y.Doc) => void): void {
  const peer = new Y.Doc()
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
  const before = Y.encodeStateVector(peer)
  change(peer)
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, before), REMOTE_ORIGIN)
}

/** The updates `doc` makes from now on itself (not another replica's). */
export function ownUpdates(doc: Y.Doc): Uint8Array[] {
  const updates: Uint8Array[] = []
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE_ORIGIN) updates.push(update)
  })
  return updates
}

/** The labels root as XML. */
export function labelsXml(doc: Y.Doc): string {
  return doc.getXmlFragment(LABELS_ROOT).toString()
}

/** The row of entry `id` showing `label` (its field, or its root's text). */
export function entryRow(id: DocumentId, label: string): ChecklistItemState {
  return {
    key: `block:list:${id}`,
    index: 0,
    indent: 0,
    targetId: id,
    mapping: { label: 'label', done: 'checked' },
    values: { label, checked: false },
    labelIsProperty: true,
    label,
    done: false,
    loaded: true,
    status: 'live',
  }
}

/** `ChecklistBlock`'s props for `items` of the page whose document is `doc`. */
export function checklistLabelProps(
  doc: Y.Doc,
  items: ChecklistItemState[],
  overrides: Record<string, unknown> = {},
) {
  const awareness = new Awareness(doc)
  const noop = vi.fn()
  return {
    items,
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
    onSaveLabel: vi.fn(),
    onRemove: vi.fn(),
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
    ...overrides,
  }
}
