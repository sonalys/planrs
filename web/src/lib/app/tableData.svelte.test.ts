import { describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import { newColumnId, newDocumentId, newSectionId } from '@/lib/models/ids'

/*
 * Requirements: a table row's values stay shown when the connection drops
 * and comes back (the stress run in DR-0053 restarts the server under open
 * pages); only the server dropping the row's document redacts the row and
 * remembers the denial (FR-TABLE-087). A row the device knows nothing of
 * while offline is not available offline, not redacted (FR-ACCESS-012).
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

vi.mock('./access.svelte', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./access.svelte')>()),
  referenceAccess: () => 'readable',
  referenceVisible: () => ({ visible: true, request: false }),
}))

const { DOCUMENT_UNAVAILABLE } = await import('@/lib/api/socket')
const { accessState } = await import('./access.svelte')
const { pageSectionsState } = await import('./pageSections.svelte')
const { routingState } = await import('./routing.svelte')
const { syncTableData, tableDataState } = await import('./tableData.svelte')

describe('table rows when the connection drops', () => {
  it('keeps the values of a closed connection and redacts a dropped document', () => {
    const rows = [newDocumentId(), newDocumentId()]
    const column = newColumnId()
    routingState.selectedId = newDocumentId()
    pageSectionsState.pageSections = [
      {
        id: newSectionId(),
        type: 'table',
        table: {
          columns: [{ id: column, name: 'Title', type: 'string' }],
          rows: rows.map(($ref) => ({ $ref })),
          cells: Object.fromEntries(
            rows.map((row) => [`${row}|${column}`, { $ref: row, path: 'title' }]),
          ),
        },
      },
    ] as typeof pageSectionsState.pageSections
    syncTableData()
    for (const [index, row] of rows.entries()) {
      handlers.get(row)?.onSectionEvent?.({
        type: 'section_event',
        document_id: row,
        id: 1,
        section: 'properties',
        present: true,
        value: { title: `Row ${index + 1}` },
      })
    }

    // The connection closes, as when the server restarts.
    for (const row of rows) handlers.get(row)?.onStatus?.('closed', 'code 1006')
    for (const row of rows) {
      expect(tableDataState.tableDocRedacted[row]).toBeFalsy()
      expect(accessState.deniedReferenceIds[row]).toBeUndefined()
    }
    expect(tableDataState.tableDocValues[rows[0]]).toEqual({ title: 'Row 1' })

    // The server drops the first row's document.
    handlers.get(rows[0])?.onStatus?.('closed', DOCUMENT_UNAVAILABLE)
    expect(tableDataState.tableDocRedacted[rows[0]]).toBe(true)
    expect(accessState.deniedReferenceIds[rows[0]]).toBe(true)
    expect(tableDataState.tableDocValues[rows[1]]).toEqual({ title: 'Row 2' })
  })

  // FR-ACCESS-012: a row the device knows nothing of while offline is hidden
  // as not available offline, not redacted, and read once back online.
  it('marks an unknown row not available offline instead of redacting it', async () => {
    // The real access model: the device knows nothing of the row's page.
    vi.doUnmock('./access.svelte')
    vi.resetModules()
    // The fresh modules load a WASM core of their own; without it the model
    // cannot be built and fails open.
    await (await import('@/lib/api/wasm')).initWasm()
    const { connectionState } = await import('./connection.svelte')
    const fresh = {
      sections: (await import('./pageSections.svelte')).pageSectionsState,
      routing: (await import('./routing.svelte')).routingState,
      table: await import('./tableData.svelte'),
    }
    const row = newDocumentId()
    const column = newColumnId()
    fresh.routing.selectedId = newDocumentId()
    connectionState.networkOnline = false
    fresh.sections.pageSections = [
      {
        id: newSectionId(),
        type: 'table',
        table: {
          columns: [{ id: column, name: 'Title', type: 'string' }],
          rows: [{ $ref: row }],
          cells: { [`${row}|${column}`]: { $ref: row, path: 'title' } },
        },
      },
    ] as typeof fresh.sections.pageSections
    fresh.table.syncTableData()
    const state = fresh.table.tableDataState
    expect(state.tableDocOffline[row]).toBe(true)
    expect(state.tableDocRedacted[row]).toBeFalsy()
    expect(handlers.has(row)).toBe(false)

    // Back online: no longer offline; hidden while it is asked for
    // (FR-ACCESS-007), as before.
    connectionState.networkOnline = true
    fresh.table.syncTableData()
    expect(state.tableDocOffline[row]).toBeUndefined()
    expect(state.tableDocRedacted[row]).toBe(true)
  })
})
