import { beforeAll, describe, expect, it } from 'vitest'
import type { Snapshot } from '@/lib/models/types'
import { initWasm, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'

/*
 * Requirements: concurrent, offline edits through the WASM document API merge
 * at the property/section level without losing unrelated work. This includes
 * checklist membership and checked state, table rows, columns, and cells, page
 * section content and order, and repeated application of the same remote
 * update. The split is deliberate: list membership/ordering lives in the page
 * document while displayed values live in referenced documents.
 */

const ITEM_A = '0190a000-0000-7000-8000-000000000001'
const ITEM_B = '0190a000-0000-7000-8000-000000000002'
const ITEM_C = '0190a000-0000-7000-8000-000000000003'

const TEXT_SECTION = '0190b000-0000-7000-8000-000000000001'
const TABLE_SECTION = '0190b000-0000-7000-8000-000000000002'
const SECOND_TEXT_SECTION = '0190b000-0000-7000-8000-000000000003'
const THIRD_TEXT_SECTION = '0190b000-0000-7000-8000-000000000004'

const STATUS_COLUMN = '0190c000-0000-7000-8000-000000000001'
const OWNER_COLUMN = '0190c000-0000-7000-8000-000000000002'

type Json = Record<string, unknown>

function itemRef(id: string): Json {
  return {
    $ref: id,
    properties: { label: 'title', done: 'done' },
  }
}

function checklistPage(items: string[]): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  document.defineShape('page', JSON.stringify({ checklist: 'array' }))
  setChecklist(document, items)
  return document
}

function setChecklist(document: WasmCrdtDocument, items: string[]): void {
  document.setSection('checklist', JSON.stringify(items.map(itemRef)))
}

function itemDocument(title: string, done: boolean): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  document.setProperty('title', JSON.stringify(title))
  document.setProperty('done', JSON.stringify(done))
  return document
}

function rowDocument(
  title: string,
  status: string,
  owner: string,
): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  document.setProperty('title', JSON.stringify(title))
  document.setProperty('Status', JSON.stringify(status))
  document.setProperty('Owner', JSON.stringify(owner))
  return document
}

function textSection(id: string, value: string): Json {
  return { id, type: 'text', value }
}

function tableColumns(columns: Array<[string, string]>): Json[] {
  return columns.map(([id, name]) => ({ id, name, type: 'string' }))
}

function tableRows(rows: string[]): Json[] {
  return rows.map((row) => ({ $ref: row }))
}

function linkedCells(
  links: Array<[row: string, column: string, path: string]>,
): Json {
  return Object.fromEntries(
    links.map(([row, column, path]) => [
      `${row}|${column}`,
      { $ref: row, path },
    ]),
  )
}

function tableSection(rows: Json[], columns: Json[], cells: Json): Json {
  return {
    id: TABLE_SECTION,
    type: 'table',
    table: { columns, rows, cells },
  }
}

function tablePage(
  rows: string[],
  columns: Array<[string, string]>,
  links: Array<[row: string, column: string, path: string]>,
): WasmCrdtDocument {
  const document = new WasmCrdtDocument()
  document.setPageSections(
    JSON.stringify([
      tableSection(
        tableRows(rows),
        tableColumns(columns),
        linkedCells(links),
      ),
    ]),
  )
  return document
}

function cloneReplica(source: WasmCrdtDocument): WasmCrdtDocument {
  const clone = new WasmCrdtDocument()
  clone.loadSnapshot(source.encodeState())
  return clone
}

/** Exchanges full state, like two clients reconnecting after editing offline. */
function sync(left: WasmCrdtDocument, right: WasmCrdtDocument): void {
  const leftState = left.encodeState()
  const rightState = right.encodeState()
  left.applyUpdate(rightState)
  right.applyUpdate(leftState)
}

function snapshotOf(document: WasmCrdtDocument): Snapshot {
  return parseSnapshot(document)
}

function checklistRefs(document: WasmCrdtDocument): string[] {
  const value = snapshotOf(document).sections.checklist
  if (!Array.isArray(value)) throw new Error('checklist section is not an array')
  return value.map((entry) => (entry as Json).$ref as string)
}

function propertyOf(document: WasmCrdtDocument, name: string): unknown {
  return snapshotOf(document).properties[name]
}

