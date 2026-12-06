import * as Y from 'yjs'
import {
  parseSnapshot,
  readBlock,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  readCanvasOverlays,
  writeCanvasOverlay,
} from '@/lib/collab/canvasObjects'
import { normalizePageBlock } from './blockFields'
import { canvasOrders, remappedArrowEnds } from './canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  canvasBlockStoredValue,
  canvasChecklistCopy,
  readCanvasBlock,
} from './canvasBlock'
import { isDocumentId, type DocumentId } from './ids'
import { partSource } from './properties'
import { remapTableRows } from './tableClone'
import type { PageSectionEntry } from './types'

/**
 * Plan a copy of a page together with the documents that exist only as parts
 * of it (FR-DOC-011): the rows of its tables and the objects of its
 * canvases. Each of those gets its own copy, so the duplicate shares nothing
 * editable with the original. Pages that the original merely links to are
 * left shared. A checklist's entries are blocks of the page (DR-0060): they
 * come with the page's state (FR-CHECK-048), one stored pointing at a page
 * among them, read there as a plain entry too (FR-CHECK-092). A list
 * document a checklist stored before names is not read or copied
 * (FR-CHECK-090).
 *
 * A document is a part of the one it is placed under, and of no other
 * (DR-0023): a view of another page's checklist is a link. A table row also
 * names the table it was made for, since a page can hold several.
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
   * FR-TABLE-061: clone the rows made for the table `block` of `from`. A row
   * that is a page of its own, or was made for another table, is a link.
   * `renamed` is the table the copies are made for, when it is not `block`
   * (FR-CANVAS-187: the copy of a table object). Resolves to false when a
   * row placed under `from` cannot be read.
   */
  const cloneRows = async (
    refs: readonly string[],
    block: string,
    renamed?: string,
  ): Promise<boolean> => {
    const rows = refs.filter(isDocumentId)
    const parents = await Promise.all(rows.map((ref) => reader.parentOf(ref)))
    for (const [index, ref] of rows.entries()) {
      if (parents[index] !== from || copies.has(ref)) continue
      const state = await reader.state(ref)
      if (!state) return false
      const row = new WasmCrdtDocument()
      row.loadSnapshot(state)
      if (partSource(parseSnapshot(row).properties) !== block) continue
      const operation = clonePart(ref, from)
      if (renamed === undefined) continue
      const update = merged([
        row.setProperty('source', JSON.stringify(renamed)),
      ])
      if (update) operation.update = update
    }
    return true
  }
  /**
   * FR-CANVAS-187: copy the documents that are parts of block object
   * `objectId`, whose copy `copies` already names: a table's rows and a
   * checklist's list. Resolves to the value of the copy, which names those
   * copies; an image, a link, and a viewed block stay shared. Null when a
   * part cannot be read.
   */
  const cloneBlockParts = async (
    objectId: DocumentId,
    block: CanvasBlockValue,
  ): Promise<CanvasBlockValue | null> => {
    const copy = copies.get(objectId)
    if (!copy) return block
    if (block.type === 'table') {
      const table = block.table
      const read = await cloneRows(
        table.rows.map((row) => row.$ref),
        objectId,
        copy,
      )
      if (!read) return null
      return table.rows.some((row) => copies.has(row.$ref))
        ? { type: 'table', table: remapTableRows(table, copyOf) }
        : block
    }
    return block
  }

  return {
    copies,
    children,
    copyOf,
    cloneRows,
    cloneBlockParts,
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
  for (const [index, stored] of blocks.entries()) {
    // DR-0067: each block is read as the app draws it, a name holding
    // another type as its zero value; a block written back keeps every
    // other name as stored.
    const block = normalizePageBlock(stored)
    if (!block) continue
    if (block.type === 'table' && block.table) {
      const table = block.table
      const read = await parts.cloneRows(
        table.rows.map((row) => row.$ref),
        block.id,
      )
      if (!read) return null
      const changed = table.rows.some((row) => copies.has(row.$ref))
      if (!changed) continue
      updates.push(
        root.setPageBlock(
          index,
          JSON.stringify({
            ...(stored as PageSectionEntry),
            table: remapTableRows(table, copyOf),
          }),
        ),
      )
    }
    if (block.type === 'canvas') {
      // FR-CANVAS-040: the objects made for a canvas are parts of it, as
      // rows are of a table; anything else it lists stays a link. What it
      // lists is its block as changed by the page document (DR-0031).
      const listed = canvasOrders(
        block.canvas?.objects ?? [],
        readCanvasOverlays(replica)[block.id]?.orders,
      ).map(({ id }) => id)
      const read = await parts.cloneRows(listed, block.id)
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
        // FR-CANVAS-187: a copied block object has copies of its parts.
        const value = readCanvasBlock(properties[CANVAS_BLOCK_PROPERTY])
        if (value) {
          const copied = await parts.cloneBlockParts(id, value)
          if (!copied) return null
          if (copied !== value) {
            changes[CANVAS_BLOCK_PROPERTY] = canvasBlockStoredValue(copied)
          }
        }
        const update = merged(
          Object.entries(changes).map(([name, change]) =>
            part.setProperty(name, JSON.stringify(change)),
          ),
        )
        if (update) operation.update = update
        // FR-CANVAS-204: a copied checklist object's entries come with the
        // page's state, inside the checklist block of the original object:
        // that block is keyed to the object's copy.
        // An empty checklist block goes too: the copy writes its own with
        // its first entry (FR-CANVAS-182).
        if (value?.type === 'checklist' && readBlock(root, id) !== null) {
          const entries = readBlocksInside(root, id)
          updates.push(root.removeBlockTrees(JSON.stringify([id])))
          const copied = canvasChecklistCopy(entries, copyOf(id), block.id)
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

export interface CanvasBlockCopyInput extends PartReader {
  /** The block object copied, and the page it is a part of. */
  objectId: DocumentId
  from: DocumentId
  /** Its copy, and the page the copy is a part of. */
  copyId: DocumentId
  to: DocumentId
  block: CanvasBlockValue
  /** What every copy of a part is made with, besides its parent. */
  placement?: Record<string, unknown>
}

/**
 * FR-CANVAS-187: plan the copies of the documents that are parts of a block
 * object, for a copy of the object (a duplicate, or a pasted canvas): a
 * table's rows, made for the copy, and a checklist's list with its entries,
 * as page duplication copies them. Resolves to the copy's block value, which
 * names those copies, and the clones that make them, to go in the batch
 * that makes the copy; an image, a link, and a viewed block stay shared.
 * Null when a part cannot be read.
 */
export async function planCanvasBlockCopy(input: CanvasBlockCopyInput): Promise<{
  block: CanvasBlockValue
  operations: DocumentBatchOperation[]
} | null> {
  const parts = partCopier(input, input.from, input.to, input.placement)
  parts.copies.set(input.objectId, input.copyId)
  const block = await parts.cloneBlockParts(input.objectId, input.block)
  return block ? { block, operations: parts.children } : null
}
