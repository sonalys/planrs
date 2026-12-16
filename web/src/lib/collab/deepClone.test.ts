import { beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  parseSnapshot,
  readAutomationTraces,
  readBlock,
  readBlocksInside,
  readLabelRichText,
  recordAutomationTrace,
  setBlockFields,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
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
          block: {
            id: column,
            type: 'column',
            name: 'Name',
            columnType: 'string',
          },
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
    otherListDocument.defineShape(
      'page',
      JSON.stringify({ checklist: 'array' }),
    )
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
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([
      page,
    ])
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
    expect(copiedTable.columns).toEqual([
      { id: column, name: 'Name', type: 'string' },
    ])
    expect(copiedTable.rows).toEqual([
      {
        id: rowBlock,
        cells: { [column]: { type: 'string', value: 'First row' } },
      },
    ])
  })
  it('copies a checklist of entry blocks with the page, one stored pointing at a page read as a plain entry', async () => {
    const checklist = newSectionId()
    const root = new WasmCrdtDocument()
    root.defineShape('page', JSON.stringify({ checklist: 'array' }))
    root.insertPageBlock(
      0,
      JSON.stringify({ id: checklist, type: 'checklist' }),
    )
    root.addBlocks(
      JSON.stringify([
        {
          block: {
            id: 'e1',
            type: 'entry',
            checked: true,
            label: '<p>One</p>',
          },
          parent: checklist,
        },
        {
          block: {
            id: 'e2',
            type: 'entry',
            checked: false,
            label: 'Two',
            indent: 1,
          },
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
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([
      page,
    ])
    const copy = new WasmCrdtDocument()
    copy.loadSnapshot(root.encodeState())
    const update = plan.operations[0]?.update
    if (update) copy.applyUpdate(update)
    expect(readBlocksInside(copy, checklist)).toEqual(
      readBlocksInside(root, checklist),
    )
    expect(
      readBlocksInside(copy, checklist).map(({ label, checked }) => [
        label,
        checked,
      ]),
    ).toEqual([
      ['<p>One</p>', true],
      ['Two', false],
      ['', false],
    ])
    expect(readBlocksInside(copy, checklist)[2]?.page).toBeUndefined()
    expect(JSON.parse(copy.references())).toEqual({})
  })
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
          block: {
            id: column,
            type: 'column',
            name: 'Name',
            columnType: 'string',
          },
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
    expect(plan.operations.map((operation) => operation.sourceId)).toEqual([
      page,
    ])

    const copied = new WasmCrdtDocument()
    copied.loadSnapshot(root.encodeState())
    const pageUpdate = plan.operations[0]?.update
    if (pageUpdate) copied.applyUpdate(pageUpdate)

    expect(readBlock(copied, canvasBlock)).toMatchObject({
      id: canvasBlock,
      type: 'canvas',
      height: 500,
    })
    expect(
      readBlocksInside(copied, canvasBlock).map((block) => block.id),
    ).toEqual([shapeA, shapeB, arrow, tableObject, checklistObject])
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

describe('planDeepClone with arbitrary values', () => {
  beforeAll(() => initWasm())

  const row = id('0d001')
  const object = id('0d002')
  const namedList = id('0d003')
  const pointed = id('0d004')
  const texts = [row, object, namedList, pointed, 'shaped-canvas', 'table']

  function storable(value: unknown): unknown {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return 0
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) return 0
      return value
    }
    if (Array.isArray(value)) return value.map(storable)
    if (typeof value !== 'object' || value === null) return value
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'constructor')
        .map(([key, entry]) => [key, storable(entry)]),
    )
  }

  function arbitraryPage(next: () => unknown): Uint8Array {
    const safeNext = () => storable(next())
    const doc = new WasmCrdtDocument()
    const top: Array<Record<string, unknown> & { id: string }> = [
      { id: 'text', type: 'text', value: safeNext() },
      { id: 'heading', type: 'heading', value: safeNext(), level: safeNext() },
      { id: 'table', type: 'table', table: safeNext() },
      {
        id: 'shaped-table',
        type: 'table',
        table: {
          columns: [{ id: 'c1', name: safeNext(), type: safeNext() }, safeNext()],
          rows: [{ $ref: row }, safeNext(), { $ref: safeNext() }],
          cells: { [`${row}|c1`]: safeNext(), other: safeNext() },
        },
      },
      { id: 'canvas', type: 'canvas', canvas: safeNext() },
      {
        id: 'shaped-canvas',
        type: 'canvas',
        canvas: { objects: [{ $ref: object }, safeNext()], height: safeNext() },
      },
      { id: 'list', type: 'checklist' },
      { id: 'named', type: 'checklist', checklist: { $ref: namedList } },
      { id: 'odd-list', type: 'checklist', checklist: safeNext() },
      { id: 'view', type: 'view', view: safeNext() },
      { id: 'image', type: 'image', image: safeNext() },
      { id: 'link', type: 'link', link: safeNext() },
      { id: 'other', type: safeNext(), table: safeNext(), canvas: safeNext() },
    ]
    doc.setPageBlocks(JSON.stringify(top))
    doc.addBlocks(
      JSON.stringify([
        ...['e1', 'e2', 'e3'].map((entry) => ({
          block: { id: entry, type: 'entry', page: safeNext() },
          parent: 'list',
        })),
        {
          block: {
            id: 'e4',
            type: 'entry',
            page: { $ref: pointed, label: safeNext(), done: safeNext() },
          },
          parent: 'list',
        },
        {
          block: { id: 'x1', type: safeNext(), checked: safeNext() },
          parent: 'list',
        },
      ]),
    )
    for (const entry of ['e1', 'e2', 'e3']) {
      setBlockFields(doc, entry, {
        checked: safeNext(),
        label: safeNext(),
        indent: safeNext(),
        custom: safeNext(),
      })
    }
    const state = doc.encodeState()
    doc.free()
    return state
  }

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
      } catch {}
    }
    return document.encodeState()
  }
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
      expect(plan.operations.map(({ sourceId }) => sourceId)).toEqual([page])
      expect(() => applied(pageState, plan.operations[0]?.update)).not.toThrow()
    }
  })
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
      const [block] =
        applied(pageState, plan.operations[0]?.update).blocks ?? []
      const named = (from: unknown, name: string) =>
        JSON.stringify(Object.getOwnPropertyDescriptor(from, name)?.value)
      expect(named(original, 'constructor')).not.toBeUndefined()
      for (const name of ['constructor', 'custom'])
        expect(named(block, name)).toBe(named(original, name))
    }
  })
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
