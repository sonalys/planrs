import { generateJSON } from '@tiptap/html'
import { vi } from 'vitest'
import { WasmCrdtDocument } from '@/lib/api/wasm'
import { Awareness } from '@/lib/collab/collabAwareness'
import {
  applyRemoteCrdtUpdate,
  notifyCrdtExternalChange,
  onCrdtLocalUpdate,
} from '@/lib/collab/crdtBus'
import { editorSchemaExtensions } from '@/lib/editor/editorSchema'
import { type RawXmlNode, rawXmlTreeFromJson } from '@/lib/editor/schemaFit'
import { PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import type { DocumentId } from '@/lib/models/ids'
import type { ChecklistItemState } from '@/lib/models/page/checklist'

const user = { name: 'Alice', color: '#ff0000' }

export function labelsPage(
  labels: Array<[string, string]>,
  before: (source: WasmCrdtDocument) => void = () => {},
): WasmCrdtDocument {
  const source = new WasmCrdtDocument()
  before(source)
  for (const [id, text] of labels) {
    source.writeLabelPmDocJson(
      id,
      JSON.stringify({
        type: 'doc',
        content: [
          {
            type: PARAGRAPH_NODE,
            content: text ? [{ type: 'text', text }] : [],
          },
        ],
      }),
    )
  }
  const doc = new WasmCrdtDocument()
  doc.loadSnapshot(source.encodeState())
  source.free()
  return doc
}

const labelExtensions = editorSchemaExtensions()

export function labelItems(
  doc: WasmCrdtDocument,
  more: readonly ChecklistItemState[],
): void {
  const added = more.filter((item) => !doc.hasLabel(item.targetId))
  if (added.length === 0) return
  const text = (item: ChecklistItemState): string => {
    try {
      return item.label
    } catch {
      return ''
    }
  }
  for (const item of added) {
    const raw = text(item)
    const json = generateJSON(
      raw.trim() === '' ? '<p></p>' : raw,
      labelExtensions,
    )
    doc.writeLabelPmDocJson(item.targetId, JSON.stringify(json))
  }
  notifyCrdtExternalChange(doc, 'remote')
}

export function checklistDocument(items: readonly ChecklistItemState[] = []) {
  const doc = new WasmCrdtDocument()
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

export function fromPeer(
  doc: WasmCrdtDocument,
  change: (peer: WasmCrdtDocument) => Uint8Array | undefined,
): void {
  const peer = new WasmCrdtDocument()
  peer.loadSnapshot(doc.encodeState())
  const returned = change(peer)
  const update =
    returned instanceof Uint8Array && returned.byteLength > 0
      ? returned
      : peer.encodeState()
  applyRemoteCrdtUpdate(doc, update)
  peer.free()
}

export function ownUpdates(doc: WasmCrdtDocument): Uint8Array[] {
  const updates: Uint8Array[] = []
  onCrdtLocalUpdate(doc, (update) => {
    updates.push(update)
  })
  return updates
}

function renderRawXmlNodes(nodes: readonly RawXmlNode[]): string {
  return nodes
    .map((node) => {
      if (node.kind === 'text') {
        return node.deltas
          .map((delta) => (delta.isString ? (delta.text ?? '') : ''))
          .join('')
      }
      if (node.kind === 'unknown') return ''
      const attrs = Object.entries(node.attrs)
        .map(([key, value]) => ` ${key}="${String(value)}"`)
        .join('')
      return `<${node.tag}${attrs}>${renderRawXmlNodes(node.children)}</${node.tag}>`
    })
    .join('')
}

export function labelsXml(doc: WasmCrdtDocument): string {
  const nodes = rawXmlTreeFromJson(doc.rootRawXmlTreeJson('text:labels'))
  return nodes ? renderRawXmlNodes(nodes) : ''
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
  doc: WasmCrdtDocument,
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
