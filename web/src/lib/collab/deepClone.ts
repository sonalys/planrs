import * as Y from 'yjs'
import {
  clearAutomationTraces,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  readCanvasOverlays,
  writeCanvasOverlay,
} from './canvasObjects'
import { normalizePageBlock } from '@/lib/models/page/blockFields'
import { canvasOrders, remappedArrowEnds } from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  canvasChecklistCopy,
  canvasTableCopy,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import { isDocumentId, type DocumentId } from '@/lib/models/ids'
import { partSource } from '@/lib/models/page/properties'

/**
 * Plan a copy of a page together with the documents that exist only as parts
 * of it (FR-DOC-011): the objects of its canvases. Each of those gets its own
 * copy, so the duplicate shares nothing editable with the original. Pages that
 * the original merely links to are left shared. A checklist's entries and a
 * table's columns and plain rows are blocks of the page (DR-0060): they come
 * with the page's state (FR-CHECK-048, FR-TABLE-109). Legacy list documents
 * named by a checklist and legacy `block.table` payloads are unread and
 * untouched (FR-CHECK-090, FR-TABLE-106).
 *
 * A document is a part of the one it is placed under, and of no other
 * (DR-0023): a view of another page's checklist or table is a link.
 *
 * The result is one all-or-nothing batch: the page first, then the documents
 * inside it, each cloned under a new id, with the references between them
 * rewritten to the copies.
 */
export interface DeepCloneInput extends PartReader {
  rootId: DocumentId
  /** Placement and other properties the copy asks for. */
  rootProperties: Record<string, unknown>
  /** Title of the copy, when it differs from the original's. */
  rootTitle?: string
}

/** How a copy reads the documents it copies and names the copies. */
interface PartReader {
  /** Current content of a document, or null when it cannot be read. */
  state: (id: DocumentId) => Promise<Uint8Array | null>
  /** The document `id` is placed under, or null when it has none. */
  parentOf: (id: DocumentId) => Promise<string | null>
  newId: () => DocumentId
}

interface DeepClonePlan {
  rootId: DocumentId
  operations: DocumentBatchOperation[]
}

function merged(updates: Uint8Array[]): Uint8Array | undefined {
  const present = updates.filter((update) => update.length > 0)
  if (present.length === 0) return undefined
  return present.length === 1 ? present[0] : Y.mergeUpdates(present)
}

/**
 * Copies documents that are parts of `from` (DR-0023) as parts of `to`.
 * `copies` maps each original to its copy, starting with `from` itself;
 * `children` holds one clone of each copy, a parent always before its
 * children. Every copy is made with `placement` as well as its parent.
 */
function partCopier(
  reader: PartReader,
  from: DocumentId,
  to: DocumentId,
  placement: Record<string, unknown> = {},
) {
  const copies = new Map<string, DocumentId>([[from, to]])
  const children: DocumentBatchOperation[] = []

  const copyOf = (id: string): string => copies.get(id) ?? id
  /**
   * Clone `source` as a part of the copy of `container`. Left where its
   * source is, the copy would hang under the original.
   */
  const clonePart = (
    source: DocumentId,
    container: DocumentId,
  ): DocumentBatchOperation => {
    const id = reader.newId()
    copies.set(source, id)
    const operation: DocumentBatchOperation = {
      id,
      sourceId: source,
      properties: { ...placement, parent: copies.get(container) ?? to },
    }
    children.push(operation)
    return operation
  }
  /**
   * FR-CANVAS-040: clone the documents made for block `block` of `from`. A
   * document placed elsewhere or made for another block stays a link. Resolves
   * to false when a part placed under `from` cannot be read.
   */
  const cloneParts = async (
    refs: readonly string[],
    block: string,
  ): Promise<boolean> => {
    const ids = refs.filter(isDocumentId)
    const parents = await Promise.all(ids.map((ref) => reader.parentOf(ref)))
    for (const [index, ref] of ids.entries()) {
      if (parents[index] !== from || copies.has(ref)) continue
      const state = await reader.state(ref)
      if (!state) return false
      const part = new WasmCrdtDocument()
      part.loadSnapshot(state)
      if (partSource(parseSnapshot(part).properties) !== block) continue
      clonePart(ref, from)
    }
    return true
  }

  return {
    copies,
    children,
    copyOf,
    cloneParts,
  }
}

