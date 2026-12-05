import { beforeAll, describe, expect, it } from 'vitest'
import {
  createProperty,
  declarePage,
  derivedPropertyId,
  initWasm,
  projectPropertiesByName,
  propertiesById,
  removePropertyById,
  renameProperty,
  setPropertyValue,
  trimPropertyName,
  WasmCrdtDocument,
} from './wasm'

/*
 * Requirements (DR-0068 (l), package 6a-3a): the browser reaches the core's
 * properties by id through `wasm.ts`, one call per value: a page declared
 * reads its properties through the projection and refuses a user property
 * written by name (FR-PROP-091); a create derives its id from the page and
 * the name (FR-COLLAB-066) and refuses a shown name (FR-PROP-100); a
 * rename keeps the id (FR-PROP-088); a removal leaves the id taken
 * (FR-PROP-098); the projection maps a name to the oldest property
 * (FR-PROP-094).
 */

const PAGE = '01a24223-0aeb-76e9-8b37-c011d5f64fcc'

function page(): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  declarePage(document, PAGE)
  return document
}

describe('properties by id through wasm.ts', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('creates, renames, writes, and removes a property by id across copies', () => {
    const mine = page()
    const theirs = page()
    const { id, update } = createProperty(mine, PAGE, ' Status ', 'Open', 5)
    expect(id).toBe(derivedPropertyId(PAGE, 'Status'))
    theirs.applyUpdate(update)
    expect(propertiesById(theirs)).toEqual([
      { id, name: 'Status', created: 5, value: 'Open' },
    ])
    expect(() => createProperty(theirs, PAGE, 'Status', 'x', 6)).toThrow()
    expect(() => setPropertyValue(theirs, id, undefined)).toThrow(TypeError)

    theirs.applyUpdate(renameProperty(mine, id, 'State'))
    theirs.applyUpdate(setPropertyValue(mine, id, 'Done'))
    expect(projectPropertiesByName(theirs)).toEqual({ State: 'Done' })

    theirs.applyUpdate(removePropertyById(mine, id))
    expect(propertiesById(theirs)).toEqual([])
    const again = createProperty(mine, PAGE, 'Status', 'New', 7)
    expect(again.id).not.toBe(id)
  })

  it('reads a declared page by id and refuses a user property by name', () => {
    const document = new WasmCrdtDocument()
    document.setProperty('Old', JSON.stringify('by name'))
    expect(() => declarePage(document, 'no page')).toThrow()
    declarePage(document, PAGE.toUpperCase())
    document.setProperty('title', JSON.stringify('Plan'))
    expect(() => document.setProperty('Status', '"Open"')).toThrow()
    expect(projectPropertiesByName(document)).toEqual({ title: 'Plan' })
  })

  it('trims a name of White_Space and the byte order mark only', () => {
    expect(trimPropertyName('\u0085\uFEFF Status\u3000')).toBe('Status')
    expect(trimPropertyName('\u200BStatus')).toBe('\u200BStatus')
  })
})
