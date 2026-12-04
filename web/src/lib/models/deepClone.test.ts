import { beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  parseSnapshot,
  readBlocksInside,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import * as Y from 'yjs'
import { readCanvasOverlays } from '@/lib/collab/canvasObjects'
import { pageBlockRoots } from '@/lib/collab/pageBlocks'
import { arbitraryJson, seededRandom } from '@/test/arbitraryJson'
import { canvasOrders } from './canvas'
import { planCanvasBlockCopy, planDeepClone } from './deepClone'
import { documentId, newColumnId, newSectionId, type DocumentId } from './ids'
import type { CanvasBlockValue } from './canvasBlock'
import type { PageSectionEntry } from './types'

const id = (suffix: string): DocumentId =>
  documentId(`0190a000-0000-7000-8000-0000000${suffix}`)

const page = id('0a001')
const ownEntry = id('0a002')
const linkedPage = id('0a003')
const list = id('0a004')
const listEntry = id('0a005')
const row = id('0a006')
const sharedRow = id('0a007')
const otherPage = id('0a008')
const otherList = id('0a009')
const otherEntry = id('0a00a')
const otherTableRow = id('0a00b')
const strayRow = id('0a00c')

function applied(state: Uint8Array, update: Uint8Array | undefined) {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(state)
  if (update) document.applyUpdate(update)
  return parseSnapshot(document)
}

describe('planDeepClone', () => {
  beforeAll(() => initWasm())

  // FR-DOC-011, FR-CHECK-048, FR-CHECK-049, FR-CHECK-050, FR-CHECK-054,
  // FR-TABLE-061
  it('copies the documents that are parts of the page and keeps linked pages shared', async () => {
    const column = newColumnId()
    const tableBlock = newSectionId()
    const blocks: PageSectionEntry[] = [
      { id: newSectionId(), type: 'text', value: '<p>Intro</p>' },
      { id: newSectionId(), type: 'checklist', checklist: { $ref: list } },
      {
        id: newSectionId(),
        type: 'view',
        view: { $ref: otherList, block: newSectionId() },
      },
      {
        id: tableBlock,
        type: 'table',
        table: {
          columns: [{ id: column, name: 'Name', type: 'string' }],
          rows: [
            { $ref: row },
            { $ref: sharedRow },
            { $ref: otherTableRow },
            { $ref: strayRow },
          ],
          cells: {
            [`${row}|${column}`]: { $ref: row, path: 'title' },
            [`${sharedRow}|${column}`]: { $ref: sharedRow, path: 'title' },
          },
        },
      },
      { id: newSectionId(), type: 'checklist', checklist: { $ref: list } },
    ]
    const root = new WasmCrdtDocument()
    root.defineShape('page', JSON.stringify({ checklist: 'array' }))
    root.setProperty('title', JSON.stringify('Plan'))
    root.setSection(
      'checklist',
      JSON.stringify([
        { $ref: ownEntry, properties: { label: 'title', done: 'done' } },
        { $ref: linkedPage, properties: { label: 'title', done: 'done' } },
      ]),
    )
    root.setPageBlocks(JSON.stringify(blocks))
    const listDocument = new WasmCrdtDocument()
    listDocument.defineShape('page', JSON.stringify({ checklist: 'array' }))
    listDocument.setSection(
      'checklist',
      JSON.stringify([
        { $ref: listEntry, properties: { label: 'title', done: 'done' } },
      ]),
    )
    // A checklist pasted into another page, which this page only views.
    const otherListDocument = new WasmCrdtDocument()
    otherListDocument.defineShape('page', JSON.stringify({ checklist: 'array' }))
    otherListDocument.setSection(
      'checklist',
      JSON.stringify([
        { $ref: otherEntry, properties: { label: 'title', done: 'done' } },
      ]),
    )
    const madeFor = (block: string): Uint8Array => {
      const document = new WasmCrdtDocument()
      document.setProperty('source', JSON.stringify(block))
      return document.encodeState()
    }
    // Entries are recognised by where they are placed, so theirs is not read.
    const states = new Map<DocumentId, Uint8Array>([
      [page, root.encodeState()],
      [list, listDocument.encodeState()],
      [otherList, otherListDocument.encodeState()],
      [row, madeFor(tableBlock)],
      // Made for another table: this table only points at it.
      [otherTableRow, madeFor(newSectionId())],
    ])
    const parents = new Map<DocumentId, string>([
      [ownEntry, page],
      [list, page],
      [row, page],
      [otherTableRow, page],
      // Names this table block but is placed under another page, as the row
      // of a page this one was copied from would be.
      [strayRow, otherPage],
      [listEntry, list],
      // An entry of another checklist that this page's checklist points at.
      [linkedPage, otherPage],
      [otherList, otherPage],
      [otherEntry, otherList],
    ])
    let next = 0
    const fresh = (): DocumentId => {
      next += 1
      return id(`0b${String(next).padStart(3, '0')}`)
    }

    const plan = await planDeepClone({
      rootId: page,
      rootProperties: { folder: 'archive' },
      rootTitle: 'Plan copy',
      state: async (documentId) => states.get(documentId) ?? null,
      parentOf: async (documentId) => parents.get(documentId) ?? null,
      newId: fresh,
    })

    if (!plan) throw new Error('no plan')
    const bySource = new Map(
      plan.operations.map((operation) => [operation.sourceId, operation]),
    )
    // The page first, then every part; pages it links to are not cloned.
    expect(plan.operations[0]).toMatchObject({
      id: plan.rootId,
      sourceId: page,
      properties: { folder: 'archive' },
    })
    expect([...bySource.keys()]).toEqual([page, ownEntry, list, listEntry, row])
    const copy = (source: DocumentId) => bySource.get(source)?.id
    expect(bySource.get(ownEntry)?.properties).toEqual({ parent: plan.rootId })
    expect(bySource.get(list)?.properties).toEqual({ parent: plan.rootId })
    expect(bySource.get(listEntry)?.properties).toEqual({ parent: copy(list) })
    expect(bySource.get(row)?.properties).toEqual({ parent: plan.rootId })
    // A parent is always planned before its children.
    const order = plan.operations.map((operation) => operation.sourceId)
    expect(order.indexOf(list)).toBeLessThan(order.indexOf(listEntry))

    const copied = applied(root.encodeState(), plan.operations[0]?.update)
    expect(copied.properties.title).toBe('Plan copy')
    expect(copied.sections.checklist).toMatchObject([
      { $ref: copy(ownEntry) },
      { $ref: linkedPage },
    ])
    const [, checklist, otherView, table, again] = copied.blocks ?? []
    expect(checklist).toMatchObject({
      type: 'checklist',
      checklist: { $ref: copy(list) },
    })
    // A second block naming the page's list names the one copy of it.
    expect(again?.checklist?.$ref).toBe(copy(list))
    // A view of another page's list is the same list, not a copy of it.
    expect(otherView?.view?.$ref).toBe(otherList)
    expect(table?.table?.rows).toEqual([
      { $ref: copy(row) },
      { $ref: sharedRow },
      { $ref: otherTableRow },
      { $ref: strayRow },
    ])
    expect(table?.table?.cells).toEqual({
      [`${copy(row)}|${column}`]: { $ref: copy(row), path: 'title' },
      [`${sharedRow}|${column}`]: { $ref: sharedRow, path: 'title' },
    })
    const copiedList = applied(
      listDocument.encodeState(),
      bySource.get(list)?.update,
    )
    expect(copiedList.sections.checklist).toMatchObject([
      { $ref: copy(listEntry) },
    ])
  })

  // FR-CHECK-048, FR-CHECK-050, DR-0060
  it('copies a checklist of entry blocks with the page, pointing entries still at their pages', async () => {
    const checklist = newSectionId()
    const root = new WasmCrdtDocument()
    root.defineShape('page', JSON.stringify({ checklist: 'array' }))
    root.insertPageBlock(0, JSON.stringify({ id: checklist, type: 'checklist' }))
    root.addBlocks(
      JSON.stringify([
        {
          block: { id: 'e1', type: 'entry', checked: true, label: '<p>One</p>' },
          parent: checklist,
        },
        {
          block: { id: 'e2', type: 'entry', checked: false, label: 'Two', indent: 1 },
          parent: checklist,
        },
        {
          block: {
            id: 'e3',
            type: 'entry',
            page: { $ref: linkedPage, label: 'title', done: 'done' },
          },
          parent: checklist,
        },
      ]),
    )
    root.setReference(linkedPage, 'properties')
    const states = new Map<DocumentId, Uint8Array>([[page, root.encodeState()]])
    const parents = new Map<DocumentId, string>([[linkedPage, otherPage]])
    let next = 0

    const plan = await planDeepClone({
      rootId: page,
      rootProperties: { folder: 'archive' },
      state: async (documentId) => states.get(documentId) ?? null,
      parentOf: async (documentId) => parents.get(documentId) ?? null,
      newId: () => {
        next += 1
        return id(`0c${String(next).padStart(3, '0')}`)
      },
    })

    if (!plan) throw new Error('no plan')
    // The page alone: its entries are blocks of it, not documents, and the
    // page an entry points at is a link, not a part.
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([page])
    // The copy is the page's state as the server clones it, with the plan's
    // update: the entries, their fields, and the register come with it.
    const copy = new WasmCrdtDocument()
    copy.loadSnapshot(root.encodeState())
    const update = plan.operations[0]?.update
    if (update) copy.applyUpdate(update)
    expect(readBlocksInside(copy, checklist)).toEqual(
      readBlocksInside(root, checklist),
    )
    expect(readBlocksInside(copy, checklist).map(({ label, checked }) => [label, checked])).toEqual([
      ['<p>One</p>', true],
      ['Two', false],
      // A pointing entry's own fields read as their zero values (FR-COLLAB-040).
      ['', false],
    ])
    expect(readBlocksInside(copy, checklist)[2]?.page).toEqual({
      $ref: linkedPage,
      label: 'title',
      done: 'done',
    })
    expect(JSON.parse(copy.references())).toEqual({ [linkedPage]: 'properties' })
  })

  // FR-CHECK-054, FR-CHECK-049
  it('gives each checklist block of the copy its own list and never clones a view', async () => {
    const first = id('0a201')
    const second = id('0a202')
    const firstEntry = id('0a203')
    const viewed = id('0a204')
    const blocks: PageSectionEntry[] = [
      { id: newSectionId(), type: 'checklist', checklist: { $ref: first } },
      { id: newSectionId(), type: 'checklist', checklist: { $ref: second } },
      // A view is always another page's content, even when the list it names
      // is placed under this page.
      {
        id: newSectionId(),
        type: 'view',
        view: { $ref: viewed, block: newSectionId() },
      },
    ]
    const root = new WasmCrdtDocument()
    root.setPageBlocks(JSON.stringify(blocks))
    const listOf = (entries: DocumentId[]): Uint8Array => {
      const document = new WasmCrdtDocument()
      document.defineShape('page', JSON.stringify({ checklist: 'array' }))
      document.setSection(
        'checklist',
        JSON.stringify(
          entries.map(($ref) => ({
            $ref,
            properties: { label: 'title', done: 'done' },
          })),
        ),
      )
      return document.encodeState()
    }
    const states = new Map<DocumentId, Uint8Array>([
      [page, root.encodeState()],
      [first, listOf([firstEntry])],
      [second, listOf([])],
      [viewed, listOf([])],
    ])
    const parents = new Map<DocumentId, string>([
      [first, page],
      [second, page],
      [firstEntry, first],
      [viewed, page],
    ])
    let next = 0
    const plan = await planDeepClone({
      rootId: page,
      rootProperties: {},
      state: async (documentId) => states.get(documentId) ?? null,
      parentOf: async (documentId) => parents.get(documentId) ?? null,
      newId: () => {
        next += 1
        return id(`0d${String(next).padStart(3, '0')}`)
      },
    })

    if (!plan) throw new Error('no plan')
    const bySource = new Map(
      plan.operations.map((operation) => [operation.sourceId, operation]),
    )
    expect([...bySource.keys()]).toEqual([page, first, firstEntry, second])
    const copy = (source: DocumentId) => bySource.get(source)?.id
    expect(bySource.get(first)?.properties).toEqual({ parent: plan.rootId })
    expect(bySource.get(second)?.properties).toEqual({ parent: plan.rootId })
    expect(bySource.get(firstEntry)?.properties).toEqual({
      parent: copy(first),
    })
    const copied = applied(root.encodeState(), plan.operations[0]?.update)
    const [one, two, view] = copied.blocks ?? []
    expect(one?.checklist?.$ref).toBe(copy(first))
    expect(two?.checklist?.$ref).toBe(copy(second))
    expect(copy(first)).not.toBe(copy(second))
    expect(view?.view?.$ref).toBe(viewed)
  })

  // FR-CANVAS-040
  it('copies the objects made for a canvas of the page and keeps the others shared', async () => {
    const canvasBlock = newSectionId()
    const shapeDocument = id('0a101')
    const borrowed = id('0a102')
    const elsewhere = id('0a103')
    const arrowDocument = id('0a104')
    const blocks: PageSectionEntry[] = [
      {
        id: canvasBlock,
        type: 'canvas',
        canvas: {
          objects: [
            { $ref: shapeDocument },
            { $ref: borrowed },
            { $ref: elsewhere },
            { $ref: arrowDocument },
          ],
          height: 300,
        },
      },
    ]
    const root = new WasmCrdtDocument()
    root.setPageBlocks(JSON.stringify(blocks))
    const madeFor = (block: string): Uint8Array => {
      const document = new WasmCrdtDocument()
      document.setProperty('source', JSON.stringify(block))
      return document.encodeState()
    }
    const arrowState = (() => {
      const document = new WasmCrdtDocument()
      document.setProperty('source', JSON.stringify(canvasBlock))
      document.setProperty(
        'start',
        JSON.stringify({ type: 'reference', value: { $ref: shapeDocument } }),
      )
      document.setProperty(
        'end',
        JSON.stringify({ type: 'reference', value: { $ref: borrowed } }),
      )
      return document.encodeState()
    })()
    const states = new Map<DocumentId, Uint8Array>([
      [page, root.encodeState()],
      [arrowDocument, arrowState],
      [shapeDocument, madeFor(canvasBlock)],
      // Made for another canvas of this page.
      [borrowed, madeFor(newSectionId())],
    ])
    const parents = new Map<DocumentId, string>([
      [shapeDocument, page],
      [arrowDocument, page],
      [borrowed, page],
      // Names this canvas but belongs to another page.
      [elsewhere, otherPage],
    ])
    const plan = await planDeepClone({
      rootId: page,
      rootProperties: {},
      state: async (documentId) => states.get(documentId) ?? null,
      parentOf: async (documentId) => parents.get(documentId) ?? null,
      newId: (() => {
        let next = 0
        return () => {
          next += 1
          return id(`0b10${next}`)
        }
      })(),
    })
    if (!plan) throw new Error('no plan')
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([
      page,
      shapeDocument,
      arrowDocument,
    ])
    // FR-CANVAS-095: the copied arrow leaves the copy of its first object
    // and still reaches the object that was not copied.
    const arrowCopy = applied(arrowState, plan.operations[2]?.update)
    expect(arrowCopy.properties.start).toEqual({
      type: 'reference',
      value: { $ref: plan.operations[1]?.id },
    })
    expect(arrowCopy.properties.end).toEqual({
      type: 'reference',
      value: { $ref: borrowed },
    })
    expect(plan.operations[1]?.properties).toEqual({ parent: plan.rootId })
    // DR-0031: the copy lists the copy in the original's place.
    const copy = new Y.Doc()
    Y.applyUpdate(copy, root.encodeState())
    const update = plan.operations[0]?.update
    if (update) Y.applyUpdate(copy, update)
    expect(
      canvasOrders(
        blocks[0]?.canvas?.objects ?? [],
        readCanvasOverlays(copy)[canvasBlock]?.orders,
      ).map(({ id }) => id),
    ).toEqual([
      plan.operations[1]?.id,
      borrowed,
      elsewhere,
      plan.operations[2]?.id,
    ])
  })

  // FR-CANVAS-187
  it('copies the parts of the block objects of a canvas and keeps the image shared', async () => {
    const canvasBlock = newSectionId()
    const column = newColumnId()
    const tableObject = id('0a301')
    const checklistObject = id('0a302')
    const imageObject = id('0a303')
    const objectRow = id('0a304')
    const objectList = id('0a305')
    const objectEntry = id('0a306')
    const tableValue = {
      type: 'table',
      table: {
        columns: [{ id: column, name: 'Name', type: 'string' }],
        rows: [{ $ref: objectRow }, { $ref: linkedPage }],
        cells: {
          [`${objectRow}|${column}`]: { $ref: objectRow, path: 'title' },
        },
      },
    }
    const imageValue = { type: 'image', image: { blob: 'blob-1', alt: 'Plan' } }
    const root = new WasmCrdtDocument()
    root.setPageBlocks(
      JSON.stringify([
        {
          id: canvasBlock,
          type: 'canvas',
          canvas: {
            objects: [
              { $ref: tableObject },
              { $ref: checklistObject },
              { $ref: imageObject },
            ],
          },
        },
      ] satisfies PageSectionEntry[]),
    )
    const documentWith = (properties: Record<string, unknown>): Uint8Array => {
      const document = new WasmCrdtDocument()
      for (const [name, value] of Object.entries(properties)) {
        document.setProperty(name, JSON.stringify(value))
      }
      return document.encodeState()
    }
    const listDocument = new WasmCrdtDocument()
    listDocument.defineShape('page', JSON.stringify({ checklist: 'array' }))
    listDocument.setSection(
      'checklist',
      JSON.stringify([
        { $ref: objectEntry, properties: { label: 'title', done: 'done' } },
      ]),
    )
    // The list was made for the checklist object (FR-CANVAS-186).
    listDocument.setProperty('source', JSON.stringify(checklistObject))
    const rowState = documentWith({ source: tableObject, title: 'Row' })
    const states = new Map<DocumentId, Uint8Array>([
      [page, root.encodeState()],
      [tableObject, documentWith({ source: canvasBlock, block: tableValue })],
      [
        checklistObject,
        documentWith({
          source: canvasBlock,
          block: { type: 'checklist', checklist: { $ref: objectList } },
        }),
      ],
      [imageObject, documentWith({ source: canvasBlock, block: imageValue })],
      [objectRow, rowState],
      [objectList, listDocument.encodeState()],
    ])
    const parents = new Map<DocumentId, string>([
      [tableObject, page],
      [checklistObject, page],
      [imageObject, page],
      [objectRow, page],
      [objectList, page],
      [objectEntry, objectList],
      [linkedPage, otherPage],
    ])
    let next = 0
    const plan = await planDeepClone({
      rootId: page,
      rootProperties: {},
      state: async (documentId) => states.get(documentId) ?? null,
      parentOf: async (documentId) => parents.get(documentId) ?? null,
      newId: () => {
        next += 1
        return id(`0e${String(next).padStart(3, '0')}`)
      },
    })

    if (!plan) throw new Error('no plan')
    const bySource = new Map(
      plan.operations.map((operation) => [operation.sourceId, operation]),
    )
    const copy = (source: DocumentId) => bySource.get(source)?.id
    // The page, its objects, then the parts of the objects: a list before
    // its entries. The page a row links to is not copied.
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([
      page,
      tableObject,
      checklistObject,
      imageObject,
      objectRow,
      objectList,
      objectEntry,
    ])
    expect(bySource.get(objectRow)?.properties).toEqual({ parent: plan.rootId })
    expect(bySource.get(objectList)?.properties).toEqual({ parent: plan.rootId })
    expect(bySource.get(objectEntry)?.properties).toEqual({
      parent: copy(objectList),
    })
    // The copied row is made for the copy of its table object.
    expect(
      applied(rowState, bySource.get(objectRow)?.update).properties,
    ).toMatchObject({ source: copy(tableObject), title: 'Row' })
    const blockOf = (source: DocumentId) =>
      applied(states.get(source) as Uint8Array, bySource.get(source)?.update)
        .properties.block
    expect(blockOf(tableObject)).toEqual({
      ...tableValue,
      table: {
        ...tableValue.table,
        rows: [{ $ref: copy(objectRow) }, { $ref: linkedPage }],
        cells: {
          [`${copy(objectRow)}|${column}`]: {
            $ref: copy(objectRow),
            path: 'title',
          },
        },
      },
    })
    expect(blockOf(checklistObject)).toEqual({
      type: 'checklist',
      checklist: { $ref: copy(objectList) },
    })
    expect(blockOf(imageObject)).toEqual(imageValue)
    expect(
      applied(listDocument.encodeState(), bySource.get(objectList)?.update)
        .sections.checklist,
    ).toMatchObject([{ $ref: copy(objectEntry) }])
  })

  // FR-CANVAS-187
  it('plans nothing when a part of a block object cannot be read', async () => {
    const canvasBlock = newSectionId()
    const object = id('0a311')
    const root = new WasmCrdtDocument()
    root.setPageBlocks(
      JSON.stringify([
        { id: canvasBlock, type: 'canvas', canvas: { objects: [{ $ref: object }] } },
      ] satisfies PageSectionEntry[]),
    )
    const objectDocument = new WasmCrdtDocument()
    objectDocument.setProperty('source', JSON.stringify(canvasBlock))
    objectDocument.setProperty(
      'block',
      JSON.stringify({ type: 'checklist', checklist: { $ref: list } }),
    )
    const states = new Map<DocumentId, Uint8Array>([
      [page, root.encodeState()],
      [object, objectDocument.encodeState()],
    ])
    expect(
      await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async (documentId) => states.get(documentId) ?? null,
        parentOf: async () => page,
        newId: () => id('0c004'),
      }),
    ).toBeNull()
  })

  // FR-DOC-011
  it('plans nothing when a list of the page cannot be read', async () => {
    const root = new WasmCrdtDocument()
    root.setPageBlocks(
      JSON.stringify([
        { id: newSectionId(), type: 'checklist', checklist: { $ref: list } },
      ] satisfies PageSectionEntry[]),
    )
    const state = root.encodeState()
    expect(
      await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async (documentId) => (documentId === page ? state : null),
        parentOf: async () => page,
        newId: () => id('0c002'),
      }),
    ).toBeNull()
  })

  // FR-TABLE-061
  it('plans nothing when a row of the page cannot be read', async () => {
    const root = new WasmCrdtDocument()
    root.setPageBlocks(
      JSON.stringify([
        {
          id: newSectionId(),
          type: 'table',
          table: { columns: [], rows: [{ $ref: row }], cells: {} },
        },
      ] satisfies PageSectionEntry[]),
    )
    const state = root.encodeState()
    expect(
      await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async (documentId) => (documentId === page ? state : null),
        parentOf: async () => page,
        newId: () => id('0c003'),
      }),
    ).toBeNull()
  })

  it('plans nothing when the page cannot be read', async () => {
    expect(
      await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async () => null,
        parentOf: async () => null,
        newId: () => id('0c001'),
      }),
    ).toBeNull()
  })
})

