import { beforeAll, describe, expect, it } from 'vitest'
import { initWasm, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import { planDeepClone } from './deepClone'
import { documentId, newColumnId, newSectionId, type DocumentId } from './ids'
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

function applied(state: Uint8Array, update: Uint8Array | undefined) {
  const document = new WasmCrdtDocument()
  document.loadSnapshot(state)
  if (update) document.applyUpdate(update)
  return parseSnapshot(document)
}

describe('planDeepClone', () => {
  beforeAll(() => initWasm())

  // FR-DOC-011
  it('copies the documents that are parts of the page and keeps linked pages shared', async () => {
    const column = newColumnId()
    const blocks: PageSectionEntry[] = [
      { id: newSectionId(), type: 'text', value: '<p>Intro</p>' },
      {
        id: newSectionId(),
        type: 'view',
        view: { $ref: list, section: 'checklist' },
      },
      {
        id: newSectionId(),
        type: 'table',
        table: {
          columns: [{ id: column, name: 'Name', type: 'string' }],
          rows: [{ $ref: row }, { $ref: sharedRow }],
          cells: {
            [`${row}|${column}`]: { $ref: row, path: 'title' },
            [`${sharedRow}|${column}`]: { $ref: sharedRow, path: 'title' },
          },
        },
      },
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
    const part = (flag: string): Uint8Array => {
      const document = new WasmCrdtDocument()
      document.setProperty(flag, JSON.stringify(true))
      return document.encodeState()
    }
    const plainPage = new WasmCrdtDocument()
    plainPage.setProperty('title', JSON.stringify('Another page'))
    const states = new Map<DocumentId, Uint8Array>([
      [page, root.encodeState()],
      [list, listDocument.encodeState()],
      [ownEntry, part('checklist_created')],
      [listEntry, part('checklist_created')],
      [row, part('table_created')],
      [linkedPage, plainPage.encodeState()],
      [sharedRow, plainPage.encodeState()],
    ])
    const parents = new Map<DocumentId, string>([[list, page]])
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
    const [, view, table] = copied.blocks ?? []
    expect(view?.view?.$ref).toBe(copy(list))
    expect(table?.table?.rows).toEqual([
      { $ref: copy(row) },
      { $ref: sharedRow },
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
