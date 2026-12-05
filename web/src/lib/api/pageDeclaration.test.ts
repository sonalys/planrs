import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { newDocumentId } from '@/lib/models/ids'
import { snapshotFromState } from './offline'
import { knowContentTypes, loadedCopy } from './pageDeclaration'
import {
  createProperty,
  declarePage,
  initWasm,
  readsPropertiesById,
  WasmCrdtDocument,
} from './wasm'

/*
 * DR-0068 6a-3c: the browser declares a copy of a page from its row, as the
 * server's loaders do, so a page's properties read as the server sends
 * them: the projection by name.
 */

/** The state of a page `page` holding `Status` by id. */
function pageState(page: string): { state: Uint8Array; id: string } {
  const document = new WasmCrdtDocument()
  try {
    declarePage(document, page)
    const created = createProperty(
      document,
      page,
      'Status',
      { type: 'string', value: 'Open' },
      1,
    )
    return { state: document.encodeState(), id: created.id }
  } finally {
    document.free()
  }
}

describe('a copy declared from its row', () => {
  beforeAll(() => initWasm())

  afterEach(() => knowContentTypes(() => undefined))

  // FR-COLLAB-065, FR-PROP-094
  it('reads a page the tab knows by id, and anything else as stored', () => {
    const page = newDocumentId()
    const { state, id } = pageState(page)
    knowContentTypes((known) => (known === page ? 'page' : undefined))

    const declared = loadedCopy(state, page)
    expect(readsPropertiesById(declared)).toBe(true)
    const unknown = loadedCopy(state, newDocumentId())
    expect(readsPropertiesById(unknown)).toBe(false)
    // Another content type is never declared.
    expect(readsPropertiesById(loadedCopy(new Uint8Array(), page, 'note'))).toBe(
      false,
    )
    expect(id).not.toBe('Status')
  })

  // FR-PROP-094: the local sections of a page give the projection by name,
  // as the server's do, not the stored map keyed by id.
  it('gives the local sections of a page its properties by name', async () => {
    const page = newDocumentId()
    const { state, id } = pageState(page)
    knowContentTypes((known) => (known === page ? 'page' : undefined))

    const snapshot = await snapshotFromState(state, page)

    expect(snapshot.properties).toEqual({
      Status: { type: 'string', value: 'Open' },
    })
    expect(snapshot.properties[id]).toBeUndefined()
    expect(snapshot.propertiesById?.map((property) => property.id)).toEqual([
      id,
    ])
  })
})
