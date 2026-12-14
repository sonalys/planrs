import { describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import {
  newCanvasObjectId,
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'

const handlers = new Map<string, SocketHandlers>()

vi.mock('@/lib/api/socket', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/api/socket')>()
  class FakeDocumentSocket {
    constructor(
      readonly documentId: string,
      _mode: unknown,
      readonly socketHandlers: SocketHandlers,
    ) {
      handlers.set(documentId, socketHandlers)
    }
    connect(): void {}
    close(): void {}
  }
  return { ...original, DocumentSocket: FakeDocumentSocket }
})

vi.mock('@/lib/app/core/access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/app/core/access.svelte')>()),
  referenceAccess: () => 'readable',
  referenceVisible: () => ({ visible: true, request: false }),
}))

const { DOCUMENT_UNAVAILABLE } = await import('@/lib/api/socket')
const { accessState } = await import('@/lib/app/core/access.svelte')
const { pageDocumentState } = await import('./pageDocument.svelte')
const { pageSectionsState } = await import('./pageSections.svelte')
const { routingState } = await import('@/lib/app/core/routing.svelte')
const { syncTableData, tableDataState } = await import('./tableData.svelte')

describe('linked canvas target subscriptions and zero canvas-object/table-row sockets', () => {
  it('subscribes only to external linked property targets, keeping values across reconnect, with zero sockets for canvas objects or table rows', () => {
    handlers.clear()
    const canvasId = newSectionId()
    const [obj1, obj2, unlinkedObj] = [
      newCanvasObjectId(),
      newCanvasObjectId(),
      newCanvasObjectId(),
    ]
    const linkedDocs = [newDocumentId(), newDocumentId()]
    const tableId = newSectionId()
    const columnId = newColumnId()
    const rowId = newRowId()
    routingState.selectedId = newDocumentId()
    pageDocumentState.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: [
        { id: canvasId, type: 'canvas' },
        { id: tableId, type: 'table' },
      ],
      inside: {
        [canvasId]: [
          {
            id: obj1,
            type: 'canvas_object',
            parent: canvasId,
            text: {
              type: 'reference',
              value: { $ref: linkedDocs[0], property: 'title' },
            },
          },
          {
            id: obj2,
            type: 'canvas_object',
            parent: canvasId,
            text: {
              type: 'reference',
              value: { $ref: linkedDocs[1], property: 'title' },
            },
          },
          {
            id: unlinkedObj,
            type: 'canvas_object',
            parent: canvasId,
            text: { type: 'string', value: 'Plain box' },
          },
        ],
        [tableId]: [
          { id: columnId, type: 'column', name: 'Title', columnType: 'string' },
          {
            id: rowId,
            type: 'row',
            [columnId]: { type: 'string', value: 'Plain row' },
          },
        ],
      },
    }
    pageSectionsState.pageSections = pageDocumentState.snapshot.blocks ?? []
    syncTableData()
    expect(handlers.has(obj1)).toBe(false)
    expect(handlers.has(obj2)).toBe(false)
    expect(handlers.has(unlinkedObj)).toBe(false)
    expect(handlers.has(rowId)).toBe(false)
    expect(handlers.has(tableId)).toBe(false)
    expect([...handlers.keys()].sort()).toEqual([...linkedDocs].sort())

    for (const [index, targetId] of linkedDocs.entries()) {
      handlers.get(targetId)?.onSectionEvent?.({
        type: 'section_event',
        document_id: targetId,
        id: 1,
        section: 'properties',
        present: true,
        value: { title: `Target ${index + 1}` },
      })
    }
    for (const targetId of linkedDocs) {
      handlers.get(targetId)?.onStatus?.('closed', 'code 1006')
    }
    for (const targetId of linkedDocs) {
      expect(tableDataState.tableDocRedacted[targetId]).toBeFalsy()
      expect(accessState.deniedReferenceIds[targetId]).toBeUndefined()
    }
    expect(tableDataState.tableDocValues[linkedDocs[0]]).toEqual({
      title: 'Target 1',
    })
    handlers.get(linkedDocs[0])?.onStatus?.('closed', DOCUMENT_UNAVAILABLE)
    expect(tableDataState.tableDocRedacted[linkedDocs[0]]).toBe(true)
    expect(accessState.deniedReferenceIds[linkedDocs[0]]).toBe(true)
    expect(tableDataState.tableDocValues[linkedDocs[1]]).toEqual({
      title: 'Target 2',
    })
  })
  it('marks an unknown linked canvas target not available offline instead of redacting it', async () => {
    vi.doUnmock('@/lib/app/core/access.svelte')
    vi.resetModules()
    await (await import('@/lib/api/wasm')).initWasm()
    const { connectionState } = await import('@/lib/app/core/connection.svelte')
    const fresh = {
      doc: (await import('./pageDocument.svelte')).pageDocumentState,
      sections: (await import('./pageSections.svelte')).pageSectionsState,
      routing: (await import('@/lib/app/core/routing.svelte')).routingState,
      table: await import('./tableData.svelte'),
    }
    const canvasId = newSectionId()
    const objectId = newCanvasObjectId()
    const targetId = newDocumentId()
    fresh.routing.selectedId = newDocumentId()
    connectionState.networkOnline = false
    fresh.doc.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: [{ id: canvasId, type: 'canvas' }],
      inside: {
        [canvasId]: [
          {
            id: objectId,
            type: 'canvas_object',
            parent: canvasId,
            text: {
              type: 'reference',
              value: { $ref: targetId, property: 'title' },
            },
          },
        ],
      },
    }
    fresh.sections.pageSections = fresh.doc.snapshot.blocks ?? []
    fresh.table.syncTableData()
    const state = fresh.table.tableDataState
    expect(state.tableDocOffline[targetId]).toBe(true)
    expect(state.tableDocRedacted[targetId]).toBeFalsy()
    expect(handlers.has(targetId)).toBe(false)
    expect(handlers.has(objectId)).toBe(false)
    connectionState.networkOnline = true
    fresh.table.syncTableData()
    expect(state.tableDocOffline[targetId]).toBeUndefined()
    expect(state.tableDocRedacted[targetId]).toBe(true)
  })
})