function pageSections(document: WasmCrdtDocument): Json[] {
  return (snapshotOf(document).page_sections ?? []) as unknown as Json[]
}

function pageSectionOf(
  document: WasmCrdtDocument,
  id: string,
): Json | undefined {
  return pageSections(document).find((section) => section.id === id)
}

function tableConfigOf(document: WasmCrdtDocument): Json {
  const config = pageSectionOf(document, TABLE_SECTION)?.table
  if (!config) throw new Error('table section is missing')
  return config as Json
}

function tableRowsOf(document: WasmCrdtDocument): string[] {
  return (tableConfigOf(document).rows as Json[]).map(
    (row) => row.$ref as string,
  )
}

function tableColumnsOf(document: WasmCrdtDocument): string[] {
  return (tableConfigOf(document).columns as Json[]).map(
    (column) => column.id as string,
  )
}

function tableSectionWithRows(
  document: WasmCrdtDocument,
  rows: string[],
): Json {
  const config = tableConfigOf(document)
  return tableSection(
    tableRows(rows),
    config.columns as Json[],
    config.cells as Json,
  )
}

function tableSectionWithColumns(
  document: WasmCrdtDocument,
  columns: Array<[string, string]>,
): Json {
  const config = tableConfigOf(document)
  return tableSection(
    config.rows as Json[],
    tableColumns(columns),
    config.cells as Json,
  )
}

function pageSectionOrder(document: WasmCrdtDocument): string[] {
  return pageSections(document).map((section) => section.id as string)
}

function expectConverged(
  left: WasmCrdtDocument,
  right: WasmCrdtDocument,
): void {
  expect(snapshotOf(left)).toEqual(snapshotOf(right))
}

