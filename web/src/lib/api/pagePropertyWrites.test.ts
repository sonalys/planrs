import { beforeAll, describe, expect, it } from 'vitest'
import { removePageProperty, writePageProperty } from './pagePropertyWrites'
import {
  createProperty,
  declarePage,
  initWasm,
  parseSnapshot,
  projectPropertiesByName,
  propertiesById,
  WasmCrdtDocument,
} from './wasm'

const PAGE = '01a24223-0aeb-76e9-8b37-c011d5f64fcc'

function declared(): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  declarePage(document, PAGE)
  return document
}

describe('page property writes', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('writes and removes by name on a document not declared a page', () => {
    const document = new WasmCrdtDocument()
    expect(
      writePageProperty(document, PAGE, 'Status', 'Open').length,
    ).toBeGreaterThan(0)
    expect(parseSnapshot(document).properties).toEqual({ Status: 'Open' })
    expect(propertiesById(document)).toEqual([])
    expect(removePageProperty(document, 'Status').length).toBeGreaterThan(0)
    expect(parseSnapshot(document).properties).toEqual({})
    document.free()
  })

  it('creates, sets the oldest, and removes by id on a declared page', () => {
    const document = declared()
    const created = writePageProperty(document, PAGE, ' Status ', 'Open', 20)
    expect(created.length).toBeGreaterThan(0)
    const [status] = propertiesById(document)
    expect(status).toMatchObject({ name: 'Status', value: 'Open', created: 20 })
    const other = new WasmCrdtDocument()
    declarePage(other, PAGE)
    const older = createProperty(other, PAGE, 'Was', 'older', 10).id
    other.renameProperty(older, 'Status')
    document.applyUpdate(other.encodeState())
    other.free()
    writePageProperty(document, PAGE, 'Status', 'set')
    expect(
      Object.fromEntries(
        propertiesById(document).map(({ id, value }) => [id, value]),
      ),
    ).toEqual({ [older]: 'set', [status?.id ?? 'missing']: 'Open' })

    expect(removePageProperty(document, 'Status').length).toBeGreaterThan(0)
    expect(projectPropertiesByName(document)).toEqual({ Status: 'Open' })
    expect(removePageProperty(document, 'Status').length).toBeGreaterThan(0)
    expect(projectPropertiesByName(document)).toEqual({})
    expect(removePageProperty(document, 'Status')).toEqual(new Uint8Array())
    writePageProperty(document, PAGE, '\uFEFFtitle ', 'Plan')
    expect(projectPropertiesByName(document)).toEqual({ title: 'Plan' })
    expect(propertiesById(document)).toEqual([])
    document.free()
  })
  it('creates a new property for a name removed and written again', () => {
    const document = declared()
    writePageProperty(document, PAGE, 'Status', 'Open', 10)
    const [first] = propertiesById(document)
    removePageProperty(document, 'Status')
    expect(propertiesById(document)).toEqual([])
    writePageProperty(document, PAGE, 'Status', 'Again', 20)
    const [second] = propertiesById(document)
    expect(second).toMatchObject({ name: 'Status', value: 'Again' })
    expect(second?.id).toEqual(expect.any(String))
    expect(second?.id).not.toBe(first?.id)
    expect(projectPropertiesByName(document)).toEqual({ Status: 'Again' })
    document.free()
  })

  it('keeps a part document with a source by name', () => {
    const document = declared()
    writePageProperty(document, PAGE, 'source', 'section')
    writePageProperty(document, PAGE, 'Done', true)
    expect(parseSnapshot(document).properties).toEqual({
      source: 'section',
      Done: true,
    })
    expect(propertiesById(document)).toEqual([])
    document.free()
  })
})
