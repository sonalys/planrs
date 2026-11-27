import type { AccessRelation, DocumentSummary } from './types'
import { WasmAccessControl } from './wasm'

export interface DocumentMetaJson {
  id: string
  content_type: string
  folder: string | null
  parent: string | null
  private: boolean
}

/** The document metadata shape the authorization model understands. */
export function documentMeta(
  id: string,
  properties?: Record<string, unknown>,
): DocumentMetaJson {
  return {
    id,
    content_type:
      typeof properties?.content_type === 'string'
        ? properties.content_type
        : '',
    folder: typeof properties?.folder === 'string' ? properties.folder : null,
    parent: typeof properties?.parent === 'string' ? properties.parent : null,
    private: properties?.private === true,
  }
}

export function createDocumentAccessControl(
  role: string,
  relations: AccessRelation[],
  documents: DocumentMetaJson[],
): WasmAccessControl | null {
  try {
    return new WasmAccessControl(
      role,
      JSON.stringify(relations),
      JSON.stringify(documents),
    )
  } catch {
    return null
  }
}

export interface ReadableDocumentsContext {
  role?: string
  relations: AccessRelation[]
  isGuest: boolean
  control: Pick<WasmAccessControl, 'canReadDocument'> | null
}

/**
 * Keep only the documents this session may read. Admins see everything, and
 * sessions without a relation snapshot fall back to the local list (guests see
 * nothing until the server sends relations).
 */
export function filterReadableDocuments(
  source: DocumentSummary[],
  { relations, isGuest, control }: ReadableDocumentsContext,
): DocumentSummary[] {
  if (isGuest) return []
  if (!control || relations.length === 0) {
    // Without a relation snapshot we cannot resolve ownership, so keep the
    // local list but never show private documents optimistically.
    return source.filter((document) => document.properties.private !== true)
  }
  return source.filter((document) => {
    try {
      return control.canReadDocument(
        JSON.stringify(documentMeta(document.id, document.properties)),
      )
    } catch {
      return document.properties.private !== true
    }
  })
}
