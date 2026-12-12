import { isDocumentId, type DocumentId } from '@/lib/models/ids'

const REFERENCE_KEY = '$ref'
const HTML_REFERENCE_PATTERN =
  /data-doc-ref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi

function addDocumentId(value: string, out: Set<DocumentId>): void {
  if (isDocumentId(value)) out.add(value)
}

/**
 * Every document a snapshot links to: typed reference annotations, checklist
 * entries, view sources, table rows and cells, nested property references, and
 * inline rich-text page links (`data-doc-ref`).
 *
 * The offline cache uses this closure so a page can still render its
 * references, linked checklist, and linked table without the network.
 */
export function linkedDocumentIds(...values: unknown[]): DocumentId[] {
  const ids = new Set<DocumentId>()
  const seen = new Set<object>()

  const visit = (value: unknown): void => {
    if (typeof value === 'string') {
      if (!value.includes('data-doc-ref')) return
      for (const match of value.matchAll(HTML_REFERENCE_PATTERN)) {
        addDocumentId(match[1] ?? match[2] ?? '', ids)
      }
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (!value || typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    const record = value as Record<string, unknown>
    // Unread legacy container payloads (FR-CHECK-090, FR-TABLE-106, FR-CANVAS-234, FR-MAP-003):
    // never pull retired list, table-row, canvas-object, or single-pin map documents offline.
    const unreadKey =
      record.type === 'checklist'
        ? 'checklist'
        : record.type === 'table'
          ? 'table'
          : record.type === 'canvas'
            ? 'canvas'
            : record.type === 'map'
              ? 'map'
              : null
    for (const [key, item] of Object.entries(record)) {
      if (key === unreadKey) continue
      if (key === REFERENCE_KEY && typeof item === 'string') {
        addDocumentId(item, ids)
        continue
      }
      visit(item)
    }
  }

  for (const value of values) visit(value)
  return [...ids]
}
