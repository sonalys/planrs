import { isDocumentId } from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { WasmAccessControl } from './wasm'

/**
 * Maximum number of parent-document hops resolved for access inheritance.
 * Matches `planrs_auth::MAX_ANCESTORS`.
 */
export const MAX_ANCESTORS = 25

export interface DocumentMetaJson {
  id: string
  content_type: string
  folder: string | null
  parent: string | null
  referrers?: string[]
}

/** The document metadata shape the authorization model understands. */
export function documentMeta(
  id: string,
  properties?: Record<string, unknown>,
): DocumentMetaJson {
  const contentType =
    typeof properties?.content_type === 'string' ? properties.content_type : ''
  // FR-BLOB-022: preserve valid blob referrers so WasmAccessControl evaluates
  // blob read access identically to the server.
  const referrers =
    contentType === 'blob' && Array.isArray(properties?.referrers)
      ? properties.referrers.filter((entry): entry is string =>
          isDocumentId(entry),
        )
      : undefined
  return {
    id,
    content_type: contentType,
    folder: typeof properties?.folder === 'string' ? properties.folder : null,
    parent: typeof properties?.parent === 'string' ? properties.parent : null,
    ...(referrers && referrers.length > 0 ? { referrers } : {}),
  }
}

export function createDocumentAccessControl(
  groups: readonly string[] | null,
  relations: AccessRelation[],
  documents: DocumentMetaJson[],
): WasmAccessControl | null {
  try {
    return new WasmAccessControl(
      JSON.stringify(groups),
      JSON.stringify(relations),
      JSON.stringify(documents),
    )
  } catch {
    return null
  }
}

export interface ReadableDocumentsContext {
  groups?: readonly string[] | null
  relations: AccessRelation[]
  /**
   * Whether `relations` came from a loaded authorization snapshot (including an
   * empty list for a zero-grant user). Only when explicitly `false` does an
   * empty relation list fall back to `source` to preserve pre-load UI states.
   */
  relationsLoaded?: boolean
  isGuest: boolean
  control:
    | (Pick<WasmAccessControl, 'canReadDocument'> &
        Partial<
          Pick<WasmAccessControl, 'canReadDocumentById' | 'hasDocument'>
        >)
    | null
}

/**
 * Keep only the documents this session may read. Sessions without a loaded
 * relation snapshot fall back to the local list; zero-grant users with a loaded
 * empty snapshot and guests are filtered strictly through the access model.
 */
export function filterReadableDocuments(
  source: DocumentSummary[],
  { relations, relationsLoaded, isGuest, control }: ReadableDocumentsContext,
): DocumentSummary[] {
  if (isGuest) return []
  if (!control || (relations.length === 0 && relationsLoaded === false)) {
    // Without a loaded relation snapshot there is nothing to resolve, so keep
    // the local list rather than hiding documents before access loads.
    return source
  }
  return source.filter((document) => {
    try {
      if (
        typeof control.hasDocument === 'function' &&
        typeof control.canReadDocumentById === 'function' &&
        control.hasDocument(document.id)
      ) {
        return control.canReadDocumentById(document.id)
      }
      return control.canReadDocument(
        JSON.stringify(documentMeta(document.id, document.properties)),
      )
    } catch {
      return true
    }
  })
}
