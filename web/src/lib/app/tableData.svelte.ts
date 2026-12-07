import {
  DOCUMENT_UNAVAILABLE,
  DocumentSocket,
  isDocumentRefused,
} from '@/lib/api/socket'
import type { DocumentId } from '@/lib/models/ids'
import type { TableSectionConfig } from '@/lib/models/types'
import {
  accessState,
  ensureReferenceMetadata,
  referenceAccess,
  referenceVisible,
} from './access.svelte'
import { canvasDocumentIds } from './canvas.svelte'
import { documentsState } from './documents.svelte'
import { pageSectionsState, savePageSection } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { isLocalTableRow } from './tableCells.svelte'
import { viewSourceBlock, viewSourceState } from './viewSources.svelte'

class TableDataState {
  tableDocValues = $state<Record<DocumentId, Record<string, unknown>>>({})
  tableDocRedacted = $state<Record<DocumentId, boolean>>({})
  /**
   * FR-ACCESS-012: documents hidden only because the device is offline and
   * knows nothing of them; their cells show as not available offline.
   */
  tableDocOffline = $state<Record<DocumentId, boolean>>({})
  /**
   * DR-0037: the tables the open page's views show, by view block id, with
   * where their pages are in being read. A view object on a canvas is keyed
   * by its document id (DR-0057).
   * Plain getters track underlying state inside each caller's reactive scope
   * without creating module-level `$derived` nodes that can become inert.
   */
  get viewTables(): {
    configs: Record<string, TableSectionConfig>
    statuses: Record<string, 'idle' | 'loading' | 'ready' | 'error'>
    errors: Record<string, string>
  } {
    const configs: Record<string, TableSectionConfig> = {}
    const statuses: Record<string, 'idle' | 'loading' | 'ready' | 'error'> = {}
    const errors: Record<string, string> = {}
    for (const section of pageSectionsState.pageAndCanvasSections) {
      if (section.type !== 'view' || section.draft || !section.view) continue
      const source = viewSourceState(section.view.$ref)
      const target = viewSourceBlock(section.view.$ref, section.view.block)
      if (target?.type === 'table') {
        configs[section.id] = target.table ?? { columns: [], rows: [], cells: {} }
        statuses[section.id] = 'ready'
      } else if (source?.status === 'error') {
        statuses[section.id] = 'error'
        errors[section.id] = source.error
      } else if (!source || source.status === 'loading') {
        statuses[section.id] = 'loading'
      }
    }
    return { configs, statuses, errors }
  }
  get viewTableConfigs(): Record<string, TableSectionConfig> {
    return this.viewTables.configs
  }
  get viewTableStatuses(): Record<string, 'idle' | 'loading' | 'ready' | 'error'> {
    return this.viewTables.statuses
  }
  get viewTableErrors(): Record<string, string> {
    return this.viewTables.errors
  }
  activeTableSectionId = $state<string | null>(null)
  // DR-0057: a table object on a canvas is a table like a page's.
  get tableSection() {
    return (
      pageSectionsState.pageAndCanvasSections.find(
        (section) =>
          section.id === this.activeTableSectionId && section.type === 'table',
      ) ??
      pageSectionsState.pageAndCanvasSections.find(
        (section) => section.type === 'table',
      ) ??
      null
    )
  }
  get tableConfig(): TableSectionConfig {
    return this.tableSection?.table ?? { columns: [], rows: [], cells: {} }
  }
  get tableConfigs(): TableSectionConfig[] {
    return pageSectionsState.pageAndCanvasSections.flatMap((section) =>
      section.type === 'table'
        ? [section.table ?? { columns: [], rows: [], cells: {} }]
        : [],
    )
  }
}

export const tableDataState = new TableDataState()

// Values on their way to a document, oldest first. A document is shown with
// them on top of what it holds, so a state heard from the server before a
// write is stored never takes the written values back (FR-CANVAS-156).
const pendingWrites = new Map<DocumentId, Array<Record<string, unknown>>>()

/**
 * Show `properties` as what document `id` holds, with the values still on
 * their way to it on top: a value of `undefined` is a property being removed.
 * Returns what is shown.
 */
export function showDocumentValues(
  id: DocumentId,
  properties: Record<string, unknown>,
): Record<string, unknown> {
  const next = { ...properties }
  for (const pending of pendingWrites.get(id) ?? []) {
    for (const [path, value] of Object.entries(pending)) {
      if (value === undefined) delete next[path]
      else next[path] = value
    }
  }
  tableDataState.tableDocValues = {
    ...tableDataState.tableDocValues,
    [id]: next,
  }
  return next
}

