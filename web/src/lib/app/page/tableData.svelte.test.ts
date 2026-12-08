import { describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import {
  newColumnId,
  newDocumentId,
  newRowId,
  newSectionId,
} from '@/lib/models/ids'

/*
 * Requirements: canvas object documents keep their values when the connection
 * drops and comes back; only the server dropping a document redacts it and
 * remembers the denial. An object the device knows nothing of while offline is
 * not available offline, not redacted (FR-ACCESS-012). Table blocks hold plain
 * `column` and `row` blocks inside the page document and open zero per-row
 * DocumentSockets (FR-TABLE-100, FR-TABLE-108).
 */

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

describe('canvas document subscriptions and zero table row sockets', () => {
  // FR-TABLE-100, FR-TABLE-108
  it('keeps canvas document values across reconnect, redacts dropped documents, and opens zero sockets for table rows', () => {
    handlers.clear()
    const objects = [newDocumentId(), newDocumentId()]
    const tableId = newSectionId()
    const columnId = newColumnId()
    const rowId = newRowId()
    routingState.selectedId = newDocumentId()
    pageDocumentState.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: [
        {
          id: newSectionId(),
          type: 'canvas',
          canvas: { objects: objects.map(($ref) => ({ $ref })) },
        },
        { id: tableId, type: 'table' },
      ],
      inside: {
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

    // Zero sockets opened for plain table rows (FR-TABLE-100, FR-TABLE-108).
    expect(handlers.has(rowId)).toBe(false)
    expect(handlers.has(tableId)).toBe(false)
    expect([...handlers.keys()].sort()).toEqual([...objects].sort())

    for (const [index, objectId] of objects.entries()) {
      handlers.get(objectId)?.onSectionEvent?.({
        type: 'section_event',
        document_id: objectId,
        id: 1,
        section: 'properties',
        present: true,
        value: { title: `Object ${index + 1}` },
      })
    }

    // The connection closes, as when the server restarts.
    for (const objectId of objects) {
      handlers.get(objectId)?.onStatus?.('closed', 'code 1006')
    }
    for (const objectId of objects) {
      expect(tableDataState.tableDocRedacted[objectId]).toBeFalsy()
      expect(accessState.deniedReferenceIds[objectId]).toBeUndefined()
    }
    expect(tableDataState.tableDocValues[objects[0]]).toEqual({
      title: 'Object 1',
    })

    // The server drops the first object's document.
    handlers.get(objects[0])?.onStatus?.('closed', DOCUMENT_UNAVAILABLE)
    expect(tableDataState.tableDocRedacted[objects[0]]).toBe(true)
    expect(accessState.deniedReferenceIds[objects[0]]).toBe(true)
    expect(tableDataState.tableDocValues[objects[1]]).toEqual({
      title: 'Object 2',
    })
  })

  // FR-ACCESS-012: an object the device knows nothing of while offline is hidden
  // as not available offline, not redacted, and read once back online.
  it('marks an unknown canvas object not available offline instead of redacting it', async () => {
    vi.doUnmock('@/lib/app/core/access.svelte')
    vi.resetModules()
    await (await import('@/lib/api/wasm')).initWasm()
    const { connectionState } = await import('@/lib/app/core/connection.svelte')
    const fresh = {
      sections: (await import('./pageSections.svelte')).pageSectionsState,
      routing: (await import('@/lib/app/core/routing.svelte')).routingState,
      table: await import('./tableData.svelte'),
    }
    const objectId = newDocumentId()
    fresh.routing.selectedId = newDocumentId()
    connectionState.networkOnline = false
    fresh.sections.pageSections = [
      {
        id: newSectionId(),
        type: 'canvas',
        canvas: { objects: [{ $ref: objectId }] },
      },
    ] as typeof fresh.sections.pageSections
    fresh.table.syncTableData()
    const state = fresh.table.tableDataState
    expect(state.tableDocOffline[objectId]).toBe(true)
    expect(state.tableDocRedacted[objectId]).toBeFalsy()
    expect(handlers.has(objectId)).toBe(false)

    // Back online: no longer offline; hidden while it is asked for
    // (FR-ACCESS-007), as before.
    connectionState.networkOnline = true
    fresh.table.syncTableData()
    expect(state.tableDocOffline[objectId]).toBeUndefined()
    expect(state.tableDocRedacted[objectId]).toBe(true)
  })
})
