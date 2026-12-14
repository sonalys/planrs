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
  it('reads a page the tab knows by id, and anything else as stored', () => {
    const page = newDocumentId()
    const { state, id } = pageState(page)
    knowContentTypes((known) => (known === page ? 'page' : undefined))

    const declared = loadedCopy(state, page)
    expect(readsPropertiesById(declared)).toBe(true)
    const unknown = loadedCopy(state, newDocumentId())
    expect(readsPropertiesById(unknown)).toBe(false)
    expect(
      readsPropertiesById(loadedCopy(new Uint8Array(), page, 'note')),
    ).toBe(false)
    expect(id).not.toBe('Status')
  })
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
