import { isDocumentId } from '@/lib/models/ids'
import type { AccessRelation, DocumentSummary } from '@/lib/models/types'
import { WasmAccessControl } from './wasm'

export const MAX_ANCESTORS = 25

export interface DocumentMetaJson {
  id: string
  content_type: string
  folder: string | null
  parent: string | null
  referrers?: string[]
}

export function documentMeta(
  id: string,
  properties?: Record<string, unknown>,
): DocumentMetaJson {
  const contentType =
    typeof properties?.content_type === 'string' ? properties.content_type : ''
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

  relationsLoaded?: boolean
  isGuest: boolean
  control:
    | (Pick<WasmAccessControl, 'canReadDocument'> &
        Partial<Pick<WasmAccessControl, 'canReadDocumentById' | 'hasDocument'>>)
    | null
}

export function filterReadableDocuments(
  source: DocumentSummary[],
  { relations, relationsLoaded, isGuest, control }: ReadableDocumentsContext,
): DocumentSummary[] {
  if (isGuest) return []
  if (!control || (relations.length === 0 && relationsLoaded === false)) {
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
