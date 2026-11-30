import * as Y from 'yjs'
import { parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import { isDocumentId, type DocumentId } from './ids'
import type {
  DocumentSummary,
  PageSectionEntry,
  ReferenceAnnotation,
} from './types'

/**
 * Plan a copy of a page together with the documents that exist only as parts
 * of it (FR-DOC-011): its checklist entries, the lists of checklists pasted
 * into it with their entries, and the rows of its tables. Each of those gets
 * its own copy, so the duplicate shares nothing editable with the original.
 * Pages that the original merely links to are left shared.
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
  summary: (id: DocumentId) => DocumentSummary | null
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
  const copies = new Map<string, DocumentId>()
  const rootCopy = input.newId()
  copies.set(input.rootId, rootCopy)
  const children: DocumentBatchOperation[] = []

  /** A document that exists only as part of `container`, not a page. */
  const partOf = (id: string, container: DocumentId): id is DocumentId => {
    if (!isDocumentId(id) || copies.has(id)) return false
    const properties = input.summary(id)?.properties
    if (!properties) return false
    return (
      properties.checklist_created === true ||
      properties.table_created === true ||
      properties.parent === container
    )
  }
  const copyOf = (id: string): string => copies.get(id) ?? id
  const placement = (id: DocumentId): Record<string, unknown> => {
    const parent = input.summary(id)?.properties.parent
    const copy = typeof parent === 'string' ? copies.get(parent) : undefined
    return copy ? { parent: copy } : {}
  }
  const cloneEntries = (
    annotations: ReferenceAnnotation[],
    container: DocumentId,
  ): ReferenceAnnotation[] =>
    annotations.map((annotation) => {
      if (partOf(annotation.$ref, container)) {
        const id = input.newId()
        copies.set(annotation.$ref, id)
        children.push({
          id,
          sourceId: annotation.$ref,
          properties: placement(annotation.$ref),
        })
      }
      return { ...annotation, $ref: copyOf(annotation.$ref) as DocumentId }
    })

  const updates: Uint8Array[] = []
  if (input.rootTitle !== undefined) {
    updates.push(root.setProperty('title', JSON.stringify(input.rootTitle)))
  }
  const ownList = annotationsOf(snapshot.sections.checklist)
  if (ownList.length > 0) {
    const copied = cloneEntries(ownList, input.rootId)
    if (copied.some((entry, index) => entry.$ref !== ownList[index]?.$ref)) {
      updates.push(root.setSection('checklist', JSON.stringify(copied)))
    }
  }

  const blocks: PageSectionEntry[] = snapshot.blocks ?? []
  for (const [index, block] of blocks.entries()) {
    if (block.type === 'view' && block.view?.section === 'checklist') {
      const listId = block.view.$ref
      if (!partOf(listId, input.rootId)) continue
      const listState = await input.state(listId)
      if (!listState) continue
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
      const copied = cloneEntries(entries, listId)
      const update = merged([
        list.setSection('checklist', JSON.stringify(copied)),
      ])
      if (update) operation.update = update
      updates.push(
        root.setPageBlock(
          index,
          JSON.stringify({ ...block, view: { ...block.view, $ref: listCopy } }),
        ),
      )
      continue
    }
    if (block.type === 'table' && block.table) {
      const table = block.table
      let changed = false
      for (const row of table.rows) {
        if (!partOf(row.$ref, input.rootId)) continue
        const id = input.newId()
        copies.set(row.$ref, id)
        children.push({
          id,
          sourceId: row.$ref,
          properties: placement(row.$ref),
        })
        changed = true
      }
      if (!changed) continue
      const cells = Object.fromEntries(
        Object.entries(table.cells).map(([key, cell]) => {
          // A cell key is `<row>|<column>`; both it and the cell's own link
          // can name a row that was copied.
          const separator = key.indexOf('|')
          const row = separator < 0 ? key : key.slice(0, separator)
          const rest = separator < 0 ? '' : key.slice(separator)
          return [
            `${copyOf(row)}${rest}`,
            { ...cell, $ref: copyOf(cell.$ref) as DocumentId },
          ]
        }),
      )
      updates.push(
        root.setPageBlock(
          index,
          JSON.stringify({
            ...block,
            table: {
              ...table,
              rows: table.rows.map((row) => ({ ...row, $ref: copyOf(row.$ref) })),
              cells,
            },
          }),
        ),
      )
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
