import { getSchema } from '@tiptap/core'
import { generateJSON } from '@tiptap/html'
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap'
import { vi } from 'vitest'
import { Awareness } from '@/lib/collab/collabAwareness'
import * as Y from 'yjs'
import { LABELS_ROOT } from '@/lib/collab/entryLabels.svelte'
import { REMOTE_ORIGIN } from '@/lib/collab/pageBlocks'
import { editorSchemaExtensions } from '@/lib/editor/editorSchema'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import type { DocumentId } from '@/lib/models/ids'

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

export function labelsPage(
  labels: Array<[string, string]>,
  before: (source: Y.Doc) => void = () => {},
): Y.Doc {
  const source = new Y.Doc()
  before(source)
  source.getXmlFragment(LABELS_ROOT).insert(
    0,
    labels.map(([id, text]) => labelElement(id, text)),
  )
  const doc = new Y.Doc()
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source), REMOTE_ORIGIN)
  return doc
}

const labelExtensions = editorSchemaExtensions()
const labelSchema = getSchema(labelExtensions)

function fillLabel(doc: Y.XmlElement, label: string): void {
  const json = generateJSON(
    label.trim() === '' ? '<p></p>' : label,
    labelExtensions,
  )
  prosemirrorJSONToYXmlFragment(labelSchema, json, doc)
}

export function labelItems(
  doc: Y.Doc,
  more: readonly ChecklistItemState[],
): void {
  const root = doc.getXmlFragment(LABELS_ROOT)
  const known = new Set(
    root
      .toArray()
      .map((child) =>
        child instanceof Y.XmlElement ? child.getAttribute('id') : null,
      ),
  )
  const added = more.filter((item) => !known.has(item.targetId))
  if (added.length === 0) return
  const text = (item: ChecklistItemState): string => {
    try {
      return item.label
    } catch {
      return ''
    }
  }
  doc.transact(() => {
    for (const item of added) {
      const inner = new Y.XmlElement('doc')
      const element = new Y.XmlElement('label')
      element.setAttribute('id', item.targetId)
      element.insert(0, [inner])
      root.push([element])
      fillLabel(inner, text(item))
    }
  }, REMOTE_ORIGIN)
}

export function checklistDocument(items: readonly ChecklistItemState[] = []) {
  const doc = new Y.Doc()
  const awareness = new Awareness(doc)
  const label = (more: readonly ChecklistItemState[]): void =>
    labelItems(doc, more)
  label(items)
  return {
    doc,
    label,
    collaborationFor: (section: string) => ({ doc, section, awareness, user }),
  }
}

export function fromPeer(doc: Y.Doc, change: (peer: Y.Doc) => void): void {
  const peer = new Y.Doc()
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc))
  const before = Y.encodeStateVector(peer)
  change(peer)
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, before), REMOTE_ORIGIN)
}

export function ownUpdates(doc: Y.Doc): Uint8Array[] {
  const updates: Uint8Array[] = []
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE_ORIGIN) updates.push(update)
  })
  return updates
}

export function labelsXml(doc: Y.Doc): string {
  return doc.getXmlFragment(LABELS_ROOT).toString()
}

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
