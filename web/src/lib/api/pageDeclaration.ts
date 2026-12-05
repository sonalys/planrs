import { declarePage, pagesById, WasmCrdtDocument } from './wasm'

/*
 * DR-0068 6a-3c: every copy the browser builds of a stored document is
 * declared as the server's loaders declare theirs (`declare_from_row`):
 * a document whose row's content type is `page` is declared that page, so
 * its properties are read through the projection by name and its user
 * properties written by id. A table row, a page with a `source`, is
 * declared too: the core reads its `source` at each use and keeps its
 * properties by name (FR-PROP-101). Any other content type is left as it
 * is.
 */

/** The content type of a document's row, as the tab knows it. */
type ContentTypeLookup = (id: string) => unknown

let contentTypeOf: ContentTypeLookup = () => undefined

/**
 * Tells the loaders how to find a document's content type. The app sets
 * it once from the rows it holds (`documents.svelte.ts`); until then, and
 * in code that runs without the app, no copy is declared from its id
 * alone.
 */
export function knowContentTypes(lookup: ContentTypeLookup): void {
  contentTypeOf = lookup
}

/** The content type the tab knows for the document `id`, if any. */
export function knownContentType(id: string): unknown {
  return contentTypeOf(id)
}

/**
 * Declares `document` the page `id` when pages are read by id and its
 * row's content type, `contentType` or the one the tab knows, is `page`.
 * A page id that is no UUID declares nothing rather than stop the load.
 */
export function declareFromRow(
  document: WasmCrdtDocument,
  id: string,
  contentType: unknown = contentTypeOf(id),
): void {
  if (contentType !== 'page' || !pagesById()) return
  try {
    declarePage(document, id)
  } catch {
    // Not a page id the core takes: the copy reads by name.
  }
}

/**
 * A new copy of the document `id` loaded from `state`, declared from its
 * row once loaded, so the page's changes are told from the state it was
 * loaded with, not from an empty one.
 */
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
