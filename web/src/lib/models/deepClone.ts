import * as Y from 'yjs'
import { parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import { isDocumentId, type DocumentId } from './ids'
import type {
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
  /**
   * The document a referenced list is placed under, when known. Only asked
   * for checklist views, to recognise a list pasted into this page before
   * lists were marked in their own content.
   */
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
  const copies = new Map<string, DocumentId>()
  const rootCopy = input.newId()
  copies.set(input.rootId, rootCopy)
  const children: DocumentBatchOperation[] = []

  const copyOf = (id: string): string => copies.get(id) ?? id
  /**
   * Clone the entries that exist only as parts of a list. What a document is
   * is read from its own content, not from the page list: entries and rows
   * are not listed there, and a page that is not open has none of them loaded.
   */
  const cloneParts = async (
    refs: readonly string[],
    container: DocumentId,
  ): Promise<void> => {
    for (const ref of refs) {
      if (!isDocumentId(ref) || copies.has(ref)) continue
      const state = await input.state(ref)
      if (!state) continue
      const part = new WasmCrdtDocument()
      part.loadSnapshot(state)
      const { properties } = parseSnapshot(part)
      if (
        properties.checklist_created !== true &&
        properties.table_created !== true
      ) {
        // A page the list or table merely links to: stay shared.
        continue
      }
      const id = input.newId()
      copies.set(ref, id)
      // A part sits under the copy of the document that holds it. Left where
      // its source is, it would hang under the original.
      children.push({
        id,
        sourceId: ref,
        properties: { parent: copies.get(container) ?? rootCopy },
      })
    }
  }
  const cloneEntries = async (
    annotations: ReferenceAnnotation[],
    container: DocumentId,
  ): Promise<ReferenceAnnotation[]> => {
    await cloneParts(
      annotations.map((annotation) => annotation.$ref),
      container,
    )
    return annotations.map((annotation) => ({
      ...annotation,
      $ref: copyOf(annotation.$ref) as DocumentId,
    }))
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
    if (block.type === 'view' && block.view?.section === 'checklist') {
      const listId = block.view.$ref
      if (!isDocumentId(listId) || copies.has(listId)) continue
      const listState = await input.state(listId)
      if (!listState) continue
      const list = new WasmCrdtDocument()
      list.loadSnapshot(listState)
      // A list pasted into this page is part of it; a view of another page's
      // checklist is a link and stays one.
      const owned =
        parseSnapshot(list).properties.checklist_list_created === true ||
        (await input.parentOf(listId)) === input.rootId
      if (!owned) continue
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
      await cloneParts(
        table.rows.map((row) => row.$ref),
        input.rootId,
      )
      const changed = table.rows.some((row) => copies.has(row.$ref))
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