describe('CRDT conflict resolution through the WASM document API', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('keeps a checked checkbox when another client moves it to the first place', () => {
    const page = checklistPage([ITEM_A, ITEM_B, ITEM_C])
    const item = itemDocument('Buy milk', false)

    const checkingPage = cloneReplica(page)
    const checkingItem = cloneReplica(item)
    const movingPage = cloneReplica(page)
    const movingItem = cloneReplica(item)

    // Client 1 marks the second checkbox.
    checkingItem.setProperty('done', JSON.stringify(true))
    // Client 2 drags the same entry to the top. The order lives on the page
    // document while the checked state lives on the item document.
    setChecklist(movingPage, [ITEM_B, ITEM_A, ITEM_C])

    sync(checkingPage, movingPage)
    sync(checkingItem, movingItem)

    expect(checklistRefs(checkingPage)).toEqual([ITEM_B, ITEM_A, ITEM_C])
    expect(checklistRefs(movingPage)).toEqual([ITEM_B, ITEM_A, ITEM_C])
    expect(propertyOf(checkingItem, 'done')).toBe(true)
    expect(propertyOf(movingItem, 'done')).toBe(true)
    expectConverged(checkingPage, movingPage)
    expectConverged(checkingItem, movingItem)
  })

  it('keeps a checkbox deleted by another client instead of resurrecting it', () => {
    const page = checklistPage([ITEM_A, ITEM_B, ITEM_C])
    const item = itemDocument('Buy milk', false)

    const checkingPage = cloneReplica(page)
    const checkingItem = cloneReplica(item)
    const deletingPage = cloneReplica(page)

    checkingItem.setProperty('done', JSON.stringify(true))
    setChecklist(deletingPage, [ITEM_A, ITEM_C])

    checkingPage.applyUpdate(deletingPage.encodeState())
    deletingPage.applyUpdate(checkingItem.encodeState())

    expect(checklistRefs(checkingPage)).toEqual([ITEM_A, ITEM_C])
    expect(checklistRefs(deletingPage)).toEqual([ITEM_A, ITEM_C])
    expect(propertyOf(checkingItem, 'done')).toBe(true)
    expect(
      JSON.stringify(snapshotOf(checkingPage).sections.checklist),
    ).not.toContain(ITEM_B)
  })

  it('merges incremental updates emitted by individual WASM mutations', () => {
    const page = checklistPage([ITEM_A, ITEM_B, ITEM_C])
    const item = itemDocument('Buy milk', false)

    const checkingPage = cloneReplica(page)
    const checkingItem = cloneReplica(item)
    const movingPage = cloneReplica(page)
    const movingItem = cloneReplica(item)

    // The setters return the update the app sends over the socket. Applying
    // only those bytes models an offline queue being replayed on reconnect.
    const itemUpdate = checkingItem.setProperty('done', JSON.stringify(true))
    const pageUpdate = movingPage.setSection(
      'checklist',
      JSON.stringify([ITEM_B, ITEM_A, ITEM_C].map(itemRef)),
    )

    movingItem.applyUpdate(itemUpdate)
    checkingPage.applyUpdate(pageUpdate)

    expect(checklistRefs(checkingPage)).toEqual([ITEM_B, ITEM_A, ITEM_C])
    expect(checklistRefs(movingPage)).toEqual([ITEM_B, ITEM_A, ITEM_C])
    expect(propertyOf(checkingItem, 'done')).toBe(true)
    expect(propertyOf(movingItem, 'done')).toBe(true)
    expectConverged(checkingPage, movingPage)
    expectConverged(checkingItem, movingItem)
  })

  it('keeps a checked linked item when the source checklist is reordered', () => {
    const source = checklistPage([ITEM_A, ITEM_B, ITEM_C])
    const item = itemDocument('Buy milk', false)

    const checkingSource = cloneReplica(source)
    const checkingItem = cloneReplica(item)
    const movingSource = cloneReplica(source)
    const movingItem = cloneReplica(item)

    checkingItem.setProperty('done', JSON.stringify(true))
    setChecklist(movingSource, [ITEM_B, ITEM_A, ITEM_C])

    sync(checkingSource, movingSource)
    sync(checkingItem, movingItem)

    expect(checklistRefs(checkingSource)).toEqual([ITEM_B, ITEM_A, ITEM_C])
    expect(propertyOf(checkingItem, 'done')).toBe(true)
    expectConverged(checkingSource, movingSource)
  })

  it('merges concurrent checked and label edits on the same item per property', () => {
    const item = itemDocument('Buy milk', false)
    const left = cloneReplica(item)
    const right = cloneReplica(item)

    left.setProperty('done', JSON.stringify(true))
    right.setProperty('title', JSON.stringify('Buy oat milk'))

    sync(left, right)

    expect(propertyOf(left, 'done')).toBe(true)
    expect(propertyOf(left, 'title')).toBe('Buy oat milk')
    expect(propertyOf(right, 'done')).toBe(true)
    expect(propertyOf(right, 'title')).toBe('Buy oat milk')
    expectConverged(left, right)
  })

  it('resolves the same checked property deterministically in either delivery order', () => {
    const item = itemDocument('Buy milk', false)
    const left = cloneReplica(item)
    const right = cloneReplica(item)

    left.setProperty('done', JSON.stringify(true))
    right.setProperty('done', JSON.stringify(false))

    const leftUpdate = left.encodeState()
    const rightUpdate = right.encodeState()

    const leftThenRight = cloneReplica(item)
    leftThenRight.applyUpdate(leftUpdate)
    leftThenRight.applyUpdate(rightUpdate)

    const rightThenLeft = cloneReplica(item)
    rightThenLeft.applyUpdate(rightUpdate)
    rightThenLeft.applyUpdate(leftUpdate)

    expect(propertyOf(leftThenRight, 'done')).toBe(
      propertyOf(rightThenLeft, 'done'),
    )
    expectConverged(leftThenRight, rightThenLeft)
  })

  it('changes a table cell while another client reorders rows', () => {
    const page = tablePage(
      [ITEM_A, ITEM_B, ITEM_C],
      [[STATUS_COLUMN, 'Status']],
      [
        [ITEM_A, STATUS_COLUMN, 'Status'],
        [ITEM_B, STATUS_COLUMN, 'Status'],
        [ITEM_C, STATUS_COLUMN, 'Status'],
      ],
    )
    const row = rowDocument('Alpha', 'Todo', 'Ada')

    const changingPage = cloneReplica(page)
    const changingCell = cloneReplica(row)
    const movingPage = cloneReplica(page)
    const movingRow = cloneReplica(row)

    changingCell.setProperty('Status', JSON.stringify('In progress'))
    movingPage.setPageSection(
      TABLE_SECTION,
      JSON.stringify(tableSectionWithRows(movingPage, [ITEM_B, ITEM_A, ITEM_C])),
    )

    sync(changingPage, movingPage)
    sync(changingCell, movingRow)

    expect(tableRowsOf(changingPage)).toEqual([ITEM_B, ITEM_A, ITEM_C])
    expect(tableRowsOf(movingPage)).toEqual([ITEM_B, ITEM_A, ITEM_C])
    const cells = tableConfigOf(changingPage).cells as Json
    expect(cells[`${ITEM_A}|${STATUS_COLUMN}`]).toEqual({
      $ref: ITEM_A,
      path: 'Status',
    })
    expect(propertyOf(changingCell, 'Status')).toBe('In progress')
    expect(propertyOf(movingRow, 'Status')).toBe('In progress')
    expectConverged(changingPage, movingPage)
    expectConverged(changingCell, movingRow)
  })

  it('changes a table cell while another client reorders columns', () => {
    const page = tablePage(
      [ITEM_A],
      [
        [STATUS_COLUMN, 'Status'],
        [OWNER_COLUMN, 'Owner'],
      ],
      [
        [ITEM_A, STATUS_COLUMN, 'Status'],
        [ITEM_A, OWNER_COLUMN, 'Owner'],
      ],
    )
    const row = rowDocument('Alpha', 'Todo', 'Ada')

    const changingPage = cloneReplica(page)
    const changingCell = cloneReplica(row)
    const movingPage = cloneReplica(page)
    const movingRow = cloneReplica(row)

    changingCell.setProperty('Owner', JSON.stringify('Grace'))
    movingPage.setPageSection(
      TABLE_SECTION,
      JSON.stringify(
        tableSectionWithColumns(movingPage, [
          [OWNER_COLUMN, 'Owner'],
          [STATUS_COLUMN, 'Status'],
        ]),
      ),
    )

    sync(changingPage, movingPage)
    sync(changingCell, movingRow)

    expect(tableColumnsOf(changingPage)).toEqual([
      OWNER_COLUMN,
      STATUS_COLUMN,
    ])
    expect(tableColumnsOf(movingPage)).toEqual([OWNER_COLUMN, STATUS_COLUMN])
    expect(propertyOf(changingCell, 'Owner')).toBe('Grace')
    expect(propertyOf(changingCell, 'Status')).toBe('Todo')
    expectConverged(changingPage, movingPage)
    expectConverged(changingCell, movingRow)
  })

  it('keeps a row removed while another client edits its cell', () => {
    const page = tablePage(
      [ITEM_A, ITEM_B],
      [[STATUS_COLUMN, 'Status']],
      [
        [ITEM_A, STATUS_COLUMN, 'Status'],
        [ITEM_B, STATUS_COLUMN, 'Status'],
      ],
    )
    const row = rowDocument('Beta', 'Todo', 'Grace')

    const removingPage = cloneReplica(page)
    const editingPage = cloneReplica(page)
    const editingRow = cloneReplica(row)

    removingPage.setPageSection(
      TABLE_SECTION,
      JSON.stringify(tableSectionWithRows(removingPage, [ITEM_A])),
    )
    editingRow.setProperty('Status', JSON.stringify('Done'))

    editingPage.applyUpdate(removingPage.encodeState())

    expect(tableRowsOf(editingPage)).toEqual([ITEM_A])
    expect(tableRowsOf(removingPage)).toEqual([ITEM_A])
    expect(propertyOf(editingRow, 'Status')).toBe('Done')
    expectConverged(editingPage, removingPage)
  })

  it('edits a page section while another client moves it', () => {
    const page = new WasmCrdtDocument()
    page.setPageSections(
      JSON.stringify([
        textSection(TEXT_SECTION, 'First'),
        textSection(TABLE_SECTION, 'Second'),
        textSection(SECOND_TEXT_SECTION, 'Third'),
      ]),
    )

    const editingPage = cloneReplica(page)
    const movingPage = cloneReplica(page)

    editingPage.setPageSection(
      TEXT_SECTION,
      JSON.stringify(textSection(TEXT_SECTION, 'Edited first')),
    )
    movingPage.movePageSection(SECOND_TEXT_SECTION, 0)

    sync(editingPage, movingPage)

    const expectedOrder = [SECOND_TEXT_SECTION, TEXT_SECTION, TABLE_SECTION]
    expect(pageSectionOrder(editingPage)).toEqual(expectedOrder)
    expect(pageSectionOrder(movingPage)).toEqual(expectedOrder)
    expect(pageSectionOf(editingPage, TEXT_SECTION)?.value).toBe('Edited first')
    expect(pageSectionOf(movingPage, TEXT_SECTION)?.value).toBe('Edited first')
    expectConverged(editingPage, movingPage)
  })

  it('keeps both sections when two clients insert at the same index', () => {
    const page = new WasmCrdtDocument()
    page.setPageSections(
      JSON.stringify([
        textSection(TEXT_SECTION, 'First'),
        textSection(TABLE_SECTION, 'Second'),
      ]),
    )

    const left = cloneReplica(page)
    const right = cloneReplica(page)

    left.insertPageSection(
      1,
      JSON.stringify(textSection(SECOND_TEXT_SECTION, 'Inserted by left')),
    )
    right.insertPageSection(
      1,
      JSON.stringify(textSection(THIRD_TEXT_SECTION, 'Inserted by right')),
    )

    sync(left, right)

    expect(pageSectionOrder(left)).toHaveLength(4)
    expect([...pageSectionOrder(left)].sort()).toEqual(
      [
        TEXT_SECTION,
        TABLE_SECTION,
        SECOND_TEXT_SECTION,
        THIRD_TEXT_SECTION,
      ].sort(),
    )
    expect(pageSectionOf(left, SECOND_TEXT_SECTION)?.value).toBe(
      'Inserted by left',
    )
    expect(pageSectionOf(left, THIRD_TEXT_SECTION)?.value).toBe(
      'Inserted by right',
    )
    expectConverged(left, right)
  })

  it('removes a page section even when its content is edited concurrently', () => {
    const page = new WasmCrdtDocument()
    page.setPageSections(
      JSON.stringify([
        textSection(TEXT_SECTION, 'First'),
        textSection(TABLE_SECTION, 'Second'),
        textSection(SECOND_TEXT_SECTION, 'Third'),
      ]),
    )

    const removingPage = cloneReplica(page)
    const editingPage = cloneReplica(page)

    removingPage.removePageSection(TABLE_SECTION)
    editingPage.setPageSection(
      TABLE_SECTION,
      JSON.stringify(textSection(TABLE_SECTION, 'Edited')),
    )

    sync(removingPage, editingPage)

    expect(pageSectionOrder(removingPage)).toEqual([
      TEXT_SECTION,
      SECOND_TEXT_SECTION,
    ])
    expect(pageSectionOrder(editingPage)).toEqual([
      TEXT_SECTION,
      SECOND_TEXT_SECTION,
    ])
    expect(pageSectionOf(removingPage, TABLE_SECTION)).toBeUndefined()
    expect(pageSectionOf(editingPage, TABLE_SECTION)).toBeUndefined()
    expectConverged(removingPage, editingPage)
  })

  it('applies the same remote update twice without duplicating state', () => {
    const source = checklistPage([ITEM_A, ITEM_B, ITEM_C])
    const receiver = cloneReplica(source)
    setChecklist(source, [ITEM_B, ITEM_A, ITEM_C])

    const update = source.encodeState()
    receiver.applyUpdate(update)
    const first = snapshotOf(receiver)
    receiver.applyUpdate(update)

    expect(snapshotOf(receiver)).toEqual(first)
    expect(checklistRefs(receiver)).toEqual([ITEM_B, ITEM_A, ITEM_C])
  })

  it('resolves same-section rewrites to one complete checklist without duplicates', () => {
    const page = checklistPage([ITEM_A, ITEM_B, ITEM_C])
    const deletingPage = cloneReplica(page)
    const movingPage = cloneReplica(page)

    // Both edits rewrite the persisted checklist array as one section value.
    // The merge picks one complete array instead of interleaving writers.
    setChecklist(deletingPage, [ITEM_A, ITEM_C])
    setChecklist(movingPage, [ITEM_B, ITEM_A, ITEM_C])

    sync(deletingPage, movingPage)

    const refs = checklistRefs(deletingPage)
    expect([
      JSON.stringify([ITEM_A, ITEM_C]),
      JSON.stringify([ITEM_B, ITEM_A, ITEM_C]),
    ]).toContain(JSON.stringify(refs))
    expect(new Set(refs).size).toBe(refs.length)
    expect(checklistRefs(movingPage)).toEqual(refs)
    expectConverged(deletingPage, movingPage)
  })
})
