import * as Y from 'yjs'
import { parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import {
  readCanvasOverlays,
  writeCanvasOverlay,
} from '@/lib/collab/canvasObjects'
import { canvasOrders, remappedArrowEnds } from './canvas'
import { isDocumentId, type DocumentId } from './ids'
import { partSource } from './properties'
import { remapTableRows } from './tableClone'
import type {
  PageSectionEntry,
  ReferenceAnnotation,
} from './types'

/**
 * Plan a copy of a page together with the documents that exist only as parts
 * of it (FR-DOC-011): its checklist entries, the list of each checklist block
 * with its entries (FR-CHECK-054), and the rows of its tables. Each of those gets
 * its own copy, so the duplicate shares nothing editable with the original.
 * Pages that the original merely links to are left shared.
 *
 * A document is a part of the one it is placed under, and of no other
 * (DR-0023): a view of another page's checklist is a link. A table row also
 * names the table it was made for, since a page can hold several.
 *
 * The result is one all-or-nothing batch: the page first, then the documents
 * inside it, each cloned under a new id, with the references between them
 * rewritten to the copies.
 */
export interface DeepCloneInput {
  rootId: DocumentId
  /** Placement and other properties the copy asks for. */
  rootProperties: Record<string, unknown>
  /** Title of the copy, when it differs from the original's. */
  rootTitle?: string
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

function annotationsOf(value: unknown): ReferenceAnnotation[] {
  if (!Array.isArray(value)) return []
  return value.filter(
    (entry): entry is ReferenceAnnotation =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { $ref?: unknown }).$ref === 'string',
  )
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
  const copies = new Map<string, DocumentId>()
  const rootCopy = input.newId()
  copies.set(input.rootId, rootCopy)
  const children: DocumentBatchOperation[] = []

  const copyOf = (id: string): string => copies.get(id) ?? id
  /**
   * Clone `source` as a part of the copy of `container`. Left where its
   * source is, the copy would hang under the original.
   */
  const clonePart = (source: DocumentId, container: DocumentId): void => {
    const id = input.newId()
    copies.set(source, id)
    children.push({
      id,
      sourceId: source,
      properties: { parent: copies.get(container) ?? rootCopy },
    })
  }
  /**
   * FR-CHECK-048: clone the entries placed under `list`. An entry that points
   * at another page is a link and keeps pointing at it (FR-CHECK-050).
   */
  const cloneEntries = async (
    annotations: ReferenceAnnotation[],
    list: DocumentId,
  ): Promise<ReferenceAnnotation[]> => {
    const refs = annotations
      .map((annotation): string => annotation.$ref)
      .filter(isDocumentId)
    const parents = await Promise.all(refs.map((ref) => input.parentOf(ref)))
    for (const [index, ref] of refs.entries()) {
      if (parents[index] === list && !copies.has(ref)) clonePart(ref, list)
    }
    return annotations.map((annotation) => ({
      ...annotation,
      $ref: copyOf(annotation.$ref) as DocumentId,
    }))
  }
  /**
   * FR-TABLE-061: clone the rows made for the table `block` of the page. A
   * row that is a page of its own, or was made for another table, is a link.
   * Resolves to false when a row of the page cannot be read.
   */
  const cloneRows = async (
    refs: readonly string[],
    block: string,
  ): Promise<boolean> => {
    const rows = refs.filter(isDocumentId)
    const parents = await Promise.all(rows.map((ref) => input.parentOf(ref)))
    for (const [index, ref] of rows.entries()) {
      if (parents[index] !== input.rootId || copies.has(ref)) continue
      const state = await input.state(ref)
      if (!state) return false
      const row = new WasmCrdtDocument()
      row.loadSnapshot(state)
      if (partSource(parseSnapshot(row).properties) !== block) continue
      clonePart(ref, input.rootId)
    }
    return true
  }

  const updates: Uint8Array[] = []
  if (input.rootTitle !== undefined) {
    updates.push(root.setProperty('title', JSON.stringify(input.rootTitle)))
  }
  const ownList = annotationsOf(snapshot.sections.checklist)
  if (ownList.length > 0) {
    const copied = await cloneEntries(ownList, input.rootId)
    if (copied.some((entry, index) => entry.$ref !== ownList[index]?.$ref)) {
      updates.push(root.setSection('checklist', JSON.stringify(copied)))
    }
  }

  const blocks: PageSectionEntry[] = snapshot.blocks ?? []
  for (const [index, block] of blocks.entries()) {
    // FR-CHECK-048, FR-CHECK-054: a checklist block's list is a part of the
    // page, so the copy gets a list of its own. A view is a link to another
    // page's content and is never cloned (FR-CHECK-049).
    if (block.type === 'checklist' && block.checklist) {
      const listId = block.checklist.$ref
      if (!isDocumentId(listId)) continue
      const checklistOf = (list: DocumentId): Uint8Array =>
        root.setPageBlock(
          index,
          JSON.stringify({ ...block, checklist: { $ref: list } }),
        )
      const earlier = copies.get(listId)
      if (earlier) {
        // A second block naming a list that was already copied.
        updates.push(checklistOf(earlier))
        continue
      }
      // DR-0023: only a list placed under this page is a part of it.
      if ((await input.parentOf(listId)) !== input.rootId) continue
      const listState = await input.state(listId)
      // A list of the page that cannot be read cannot be copied, and a copy
      // that kept showing the original's list would not be a duplicate.
      if (!listState) return null
      const list = new WasmCrdtDocument()
      list.loadSnapshot(listState)
      const listCopy = input.newId()
      copies.set(listId, listCopy)
      const operation: DocumentBatchOperation = {
        id: listCopy,
        sourceId: listId,
        properties: { parent: rootCopy },
      }
      // The list goes before its entries: it is their parent.
      children.push(operation)
      const entries = annotationsOf(parseSnapshot(list).sections.checklist)
      const copied = await cloneEntries(entries, listId)
      const update = merged([
        list.setSection('checklist', JSON.stringify(copied)),
      ])
      if (update) operation.update = update
      updates.push(checklistOf(listCopy))
      continue
    }
    if (block.type === 'table' && block.table) {
      const table = block.table
      const read = await cloneRows(
        table.rows.map((row) => row.$ref),
        block.id,
      )
      if (!read) return null
      const changed = table.rows.some((row) => copies.has(row.$ref))
      if (!changed) continue
      updates.push(
        root.setPageBlock(
          index,
          JSON.stringify({ ...block, table: remapTableRows(table, copyOf) }),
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
      const read = await cloneRows(listed, block.id)
      if (!read) return null
      if (!listed.some((id) => copies.has(id))) continue
      // FR-CANVAS-095: a copied arrow joins the copies of its objects.
      for (const id of listed) {
        const operation = children.find((child) => child.sourceId === id)
        const state = operation ? await input.state(id) : null
        if (!operation || !state) continue
        const part = new WasmCrdtDocument()
        part.loadSnapshot(state)
        const ends = remappedArrowEnds(parseSnapshot(part).properties, (end) =>
          copies.get(end),
        )
        const update = merged(
          Object.entries(ends).map(([name, value]) =>
            part.setProperty(name, JSON.stringify(value)),
          ),
        )
        if (update) operation.update = update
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
