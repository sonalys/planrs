import { untrack } from 'svelte'
import { DocumentSocket } from '@/lib/api/socket'
import { errorText, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import type { DocumentId } from '@/lib/models/ids'
import type { PageSectionEntry, TableSectionConfig } from '@/lib/models/types'
import {
  accessState,
  canReadReference,
  ensureReferenceMetadata,
  referenceAccess,
  referenceVisible,
} from './access.svelte'
import { canvasDocumentIds } from './canvas.svelte'
import { documentsState } from './documents.svelte'
import { pageSectionsState, savePageSection } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { isLocalTableRow } from './tableCells.svelte'

class TableDataState {
  tableDocValues = $state<Record<DocumentId, Record<string, unknown>>>({})
  tableDocRedacted = $state<Record<DocumentId, boolean>>({})
  viewTableConfigs = $state<Record<string, TableSectionConfig>>({})
  viewTableStatuses = $state<
    Record<string, 'idle' | 'loading' | 'ready' | 'error'>
  >({})
  viewTableErrors = $state<Record<string, string>>({})
  activeTableSectionId = $state<string | null>(null)
  tableSection = $derived(
    pageSectionsState.pageSections.find(
      (section) =>
        section.id === this.activeTableSectionId && section.type === 'table',
    ) ??
      pageSectionsState.pageSections.find(
        (section) => section.type === 'table',
      ) ??
      null,
  )
  tableConfig = $derived<TableSectionConfig>(
    this.tableSection?.table ?? { columns: [], rows: [], cells: {} },
  )
  tableConfigs = $derived(
    pageSectionsState.pageSections.flatMap((section) =>
      section.type === 'table'
        ? [section.table ?? { columns: [], rows: [], cells: {} }]
        : [],
    ),
  )
}

export const tableDataState = new TableDataState()

const tableDocSockets = new Map<DocumentId, DocumentSocket>()

export const viewTableSockets = new Map<DocumentId, DocumentSocket>()

const viewTableDocuments = new Map<DocumentId, WasmCrdtDocument>()

export function stopTableSubscriptions(): void {
  if (
    tableDocSockets.size === 0 &&
    Object.keys(tableDataState.tableDocValues).length === 0 &&
    Object.keys(tableDataState.tableDocRedacted).length === 0
  ) {
    return
  }
  for (const socket of tableDocSockets.values()) socket.close()
  tableDocSockets.clear()
  tableDataState.tableDocValues = {}
  tableDataState.tableDocRedacted = {}
}

function syncTableSubscriptions(...configs: TableSectionConfig[]): void {
  const required = new Set<DocumentId>()
  for (const config of configs) {
    for (const row of config.rows) {
      if (!isLocalTableRow(row.$ref)) required.add(row.$ref)
    }
    for (const cell of Object.values(config.cells)) {
      required.add(cell.$ref)
    }
  }
  for (const [id, socket] of [...tableDocSockets]) {
    if (required.has(id)) continue
    socket.close()
    tableDocSockets.delete(id)
    const values = { ...tableDataState.tableDocValues }
    delete values[id]
    tableDataState.tableDocValues = values
    const redacted = { ...tableDataState.tableDocRedacted }
    delete redacted[id]
    tableDataState.tableDocRedacted = redacted
  }
  for (const id of required) {
    // Resolve against the real metadata, not the current page as a synthetic
    // parent: until the server confirms the page, the cell must stay hidden
    // instead of opening a subscription the local snapshot cannot vouch for.
    const access = referenceAccess(id)
    const { visible, request } = referenceVisible(id, access)
    // The local snapshot may not know the page yet; resolve its metadata
    // before subscribing. The cell stays redacted until the server confirms
    // the page, so an unknown id never renders cached content.
    if (request) ensureReferenceMetadata(id)
    if (!visible) {
      const existing = tableDocSockets.get(id)
      if (existing) {
        existing.close()
        tableDocSockets.delete(id)
        const values = { ...tableDataState.tableDocValues }
        delete values[id]
        tableDataState.tableDocValues = values
      }
      if (!tableDataState.tableDocRedacted[id]) {
        tableDataState.tableDocRedacted = {
          ...tableDataState.tableDocRedacted,
          [id]: true,
        }
      }
      continue
    }
    if (tableDataState.tableDocRedacted[id]) {
      const redacted = { ...tableDataState.tableDocRedacted }
      delete redacted[id]
      tableDataState.tableDocRedacted = redacted
    }
    if (tableDocSockets.has(id)) continue
    const socket = new DocumentSocket(
      id,
      { kind: 'sections', sections: ['properties'] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          if (event.section !== 'properties') return
          const properties =
            event.present &&
            event.value &&
            typeof event.value === 'object' &&
            !Array.isArray(event.value)
              ? (event.value as Record<string, unknown>)
              : {}
          tableDataState.tableDocValues = {
            ...tableDataState.tableDocValues,
            [id]: properties,
          }
          if (tableDataState.tableDocRedacted[id]) {
            const redacted = { ...tableDataState.tableDocRedacted }
            delete redacted[id]
            tableDataState.tableDocRedacted = redacted
          }
        },
        onError(message) {
          // The local snapshot could resolve the cell but the server denied
          // it (or the page is gone): hide the values and redact the cell.
          if (!/forbidden|not found/i.test(message)) return
          const active = tableDocSockets.get(id)
          if (active) {
            active.close()
            tableDocSockets.delete(id)
          }
          const values = { ...tableDataState.tableDocValues }
          delete values[id]
          tableDataState.tableDocValues = values
          tableDataState.tableDocRedacted = {
            ...tableDataState.tableDocRedacted,
            [id]: true,
          }
          // Remember the denial so the next sync does not reconnect to the
          // same forbidden document.
          accessState.deniedReferenceIds = {
            ...accessState.deniedReferenceIds,
            [id]: true,
          }
        },
        onStatus(status) {
          // A fatal hub close drops the subscription without an error text.
          // Hide the values, remember the denial, and let the next sync skip
          // this target instead of reconnecting to a dead document.
          if (status !== 'closed') return
          const active = tableDocSockets.get(id)
          if (active) {
            tableDocSockets.delete(id)
            active.close()
          }
          const values = { ...tableDataState.tableDocValues }
          delete values[id]
          tableDataState.tableDocValues = values
          tableDataState.tableDocRedacted = {
            ...tableDataState.tableDocRedacted,
            [id]: true,
          }
          accessState.deniedReferenceIds = {
            ...accessState.deniedReferenceIds,
            [id]: true,
          }
        },
      },
    )
    tableDocSockets.set(id, socket)
    socket.connect()
  }
}