describe('planCanvasBlockCopy', () => {
  beforeAll(() => initWasm())

  const object = id('0f001')
  const objectCopy = id('0f002')
  const placement = { content_type: 'page' }
  const fresh = () => {
    let next = 0
    return () => {
      next += 1
      return id(`0f1${String(next).padStart(2, '0')}`)
    }
  }

  // FR-CANVAS-187
  it('makes copies of the rows of a table object for its copy', async () => {
    const column = newColumnId()
    const madeFor = (owner: string): Uint8Array => {
      const document = new WasmCrdtDocument()
      document.setProperty('source', JSON.stringify(owner))
      return document.encodeState()
    }
    const states = new Map<DocumentId, Uint8Array>([
      [row, madeFor(object)],
      // Made for another table object of the page: a link.
      [otherTableRow, madeFor(id('0f003'))],
    ])
    const table = {
      columns: [{ id: column, name: 'Name', type: 'string' as const }],
      rows: [{ $ref: row }, { $ref: otherTableRow }],
      cells: { [`${row}|${column}`]: { $ref: row, path: 'title' } },
    }
    const planned = await planCanvasBlockCopy({
      objectId: object,
      copyId: objectCopy,
      from: page,
      to: page,
      block: { type: 'table', table },
      placement,
      state: async (documentId) => states.get(documentId) ?? null,
      parentOf: async () => page,
      newId: fresh(),
    })

    if (!planned) throw new Error('no plan')
    const [operation] = planned.operations
    expect(planned.operations).toHaveLength(1)
    expect(operation).toMatchObject({
      sourceId: row,
      properties: { content_type: 'page', parent: page },
    })
    expect(
      applied(states.get(row) as Uint8Array, operation?.update).properties
        .source,
    ).toBe(objectCopy)
    expect(planned.block).toEqual({
      type: 'table',
      table: {
        ...table,
        rows: [{ $ref: operation?.id }, { $ref: otherTableRow }],
        cells: {
          [`${operation?.id}|${column}`]: { $ref: operation?.id, path: 'title' },
        },
      },
    })
  })

  // FR-CANVAS-187
  it('makes a copy of the list of a checklist object with its entries', async () => {
    const listDocument = new WasmCrdtDocument()
    listDocument.defineShape('page', JSON.stringify({ checklist: 'array' }))
    listDocument.setSection(
      'checklist',
      JSON.stringify([
        { $ref: listEntry, properties: { label: 'title', done: 'done' } },
      ]),
    )
    listDocument.setProperty('source', JSON.stringify(object))
    const parents = new Map<DocumentId, string>([
      [list, otherPage],
      [listEntry, list],
    ])
    const planned = await planCanvasBlockCopy({
      objectId: object,
      copyId: objectCopy,
      // Pasted from another page.
      from: otherPage,
      to: page,
      block: { type: 'checklist', checklist: { $ref: list } },
      placement,
      state: async (documentId) =>
        documentId === list ? listDocument.encodeState() : null,
      parentOf: async (documentId) => parents.get(documentId) ?? null,
      newId: fresh(),
    })

    if (!planned) throw new Error('no plan')
    const [listCopy, entryCopy] = planned.operations
    expect(planned.operations.map((operation) => operation.sourceId)).toEqual([
      list,
      listEntry,
    ])
    expect(listCopy?.properties).toEqual({ content_type: 'page', parent: page })
    expect(entryCopy?.properties).toEqual({
      content_type: 'page',
      parent: listCopy?.id,
    })
    expect(planned.block).toEqual({
      type: 'checklist',
      checklist: { $ref: listCopy?.id },
    })
    expect(
      applied(listDocument.encodeState(), listCopy?.update).sections.checklist,
    ).toMatchObject([{ $ref: entryCopy?.id }])
  })

  // FR-CANVAS-186, FR-CANVAS-187
  it('shares a list under the page that was not made for the checklist object', async () => {
    // A page checklist block's list: under the page, but not the object's.
    const listDocument = new WasmCrdtDocument()
    listDocument.defineShape('page', JSON.stringify({ checklist: 'array' }))
    const block: CanvasBlockValue = {
      type: 'checklist',
      checklist: { $ref: list },
    }
    const planned = await planCanvasBlockCopy({
      objectId: object,
      copyId: objectCopy,
      from: page,
      to: page,
      block,
      placement,
      state: async (documentId) =>
        documentId === list ? listDocument.encodeState() : null,
      parentOf: async (documentId) => (documentId === list ? page : null),
      newId: fresh(),
    })

    expect(planned?.operations).toEqual([])
    expect(planned?.block).toEqual(block)
  })

  // FR-CANVAS-187
  it('shares the image, the link, the viewed block, and a list of another page', async () => {
    const shared: CanvasBlockValue[] = [
      { type: 'image', image: { blob: 'blob-1' as DocumentId } },
      { type: 'link', link: { href: 'https://example.com' } },
      { type: 'view', view: { $ref: otherPage, block: newSectionId() } },
      { type: 'checklist', checklist: { $ref: otherList } },
    ]
    for (const block of shared) {
      const planned = await planCanvasBlockCopy({
        objectId: object,
        copyId: objectCopy,
        from: page,
        to: page,
        block,
        state: async () => null,
        parentOf: async () => otherPage,
        newId: fresh(),
      })
      expect(planned).toEqual({ block, operations: [] })
    }
  })

  // FR-CANVAS-187
  it('plans nothing when the list of a checklist object cannot be read', async () => {
    expect(
      await planCanvasBlockCopy({
        objectId: object,
        copyId: objectCopy,
        from: page,
        to: page,
        block: { type: 'checklist', checklist: { $ref: list } },
        state: async () => null,
        parentOf: async () => page,
        newId: fresh(),
      }),
    ).toBeNull()
  })
})