/**
 * Note that `values` are on their way to document `id`. Returns the function
 * that takes them off again once they are stored or have failed; it does not
 * change what is shown.
 */
export function beginDocumentWrite(
  id: DocumentId,
  values: Record<string, unknown>,
): () => void {
  pendingWrites.set(id, [...(pendingWrites.get(id) ?? []), values])
  return () => {
    const rest = (pendingWrites.get(id) ?? []).filter(
      (entry) => entry !== values,
    )
    if (rest.length > 0) pendingWrites.set(id, rest)
    else pendingWrites.delete(id)
  }
}

const tableDocSockets = new Map<DocumentId, DocumentSocket>()

export function stopTableSubscriptions(): void {
  if (
    tableDocSockets.size === 0 &&
    Object.keys(tableDataState.tableDocValues).length === 0 &&
    Object.keys(tableDataState.tableDocRedacted).length === 0 &&
    Object.keys(tableDataState.tableDocOffline).length === 0
  ) {
    return
  }
  for (const socket of tableDocSockets.values()) socket.close()
  tableDocSockets.clear()
  tableDataState.tableDocValues = {}
  tableDataState.tableDocRedacted = {}
  tableDataState.tableDocOffline = {}
}

/** FR-ACCESS-012: mark or clear a document as not available offline. */
function setTableDocOffline(id: DocumentId, offline: boolean): void {
  if ((tableDataState.tableDocOffline[id] === true) === offline) return
  const next = { ...tableDataState.tableDocOffline }
  if (offline) next[id] = true
  else delete next[id]
  tableDataState.tableDocOffline = next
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
    setTableDocOffline(id, false)
  }
  for (const id of required) {
    // Resolve against the real metadata, not the current page as a synthetic
    // parent: until the server confirms the page, the cell must stay hidden
    // instead of opening a subscription the local snapshot cannot vouch for.
    const access = referenceAccess(id)
    const { visible, request, offline } = referenceVisible(id, access)
    // The local snapshot may not know the page yet; resolve its metadata
    // before subscribing. The cell stays redacted until the server confirms
    // the page, so an unknown id never renders cached content.
    if (request) ensureReferenceMetadata(id)
    setTableDocOffline(id, offline)
    if (!visible) {
      const existing = tableDocSockets.get(id)
      if (existing) {
        existing.close()
        tableDocSockets.delete(id)
        const values = { ...tableDataState.tableDocValues }
        delete values[id]
        tableDataState.tableDocValues = values
      }
      // FR-ACCESS-012: unknown while offline is hidden as not available
      // offline, not redacted; it is resolved when the connection returns.
      if (offline) {
        if (tableDataState.tableDocRedacted[id]) {
          const redacted = { ...tableDataState.tableDocRedacted }
          delete redacted[id]
          tableDataState.tableDocRedacted = redacted
        }
        continue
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
          // FR-CANVAS-156: a write still on its way stays shown on top.
          showDocumentValues(id, properties)
          if (tableDataState.tableDocRedacted[id]) {
            const redacted = { ...tableDataState.tableDocRedacted }
            delete redacted[id]
            tableDataState.tableDocRedacted = redacted
          }
        },
        onError(message) {
          // The local snapshot could resolve the cell but the server denied
          // it (or the page is gone): hide the values and redact the cell.
          if (!isDocumentRefused(message)) return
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
        onStatus(status, detail) {
          // A fatal hub close drops the subscription without an error text.
          // Hide the values, remember the denial, and let the next sync skip
          // this target instead of reconnecting to a dead document. A closed
          // connection is not one: the subscription comes back with it, and
          // redacting every row of every table would outlast the drop.
          if (status !== 'closed' || detail !== DOCUMENT_UNAVAILABLE) return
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
  // FR-CANVAS-010: the objects of the page's canvases, and of the canvases
  // its views show (FR-CANVAS-141), and the documents their properties point
  // at, are subscribed and redacted like table rows.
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

export async function saveTableConfig(
  config: TableSectionConfig,
): Promise<boolean> {
  const section = tableDataState.tableSection
  if (!section) return false
  return savePageSection({ id: section.id, type: 'table', table: config })
}
