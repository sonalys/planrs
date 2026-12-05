import { beforeAll, describe, expect, it } from 'vitest'
import {
  removePageProperty,
  writePageProperty,
  writeTableRowProperties,
} from './pagePropertyWrites'
import {
  createProperty,
  declarePage,
  initWasm,
  parseSnapshot,
  projectPropertiesByName,
  propertiesById,
  WasmCrdtDocument,
} from './wasm'

/*
 * Requirements (DR-0068 6a-3b): every writer of a page's property by name
 * goes through one helper. A document not declared a page, every document
 * until the loaders declare pages (6a-3c), is written by name as before. A
 * declared page's user property is written by id: the name resolves to the
 * oldest property carrying it (FR-PROP-094), which is set or removed, and a
 * name no property shows is created; `title`, `source`, and `path` stay by
 * name (FR-PROP-091); a page with a `source`, a table row, stays by name
 * (FR-PROP-101).
 */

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

    // An older property carrying the same name, as a concurrent rename
    // leaves it: the name resolves to it.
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
    // A name no property shows writes nothing.
    expect(removePageProperty(document, 'Status')).toEqual(new Uint8Array())

    // A system key padded with U+FEFF is that key, written by name.
    writePageProperty(document, PAGE, '\uFEFFtitle ', 'Plan')
    expect(projectPropertiesByName(document)).toEqual({ title: 'Plan' })
    expect(propertiesById(document)).toEqual([])
    document.free()
  })

  // FR-PROP-098: a name removed and written again is a new property, its
  // first id kept taken by the removal's tombstone.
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

  it('writes a new table row source first, before an integer-like column', () => {
    const document = declared()
    const updates = writeTableRowProperties(document, {
      title: '',
      '2024': 'x',
      source: 'section',
    })
    expect(updates.length).toBe(3)
    expect(parseSnapshot(document).properties).toEqual({
      source: 'section',
      title: '',
      '2024': 'x',
    })
    expect(propertiesById(document)).toEqual([])
    document.free()
  })

  it('keeps a table row, a page with a source, by name', () => {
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
