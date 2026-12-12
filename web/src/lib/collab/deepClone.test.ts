import { beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  parseSnapshot,
  readAutomationTraces,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  recordAutomationTrace,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import * as Y from 'yjs'
import { pageBlockRoots } from './pageBlocks'
import { arbitraryJson, seededRandom } from '@/test/arbitraryJson'
import { planDeepClone } from './deepClone'
import {
  documentId,
  newCanvasObjectId,
  newColumnId,
  newRowId,
  newSectionId,
  type DocumentId,
} from '@/lib/models/ids'
import { tableFromBlocks } from '@/lib/models/page/tableView'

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

function applied(state: Uint8Array, update: Uint8Array | undefined) {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(state)
  if (update) document.applyUpdate(update)
  return parseSnapshot(document)
}

describe('planDeepClone', () => {
  beforeAll(() => initWasm())

  // FR-DOC-011, FR-CHECK-049, FR-CHECK-090, FR-TABLE-106, FR-TABLE-109
  it('copies page tables as blocks with zero row documents and reads no legacy list or table payload', async () => {
    const column = newColumnId()
    const rowBlock = newRowId()
    const tableBlock = newSectionId()
    const blocks: Array<Record<string, unknown>> = [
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
        // Legacy payload left unread and uncloned (FR-TABLE-106).
        table: {
          columns: [{ id: column, name: 'Legacy', type: 'string' }],
          rows: [{ $ref: row }, { $ref: sharedRow }],
          cells: { [`${row}|${column}`]: { $ref: row, path: 'title' } },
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
    root.addBlocks(
      JSON.stringify([
        {
          block: { id: column, type: 'column', name: 'Name', columnType: 'string' },
          parent: tableBlock,
        },
        {
          block: {
            id: rowBlock,
            type: 'row',
            [column]: { type: 'string', value: 'First row' },
          },
          parent: tableBlock,
        },
      ]),
    )
    const listDocument = new WasmCrdtDocument()
    listDocument.defineShape('page', JSON.stringify({ checklist: 'array' }))
    listDocument.setSection(
      'checklist',
      JSON.stringify([
        { $ref: listEntry, properties: { label: 'title', done: 'done' } },
      ]),
    )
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
    const states = new Map<DocumentId, Uint8Array>([
      [page, root.encodeState()],
      [list, listDocument.encodeState()],
      [otherList, otherListDocument.encodeState()],
      [row, madeFor(tableBlock)],
      [otherTableRow, madeFor(newSectionId())],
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
      newId: fresh,
    })

    if (!plan) throw new Error('no plan')
    // Only the page itself is cloned: no checklist list docs and no legacy table row docs.
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([page])
    expect(plan.operations[0]).toMatchObject({
      id: plan.rootId,
      sourceId: page,
      properties: { folder: 'archive' },
    })

    const copied = applied(root.encodeState(), plan.operations[0]?.update)
    expect(copied.properties.title).toBe('Plan copy')
    expect(copied.sections.checklist).toMatchObject([
      { $ref: ownEntry },
      { $ref: linkedPage },
    ])
    const [, checklist, otherView, , again] = copied.blocks ?? []
    expect(checklist?.checklist?.$ref).toBe(list)
    expect(again?.checklist?.$ref).toBe(list)
    expect(otherView?.view?.$ref).toBe(otherList)
    const copiedTable = tableFromBlocks(copied.inside?.[tableBlock] ?? [])
    expect(copiedTable.columns).toEqual([{ id: column, name: 'Name', type: 'string' }])
    expect(copiedTable.rows).toEqual([
      { id: rowBlock, cells: { [column]: { type: 'string', value: 'First row' } } },
    ])
  })

  // FR-CHECK-048, FR-CHECK-092, DR-0060
  it('copies a checklist of entry blocks with the page, one stored pointing at a page read as a plain entry', async () => {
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
    const states = new Map<DocumentId, Uint8Array>([[page, root.encodeState()]])
    let next = 0

    const plan = await planDeepClone({
      rootId: page,
      rootProperties: { folder: 'archive' },
      state: async (documentId) => states.get(documentId) ?? null,
      newId: () => {
        next += 1
        return id(`0c${String(next).padStart(3, '0')}`)
      },
    })

    if (!plan) throw new Error('no plan')
    // The page alone: its entries are blocks of it, not documents, and the
    // page an entry pointed at is not cloned.
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([page])
    // The copy is the page's state as the server clones it, with the plan's
    // update: the entries and their fields come with it.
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
      // FR-CHECK-092: one stored pointing at a page reads as a plain entry.
      ['', false],
    ])
    expect(readBlocksInside(copy, checklist)[2]?.page).toBeUndefined()
    expect(JSON.parse(copy.references())).toEqual({})
  })

  // FR-CANVAS-040, FR-CANVAS-095, FR-CANVAS-187, FR-CANVAS-204, FR-CANVAS-220, FR-CANVAS-234
  it('copies a canvas with shapes, arrows, and nested checklist/table blocks inside the single cloned page with zero part documents', async () => {
    const canvasBlock = newSectionId()
    const shapeA = newCanvasObjectId()
    const shapeB = newCanvasObjectId()
    const arrow = newCanvasObjectId()
    const tableObject = newCanvasObjectId()
    const checklistObject = newCanvasObjectId()
    const column = newColumnId()
    const rowBlock = newRowId()
    const root = new WasmCrdtDocument()
    root.setPageBlocks(
      JSON.stringify([
        {
          id: canvasBlock,
          type: 'canvas',
          height: 500,
          // Legacy payload is unread and triggers zero part clones (FR-CANVAS-234).
          canvas: { objects: [{ $ref: otherPage }], height: 300 },
        },
      ]),
    )
    root.addBlocks(
      JSON.stringify([
        {
          block: {
            id: shapeA,
            type: 'canvas_object',
            shape: { type: 'string', value: 'rectangle' },
            x: { type: 'float', value: 10 },
            y: { type: 'float', value: 20 },
          },
          parent: canvasBlock,
        },
        {
          block: {
            id: shapeB,
            type: 'canvas_object',
            shape: { type: 'string', value: 'ellipse' },
            text: {
              type: 'reference',
              value: { $ref: linkedPage, property: 'title' },
            },
          },
          parent: canvasBlock,
        },
        {
          block: {
            id: arrow,
            type: 'canvas_object',
            shape: { type: 'string', value: 'arrow' },
            start: shapeA,
            end: shapeB,
          },
          parent: canvasBlock,
        },
        {
          block: {
            id: tableObject,
            type: 'table',
            shape: { type: 'string', value: 'block' },
            block: { type: 'table' },
            x: { type: 'float', value: 120 },
          },
          parent: canvasBlock,
        },
        {
          block: { id: column, type: 'column', name: 'Name', columnType: 'string' },
          parent: tableObject,
        },
        {
          block: {
            id: rowBlock,
            type: 'row',
            [column]: { type: 'string', value: 'Row' },
          },
          parent: tableObject,
        },
        {
          block: {
            id: checklistObject,
            type: 'checklist',
            shape: { type: 'string', value: 'block' },
            block: { type: 'checklist' },
            y: { type: 'float', value: 240 },
          },
          parent: canvasBlock,
        },
        {
          block: { id: 'entry-1', type: 'entry', label: 'One', checked: true },
          label: '<rich-text v="1"><p><b>One</b></p></rich-text>',
          parent: checklistObject,
        },
      ]),
    )
    const states = new Map<DocumentId, Uint8Array>([[page, root.encodeState()]])
    const plan = await planDeepClone({
      rootId: page,
      rootProperties: {},
      state: async (documentId) => states.get(documentId) ?? null,
      newId: () => id('0e001'),
    })

    if (!plan) throw new Error('no plan')
    // Single page clone operation: zero canvas object or table row part documents.
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([page])

    const copied = new WasmCrdtDocument()
    copied.loadSnapshot(root.encodeState())
    const pageUpdate = plan.operations[0]?.update
    if (pageUpdate) copied.applyUpdate(pageUpdate)

    expect(readBlock(copied, canvasBlock)).toMatchObject({
      id: canvasBlock,
      type: 'canvas',
      height: 500,
    })
    expect(readBlocksInside(copied, canvasBlock).map((block) => block.id)).toEqual([
      shapeA,
      shapeB,
      arrow,
      tableObject,
      checklistObject,
    ])
    expect(readBlock(copied, arrow)).toMatchObject({
      start: shapeA,
      end: shapeB,
    })
    const copiedTable = tableFromBlocks(readBlocksInside(copied, tableObject))
    expect(copiedTable.columns).toEqual([
      { id: column, name: 'Name', type: 'string' },
    ])
    expect(copiedTable.rows).toEqual([
      { id: rowBlock, cells: { [column]: { type: 'string', value: 'Row' } } },
    ])
    expect(readBlocksInside(copied, checklistObject)).toEqual([
      {
        id: 'entry-1',
        type: 'entry',
        label: 'One',
        checked: true,
        indent: 0,
        parent: checklistObject,
      },
    ])
    expect(readLabelRichText(copied, 'entry-1')).toBe(
      '<rich-text v="1"><p><b>One</b></p></rich-text>',
    )
  })

  it('plans nothing when the page cannot be read', async () => {
    expect(
      await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async () => null,
        newId: () => id('0c001'),
      }),
    ).toBeNull()
  })

  // FR-AUTO-285 (DR-0096): cloning a page strips its persisted automation trace
  // ledger so the cloned page starts with empty traces while keeping its automations.
  it('clears automation traces on cloned pages while preserving automations (FR-AUTO-285)', async () => {
    const root = new WasmCrdtDocument()
    root.setProperty('title', JSON.stringify('Template'))
    root.setAutomation(
      'auto-copy',
      JSON.stringify({
        name: 'Auto',
        enabled: true,
        context: {
          status: { kind: 'property', name: 'Status', type: 'string' },
          out: { kind: 'property', name: 'Out', type: 'string' },
        },
        when: [{ kind: 'changed', handle: 'status' }],
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: legacy shape-1 THEN list.
        then: [{ kind: 'set', handle: 'out', value: 'status' }],
      }),
    )
    recordAutomationTrace(root, 'auto-copy', {
      v: 1,
      run_id: '0190a000-0000-7000-8000-000000009101',
      automation_id: 'auto-copy',
      origin: 'client',
      trigger_kind: 'change',
      status: 'ran',
      started_at: 1_760_000_000_000,
      duration_us: 100,
      steps: [],
    })
    expect(readAutomationTraces(root)['auto-copy']?.traces).toHaveLength(1)

    const states = new Map<DocumentId, Uint8Array>([[page, root.encodeState()]])
    const plan = await planDeepClone({
      rootId: page,
      rootProperties: {},
      state: async (docId) => states.get(docId) ?? null,
      newId: () => id('0f001'),
    })
    if (!plan) throw new Error('expected clone plan')

    const copied = new WasmCrdtDocument()
    copied.loadSnapshot(root.encodeState())
    const pageUpdate = plan.operations[0]?.update
    if (pageUpdate) copied.applyUpdate(pageUpdate)

    expect(readAutomationTraces(copied)).toEqual({})
    expect(JSON.parse(copied.automations())['auto-copy']).toBeDefined()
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
        newId: () => {
          made += 1
          return id(`0e${String(made).padStart(3, '0')}`)
        },
      })

      if (!plan) throw new Error(`no plan in round ${round}`)
      // DR-0060 stage 4: single-page clone never emits separate part documents.
      expect(plan.operations.map(({ sourceId }) => sourceId)).toEqual([page])
      // The copy is the page as the server clones it, with the plan's update.
      expect(() => applied(pageState, plan.operations[0]?.update)).not.toThrow()
    }
  })

  // FR-COLLAB-041, NFR-RELIABILITY-030 (DR-0067): a block holding a name
  // `constructor` at its top, which Yjs refuses as a map's value, is kept
  // with every name it holds when the page is cloned.
  it('copies a block holding a constructor name at its top', async () => {
    const random = seededRandom(0xc0de)
    for (let round = 0; round < 20; round += 1) {
      const stored = {
        id: 'shaped-table',
        type: 'table',
        constructor: arbitraryJson(random, { texts }),
        custom: arbitraryJson(random, { texts }),
      }
      const root = new WasmCrdtDocument()
      root.setPageBlocks(JSON.stringify([stored]))
      const pageState = root.encodeState()
      const states = new Map<DocumentId, Uint8Array>([[page, pageState]])
      let made = 0

      const plan = await planDeepClone({
        rootId: page,
        rootProperties: {},
        state: async (documentId) => states.get(documentId) ?? null,
        newId: () => {
          made += 1
          return id(`0e${String(made).padStart(3, '0')}`)
        },
      })

      if (!plan) throw new Error(`no plan in round ${round}`)
      const [original] = parseSnapshot(root).blocks ?? []
      const [block] = applied(pageState, plan.operations[0]?.update).blocks ?? []
      // Every other name is the original's, as the page shows it.
      const named = (from: unknown, name: string) =>
        JSON.stringify(Object.getOwnPropertyDescriptor(from, name)?.value)
      expect(named(original, 'constructor')).not.toBeUndefined()
      for (const name of ['constructor', 'custom'])
        expect(named(block, name)).toBe(named(original, name))
    }
  })

  // FR-MAP-034, FR-COLLAB-091, FR-COLLAB-092 (DR-0104): duplicating a whole page
  // preserves its `map` block height, child `map_object` pins and links, and
  // shared external property references in one document clone with zero separate
  // object documents.
  it('preserves map height, child map_object pins/links, and shared property references in one clone operation', async () => {
    const root = new WasmCrdtDocument()
    root.setPageBlocks(
      JSON.stringify([{ id: 'map-1', type: 'map', height: 520 }]),
    )
    root.addBlocks(
      JSON.stringify([
        {
          parent: 'map-1',
          block: {
            id: 'pin-1',
            type: 'map_object',
            kind: { type: 'string', value: 'pin' },
            coordinates: {
              type: 'reference',
              value: { $ref: pointed, property: 'hq' },
            },
            name: { type: 'string', value: 'Amsterdam' },
          },
        },
        {
          parent: 'map-1',
          block: {
            id: 'pin-2',
            type: 'map_object',
            kind: { type: 'string', value: 'pin' },
            coordinates: {
              type: 'coordinates',
              value: { lat: 51.9244, lng: 4.4777 },
            },
            name: { type: 'string', value: 'Rotterdam' },
          },
        },
        {
          parent: 'map-1',
          block: {
            id: 'link-1',
            type: 'map_object',
            kind: { type: 'string', value: 'link' },
            start: 'pin-1',
            end: 'pin-2',
            name: { type: 'string', value: 'Intercity' },
          },
        },
      ]),
    )
    const pageState = root.encodeState()
    const states = new Map<DocumentId, Uint8Array>([
      [page, pageState],
      [pointed, new WasmCrdtDocument().encodeState()],
    ])
    let made = 0
    const plan = await planDeepClone({
      rootId: page,
      rootProperties: {},
      state: async (documentId) => states.get(documentId) ?? null,
      newId: () => {
        made += 1
        return id(`0f${String(made).padStart(3, '0')}`)
      },
    })

    if (!plan) throw new Error('expected deep clone plan')
    // Single-document clone: external linked page stays shared, zero object documents created.
    expect(plan.operations.map(({ sourceId }) => sourceId)).toEqual([page])
    const cloned = applied(pageState, plan.operations[0]?.update)
    expect(cloned.blocks).toEqual([{ id: 'map-1', type: 'map', height: 520 }])
    const inside = cloned.inside?.['map-1'] ?? []
    expect(inside).toHaveLength(3)
    expect(inside[0]).toMatchObject({
      id: 'pin-1',
      type: 'map_object',
      coordinates: {
        type: 'reference',
        value: { $ref: pointed, property: 'hq' },
      },
    })
    expect(inside[2]).toMatchObject({
      id: 'link-1',
      type: 'map_object',
      start: 'pin-1',
      end: 'pin-2',
    })
  })
})
