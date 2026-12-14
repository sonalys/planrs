import { isDocumentId, type DocumentId } from '@/lib/models/ids'

const REFERENCE_KEY = '$ref'
const HTML_REFERENCE_PATTERN = /data-doc-ref\s*=\s*(?:"([^"]+)"|'([^']+)')/gi

function addDocumentId(value: string, out: Set<DocumentId>): void {
  if (isDocumentId(value)) out.add(value)
}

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
