import { describe, expect, it, vi } from 'vitest'
import type { SocketHandlers } from '@/lib/api/socket'
import { newColumnId, newDocumentId, newSectionId } from '@/lib/models/ids'

/*
 * Requirements: a table row's values stay shown when the connection drops
 * and comes back (the stress run in DR-0053 restarts the server under open
 * pages); only the server dropping the row's document redacts the row and
 * remembers the denial.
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
})