export async function planDeepClone(
  input: DeepCloneInput,
): Promise<DeepClonePlan | null> {
  const rootState = await input.state(input.rootId)
  if (!rootState) return null
  const root = new WasmCrdtDocument()
  root.loadSnapshot(rootState)
  const snapshot = parseSnapshot(root)
  // The same state as a Yjs replica, to read and write what the WASM
  // document does not expose.
  const replica = new Y.Doc()
  Y.applyUpdate(replica, rootState)
  const rootCopy = input.newId()
  const parts = partCopier(input, input.rootId, rootCopy)
  const { copies, children, copyOf } = parts

  const updates: Uint8Array[] = []
  if (input.rootTitle !== undefined) {
    updates.push(root.setProperty('title', JSON.stringify(input.rootTitle)))
  }
  const blocks: readonly unknown[] = snapshot.blocks ?? []
  for (const stored of blocks) {
    // DR-0067: each block is read as the app draws it, a name holding
    // another type as its zero value; a block written back keeps every
    // other name as stored.
    const block = normalizePageBlock(stored)
    if (!block) continue
    if (block.type === 'canvas') {
      // FR-CANVAS-040: the objects made for a canvas are parts of it; anything
      // else it lists stays a link. What it lists is its block as changed by
      // the page document (DR-0031).
      const listed = canvasOrders(
        block.canvas?.objects ?? [],
        readCanvasOverlays(replica)[block.id]?.orders,
      ).map(({ id }) => id)
      const read = await parts.cloneParts(listed, block.id)
      if (!read) return null
      if (!listed.some((id) => copies.has(id))) continue
      for (const id of listed) {
        const operation = children.find((child) => child.sourceId === id)
        const state = operation ? await input.state(id) : null
        if (!operation || !state) continue
        const part = new WasmCrdtDocument()
        part.loadSnapshot(state)
        const properties = parseSnapshot(part).properties
        // FR-CANVAS-095: a copied arrow joins the copies of its objects.
        const changes: Record<string, unknown> = remappedArrowEnds(
          properties,
          (end) => copies.get(end),
        )
        const value = readCanvasBlock(properties[CANVAS_BLOCK_PROPERTY])
        const update = merged(
          Object.entries(changes).map(([name, change]) =>
            part.setProperty(name, JSON.stringify(change)),
          ),
        )
        if (update) operation.update = update
        // FR-CANVAS-204, FR-CANVAS-220: a copied checklist or table object's
        // child blocks come with the page's state, inside the block of the
        // original object: that block is re-keyed to the object's copy.
        if (value?.type === 'checklist' && readBlock(root, id) !== null) {
          const entries = readBlocksInside(root, id)
          const labels = new Map<string, string>()
          for (const entry of entries) {
            if (entry.type !== 'entry') continue
            const label = readLabelRichText(root, entry.id)
            if (label !== undefined) labels.set(entry.id, label)
          }
          updates.push(root.removeBlockTrees(JSON.stringify([id])))
          const copied = canvasChecklistCopy(
            entries,
            copyOf(id),
            block.id,
            undefined,
            (entryId) => labels.get(entryId),
          )
          if (copied.length > 0) {
            updates.push(root.addBlocks(JSON.stringify(copied)))
          }
        }
        if (value?.type === 'table' && readBlock(root, id) !== null) {
          const inner = readBlocksInside(root, id)
          updates.push(root.removeBlockTrees(JSON.stringify([id])))
          const copied = canvasTableCopy(inner, copyOf(id), block.id)
          if (copied.length > 0) {
            updates.push(root.addBlocks(JSON.stringify(copied)))
          }
        }
      }
      // The copy lists the copies in the places of their originals, which
      // it no longer lists.
      const before = Y.encodeStateVector(replica)
      const places: Record<string, number | null> = {}
      listed.forEach((id, position) => {
        if (copies.has(id)) places[id] = null
        places[copyOf(id)] = position + 1
      })
      writeCanvasOverlay(replica, block.id, places)
      updates.push(Y.encodeStateAsUpdate(replica, before))
    }
  }

  // FR-AUTO-129: the copy's automations name the copy and its copied
  // rows, never the original.
  updates.push(root.rewriteAutomationIds(JSON.stringify(Object.fromEntries(copies))))
  // FR-AUTO-285: cloned pages start with an empty automation trace ledger.
  updates.push(clearAutomationTraces(root))
  const update = merged(updates)
  return {
    rootId: rootCopy,
    operations: [
      {
        id: rootCopy,
        sourceId: input.rootId,
        properties: input.rootProperties,
        ...(update ? { update } : {}),
      },
      ...children,
    ],
  }
}