export function syncTableData() {
  const page = routingState.selectedId
  // FR-CANVAS-010: the objects of the page's canvases, and the documents
  // their properties point at, are subscribed and redacted like table rows.
  const others = canvasDocumentIds()
  const tables = [
    ...tableDataState.tableConfigs,
    ...(others.length > 0
      ? [{ columns: [], rows: others.map((ref) => ({ $ref: ref })), cells: {} }]
      : []),
  ]
  const views = Object.values(tableDataState.viewTableConfigs)
  accessState.accessRelations
  accessState.accessControl
  tableDataState.tableDocValues
  void documentsState.documents
  void accessState.hydratedDocuments
  if (!page || (tables.length === 0 && views.length === 0)) {
    stopTableSubscriptions()
    return
  }
  syncTableSubscriptions(...tables, ...views)
}

export function stopTableDataOnPageChange() {
  routingState.selectedId
  return () => stopTableSubscriptions()
}

function setViewTableStatus(
  id: DocumentId,
  status: 'idle' | 'loading' | 'ready' | 'error',
  error = '',
): void {
  tableDataState.viewTableStatuses = {
    ...tableDataState.viewTableStatuses,
    [id]: status,
  }
  tableDataState.viewTableErrors = {
    ...tableDataState.viewTableErrors,
    [id]: error,
  }
}