/*
 * DR-0067, FR-COLLAB-040, NFR-RELIABILITY-030: a page whose blocks, entries,
 * and parts hold any plain value a writer may store, written straight into
 * the page as a peer would, is still copied: the plan never throws.
 */
describe('planDeepClone with arbitrary values', () => {
  beforeAll(() => initWasm())

  const row = id('0d001')
  const object = id('0d002')
  const namedList = id('0d003')
  const pointed = id('0d004')
  const texts = [row, object, namedList, pointed, 'shaped-canvas', 'table']

  /**
   * `value` as Yjs takes it as a map's value: it refuses an object with an
   * own `constructor` there (one nested deeper is kept).
   */
  function storable(value: unknown): unknown {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return value
    return Object.fromEntries(
      Object.entries(value).filter(([key]) => key !== 'constructor'),
    )
  }

  /** The page, its blocks' names and its entries' fields holding `next()`. */
  function arbitraryPage(next: () => unknown): Uint8Array {
    const doc = new Y.Doc()
    const { blocks, order, parents, fields } = pageBlockRoots(doc)
    doc.transact(() => {
      const top: Array<Record<string, unknown> & { id: string }> = [
        { id: 'text', type: 'text', value: next() },
        { id: 'heading', type: 'heading', value: next(), level: next() },
        { id: 'table', type: 'table', table: next() },
        {
          id: 'shaped-table',
          type: 'table',
          table: {
            columns: [{ id: 'c1', name: next(), type: next() }, next()],
            rows: [{ $ref: row }, next(), { $ref: next() }],
            cells: { [`${row}|c1`]: next(), other: next() },
          },
        },
        { id: 'canvas', type: 'canvas', canvas: next() },
        {
          id: 'shaped-canvas',
          type: 'canvas',
          canvas: { objects: [{ $ref: object }, next()], height: next() },
        },
        { id: 'list', type: 'checklist' },
        { id: 'named', type: 'checklist', checklist: { $ref: namedList } },
        { id: 'odd-list', type: 'checklist', checklist: next() },
        { id: 'view', type: 'view', view: next() },
        { id: 'image', type: 'image', image: next() },
        { id: 'link', type: 'link', link: next() },
        { id: 'other', type: next(), table: next(), canvas: next() },
      ]
      for (const block of top) {
        blocks.set(block.id, block)
        order.push([block.id])
      }
      for (const entry of ['e1', 'e2', 'e3']) {
        blocks.set(entry, { id: entry, type: 'entry', page: next() })
        parents.set(entry, 'list')
        for (const field of ['checked', 'label', 'indent', 'custom'])
          fields.set(`${entry}|${field}`, storable(next()))
      }
      blocks.set('e4', {
        id: 'e4',
        type: 'entry',
        page: { $ref: pointed, label: next(), done: next() },
      })
      parents.set('e4', 'list')
      // A block inside the checklist that is no entry.
      blocks.set('x1', { id: 'x1', type: next(), checked: next() })
      parents.set('x1', 'list')
    })
    return Y.encodeStateAsUpdate(doc)
  }

  /** A document whose properties hold `next()`, each set as the core takes it. */
  function arbitraryDocument(
    next: () => unknown,
    properties: Record<string, unknown>,
  ): Uint8Array {
    const document = new WasmCrdtDocument()
    for (const [name, value] of Object.entries(properties))
      document.setProperty(name, JSON.stringify(value))
    for (const name of ['block', 'start', 'end', 'title', 'done']) {
      try {
        document.setProperty(name, JSON.stringify(next()))
      } catch {
        // The core may refuse a value as a property; this test is of reads.
      }
    }
    return document.encodeState()
  }

  // FR-COLLAB-040, NFR-RELIABILITY-030 (DR-0067)
  it('never throws for a page holding anything in its blocks and entries', async () => {
    const random = seededRandom(0x0de9c10e)
    const next = () => arbitraryJson(random, { texts })
    for (let round = 0; round < 60; round += 1) {
      const pageState = arbitraryPage(next)
      const list = new WasmCrdtDocument()
      list.defineShape('page', JSON.stringify({ checklist: 'array' }))
      try {
        list.setSection(
          'checklist',
          JSON.stringify([{ $ref: pointed }, next(), next()]),
        )
      } catch {
        list.setSection('checklist', JSON.stringify([{ $ref: pointed }]))
      }
      const states = new Map<DocumentId, Uint8Array>([
        [page, pageState],
        [row, arbitraryDocument(next, { source: 'shaped-table' })],
        [object, arbitraryDocument(next, { source: 'shaped-canvas' })],
        [namedList, list.encodeState()],
        [pointed, arbitraryDocument(next, {})],
      ])
      let made = 0

      const plan = await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async (documentId) => states.get(documentId) ?? null,
        parentOf: async (documentId) =>
          documentId === pointed ? otherPage : page,
        newId: () => {
          made += 1
          return id(`0e${String(made).padStart(3, '0')}`)
        },
      })

      if (!plan) throw new Error(`no plan in round ${round}`)
      // The parts a block names in a shape it reads are still copied.
      expect(plan.operations.map(({ sourceId }) => sourceId)).toEqual(
        expect.arrayContaining([page, namedList, row, object]),
      )
      // The copy is the page as the server clones it, with the plan's update.
      expect(() => applied(pageState, plan.operations[0]?.update)).not.toThrow()
    }
  })

  // FR-COLLAB-041, NFR-RELIABILITY-030 (DR-0067): a block holding a name
  // `constructor` at its top, which Yjs refuses as a map's value, is
  // written back through the core with every name it holds.
  it('copies a block holding a constructor name at its top', async () => {
    const random = seededRandom(0xc0de)
    for (let round = 0; round < 20; round += 1) {
      const stored = {
        id: 'shaped-table',
        type: 'table',
        table: { columns: [], rows: [{ $ref: row }], cells: {} },
        constructor: arbitraryJson(random, { texts }),
        custom: arbitraryJson(random, { texts }),
      }
      const root = new WasmCrdtDocument()
      root.setPageBlocks(JSON.stringify([stored]))
      const pageState = root.encodeState()
      const states = new Map<DocumentId, Uint8Array>([
        [page, pageState],
        [row, arbitraryDocument(() => null, { source: 'shaped-table' })],
      ])
      let made = 0

      const plan = await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async (documentId) => states.get(documentId) ?? null,
        parentOf: async () => page,
        newId: () => {
          made += 1
          return id(`0e${String(made).padStart(3, '0')}`)
        },
      })

      if (!plan) throw new Error(`no plan in round ${round}`)
      const [original] = parseSnapshot(root).blocks ?? []
      const [block] = applied(pageState, plan.operations[0]?.update).blocks ?? []
      expect(block?.table?.rows).toEqual([{ $ref: plan.operations[1]?.id }])
      // Every other name is the original's, as the page shows it.
      const named = (from: unknown, name: string) =>
        JSON.stringify(Object.getOwnPropertyDescriptor(from, name)?.value)
      expect(named(original, 'constructor')).not.toBeUndefined()
      for (const name of ['constructor', 'custom'])
        expect(named(block, name)).toBe(named(original, name))
    }
  })
})
