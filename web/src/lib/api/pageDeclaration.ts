import {
  PAGE_CONTENT_TYPE,
  USER_PROFILE_CONTENT_TYPE,
} from '@/lib/models/documentShapes'
import { declarePage, pagesById, WasmCrdtDocument } from './wasm'

type ContentTypeLookup = (id: string) => unknown

let contentTypeOf: ContentTypeLookup = () => undefined

export function knowContentTypes(lookup: ContentTypeLookup): void {
  contentTypeOf = lookup
}

const declared = new WeakSet<WasmCrdtDocument>()

export function declareFromRow(
  document: WasmCrdtDocument,
  id: string,
  contentType: unknown = contentTypeOf(id),
): boolean {
  if (declared.has(document)) return false
  if (
    (contentType !== PAGE_CONTENT_TYPE &&
      contentType !== USER_PROFILE_CONTENT_TYPE) ||
    !pagesById()
  )
    return false
  try {
    declarePage(document, id)
  } catch {
    return false
  }
  declared.add(document)
  return true
}

export function loadedCopy(
  state: Uint8Array,
  id: string,
  contentType: unknown = contentTypeOf(id),
): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  if (state.length > 0) document.loadSnapshot(state)
  declareFromRow(document, id, contentType)
  return document
}