export function stopViewTable(id: DocumentId): void {
  viewTableSockets.get(id)?.close()
  viewTableSockets.delete(id)
  viewTableDocuments.delete(id)
  if (id in tableDataState.viewTableConfigs) {
    const configs = { ...tableDataState.viewTableConfigs }
    delete configs[id]
    tableDataState.viewTableConfigs = configs
  }
  setViewTableStatus(id, 'idle')
}

function refreshViewTable(id: DocumentId): void {
  const document = viewTableDocuments.get(id)
  if (!document) return
  try {
    const snapshot = parseSnapshot(document)
    const sections = snapshot.blocks ?? []
    const table = sections.find(
      (section) => section.type === 'table' && section.table,
    )
    if (!table?.table) {
      const configs = { ...tableDataState.viewTableConfigs }
      delete configs[id]
      tableDataState.viewTableConfigs = configs
      setViewTableStatus(id, 'error', 'The linked page has no table section.')
      return
    }
    tableDataState.viewTableConfigs = {
      ...tableDataState.viewTableConfigs,
      [id]: table.table,
    }
    setViewTableStatus(id, 'ready')
  } catch (error) {
    setViewTableStatus(id, 'error', errorText(error))
  }
}

function startViewTable(id: DocumentId): void {
  if (viewTableSockets.has(id)) return
  setViewTableStatus(id, 'loading')
  const socket = new DocumentSocket(
    id,
    { kind: 'stream' },
    {
      canWrite: () => false,
      onInitial(state) {
        if (viewTableSockets.get(id) !== socket) return
        try {
          const document = new WasmCrdtDocument()
          document.loadSnapshot(state)
          viewTableDocuments.set(id, document)
          refreshViewTable(id)
        } catch (error) {
          setViewTableStatus(id, 'error', errorText(error))
        }
      },
      onUpdate(update) {
        if (viewTableSockets.get(id) !== socket) return
        const document = viewTableDocuments.get(id)
        if (!document) return
        try {
          document.applyUpdate(update)
          refreshViewTable(id)
        } catch (error) {
          setViewTableStatus(id, 'error', errorText(error))
        }
      },
      onError(message) {
        if (viewTableSockets.get(id) !== socket) return
        setViewTableStatus(id, 'error', message)
      },
    },
  )
  viewTableSockets.set(id, socket)
  socket.connect()
}

let viewTableSourceKey = $derived.by(() => {
  const sources = new Set<string>()
  for (const section of pageSectionsState.pageSections) {
    if (section.type === 'view' && section.view?.section === 'table') {
      sources.add(section.view.$ref)
    }
  }
  return [...sources].sort().join(',')
})

export function syncViewTables() {
  const page = routingState.selectedId
  const key = viewTableSourceKey
  void page
  void key
  untrack(() => {
    const sources = new Set((key === '' ? [] : key.split(',')) as DocumentId[])
    for (const id of [...viewTableSockets.keys()]) {
      if (!sources.has(id)) stopViewTable(id)
    }
    for (const id of sources) startViewTable(id)
  })
  return () =>
    untrack(() => {
      for (const id of [...viewTableSockets.keys()]) stopViewTable(id)
    })
}

export async function fetchPageSections(
  id: DocumentId,
): Promise<PageSectionEntry[]> {
  if (!canReadReference(id)) {
    throw new Error('You do not have access to that page.')
  }
  const socket = new DocumentSocket(
    id,
    { kind: 'stream' },
    {
      canWrite: () => false,
    },
  )
  socket.connect()
  try {
    const initial = await socket.waitForInitial(15_000)
    const document = new WasmCrdtDocument()
    document.loadSnapshot(initial)
    return parseSnapshot(document).blocks ?? []
  } finally {
    socket.close()
  }
}

export async function saveTableConfig(
  config: TableSectionConfig,
): Promise<boolean> {
  const section = tableDataState.tableSection
  if (!section) return false
  return savePageSection({ id: section.id, type: 'table', table: config })
}
