import type { DocumentBatchOperation } from '@/lib/api/workspaceSocket'
import { isDocumentId, type DocumentId } from './ids'
import type { TableSectionConfig } from './types'

/**
 * Point a table at the copies of its rows. A cell key is `<row>|<column>`;
 * both it and the cell's own link can name a row that was copied.
 */
export function remapTableRows(
  table: TableSectionConfig,
  copyOf: (ref: string) => string,
): TableSectionConfig {
  const cells = Object.fromEntries(
    Object.entries(table.cells).map(([key, cell]) => {
      const separator = key.indexOf('|')
      const row = separator < 0 ? key : key.slice(0, separator)
      const rest = separator < 0 ? '' : key.slice(separator)
      return [
        `${copyOf(row)}${rest}`,
        { ...cell, $ref: copyOf(cell.$ref) as DocumentId },
      ]
    }),
  )
  return {
    ...table,
    rows: table.rows.map((row) => ({
      ...row,
      $ref: copyOf(row.$ref) as typeof row.$ref,
    })),
    cells,
  }
}

interface TableClonePlan {
  table: TableSectionConfig
  /** One clone per row the table owns; empty when it owns none. */
  operations: DocumentBatchOperation[]
}

/**
 * Plan an independent copy of a table: each row document that was made for
 * the table gets its own copy, and the copy's rows and cells point at those.
 * A page the table merely links to stays shared, as it does when a page is
 * duplicated (FR-DOC-011, FR-TABLE-061).
 */
export function planTableClone(
  table: TableSectionConfig,
  ownsRow: (ref: DocumentId) => boolean,
  newId: () => DocumentId,
  properties: Record<string, unknown>,
  /** A content change for the copy of a row, such as the table it names. */
  updateFor: (ref: DocumentId) => Uint8Array | undefined = () => undefined,
): TableClonePlan {
  const copies = new Map<string, DocumentId>()
  const operations: DocumentBatchOperation[] = []
  for (const row of table.rows) {
    const ref = row.$ref
    if (!isDocumentId(ref) || copies.has(ref) || !ownsRow(ref)) continue
    const id = newId()
    copies.set(ref, id)
    const update = updateFor(ref)
    operations.push({
      id,
      sourceId: ref,
      properties,
      ...(update && update.length > 0 ? { update } : {}),
    })
  }
  if (operations.length === 0) return { table, operations }
  return {
    table: remapTableRows(table, (ref) => copies.get(ref) ?? ref),
    operations,
  }
}
