import { untrack } from 'svelte'
import { readPageState } from '@/lib/api/documentSockets'
import {
  openReplica,
  type Replica,
  type ReplicaWrite,
} from '@/lib/api/replicas'
import { isUnsyncedDocument } from '@/lib/api/offline'
import {
  DOCUMENT_UNAVAILABLE,
  DocumentSocket,
  isDocumentRefused,
} from '@/lib/api/socket'
import {
  errorText,
  parseSnapshot,
  readBlock,
  readBlocksInside,
  setBlockFields,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  checklistEntryMapping,
  type ChecklistItemState,
} from '@/lib/models/checklist'
import {
  checklistIndent,
  normalizeChecklistIndents,
} from '@/lib/models/checklistIndent'
import { rebaseChecklistList } from '@/lib/models/checklistRebase'
import {
  checklistEntryAnnotation,
  checklistEntryItems,
  checklistViewItems,
} from '@/lib/models/checklistView'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import {
  type CoreBlock,
  isReferenceAnnotation,
  type PageSectionEntry,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import {
  canReadReference,
} from './access.svelte'
import { canvasSectionEntry } from './canvasSections.svelte'
import { connectionState } from './connection.svelte'
import { noticesState } from './notices.svelte'
import {
  type PageBlocksWrite,
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { viewSourceBlock, viewSourceBlocksInside } from './viewSources.svelte'

class BlockChecklistsState {
  /**
   * Per-block checklist content, keyed by the list a block shows: a
   * checklist block's own list (FR-CHECK-054), or the list a view names.
   */
  blockChecklists = $state<Record<string, BlockChecklistState>>({})
}

export const blockChecklistsState = new BlockChecklistsState()

/**
 * DR-0060: a checklist whose entries are blocks inside a checklist block of
 * a page: a checklist block of the open page that names no list document,
 * a checklist object of one of its canvases, or a view of such a block of
 * another page.
 */
interface EntryChecklistSource {
  /** The page that holds the entries. */
  pageId: DocumentId
  /** The checklist block they lie inside. */
  blockId: string
  /** A view of another page's checklist, read-only (FR-CHECK-046). */
  view: boolean
  /**
   * FR-CANVAS-182: for a checklist object of a canvas of the open page, the
   * canvas block its checklist block lies inside. That block is written
   * with the object's first entry (FR-CANVAS-205).
   */
  container: string | null
}

function entryChecklistSource(
  section: PageSectionEntry | undefined,
): EntryChecklistSource | null {
  if (section?.type === 'checklist') {
    const canvas = canvasSectionEntry(section.id)
    if (canvas?.viewed) {
      // FR-CANVAS-141: a checklist object of a canvas that a view of this
      // page shows, read from the viewed page, read only.
      const view = pageSectionsState.pageSections.find(
        (entry) => entry.id === canvas.canvasId,
      )
      const pageId = view?.type === 'view' ? view.view?.$ref : undefined
      return pageId
        ? { pageId, blockId: section.id, view: true, container: null }
        : null
    }
    const pageId = routingState.selectedId
    if (!pageId) return null
    if (canvas) {
      return {
        pageId,
        blockId: section.id,
        view: false,
        container: canvas.canvasId,
      }
    }
    if (section.checklist) return null
    return { pageId, blockId: section.id, view: false, container: null }
  }
  if (section?.type === 'view' && !section.draft && section.view) {
    // FR-SECTION-117: a view of a checklist whose entries are blocks of its
    // page reads them from that page.
    const target = viewSourceBlock(section.view.$ref, section.view.block)
    if (target?.type !== 'checklist' || target.checklist) return null
    return {
      pageId: section.view.$ref,
      blockId: target.id,
      view: true,
      container: null,
    }
  }
  return null
}

/** The entries of `source`, in order, each read whole. */
function entryChecklistBlocks(
  source: EntryChecklistSource,
): readonly CoreBlock[] {
  return source.view
    ? viewSourceBlocksInside(source.pageId, source.blockId)
    : (pageDocumentState.snapshot.inside?.[source.blockId] ?? [])
}

const ENTRY_SECTION_PREFIX = 'entries:'

class EntryChecklistsState {
  /**
   * DR-0060: every checklist the page shows whose entries are blocks, by the
   * block that shows it, read from the page document (or, for a view, the
   * viewed page): what it shows is always what the page holds.
   */
  checklists = $derived.by(entryChecklists)
}

const entryChecklistsState = new EntryChecklistsState()

function entryChecklists(): Record<string, BlockChecklistState> {
  const checklists: Record<string, BlockChecklistState> = {}
  for (const section of pageSectionsState.pageAndCanvasSections) {
    const source = entryChecklistSource(section)
    if (!source) continue
    const blocks = entryChecklistBlocks(source)
    checklists[section.id] = {
      sourceId: source.pageId,
      section: `${ENTRY_SECTION_PREFIX}${section.id}`,
      sectionId: section.id,
      annotations: blocks.map(checklistEntryAnnotation),
      items: checklistEntryItems(section.id, blocks),
      entries: {
        blockId: source.blockId,
        view: source.view,
        container: source.container,
        blocks,
      },
    }
  }
  return checklists
}

/** The checklist of entry blocks block `sectionId` shows, if it shows one. */
function entryChecklistFor(sectionId: string): BlockChecklistState | null {
  return entryChecklistsState.checklists[sectionId] ?? null
}

/**
 * DR-0037: the list a block shows. A checklist block names its own list in
 * `checklist.$ref`; a view names a block of another page, and shows that
 * block's list while the block is a checklist.
 */
function blockChecklistSource(
  section: PageSectionEntry | undefined,
): { sourceId: DocumentId; section: string } | null {
  if (section?.type === 'checklist') {
    return section.checklist
      ? { sourceId: section.checklist.$ref, section: 'checklist' }
      : null
  }
  if (section?.type === 'view' && !section.draft && section.view) {
    const target = viewSourceBlock(section.view.$ref, section.view.block)
    const list = target?.type === 'checklist' ? target.checklist?.$ref : null
    return list ? { sourceId: list, section: 'checklist' } : null
  }
  return null
}

interface BlockChecklistState {
  /** The list document, or for entry blocks the page that holds them. */
  sourceId: DocumentId
  section: string
  sectionId: string
  /**
   * The entries in order, as the list writers change them. For entry
   * blocks, each names the entry's block (`checklistEntryAnnotation`).
   */
  annotations: ReferenceAnnotation[]
  items: ChecklistItemState[]
  /**
   * DR-0060: set when the entries are blocks inside block `blockId` of the
   * page `sourceId`, in their order, each read whole.
   */
  entries?: {
    blockId: string
    view: boolean
    /** See `EntryChecklistSource.container`. */
    container: string | null
    blocks: readonly CoreBlock[]
  }
}

export function blockChecklistKey(sourceId: DocumentId, section: string) {
  return `${sourceId}|${section}`
}

function blockChecklist(sourceId: DocumentId, section: string) {
  return (
    blockChecklistsState.blockChecklists[
      blockChecklistKey(sourceId, section)
    ] ?? null
  )
}

function blockChecklistMaps(key: string): {
  values: Map<DocumentId, Record<string, unknown>>
  redacted: Set<DocumentId>
  unanswered: Set<DocumentId>
} {
  let values = blockChecklistItemValues.get(key)
  if (!values) {
    values = new Map()
    blockChecklistItemValues.set(key, values)
  }
  let redacted = blockChecklistItemRedacted.get(key)
  if (!redacted) {
    redacted = new Set()
    blockChecklistItemRedacted.set(key, redacted)
  }
  let unanswered = blockChecklistItemUnanswered.get(key)
  if (!unanswered) {
    unanswered = new Set()
    blockChecklistItemUnanswered.set(key, unanswered)
  }
  return { values, redacted, unanswered }
}

/**
 * FR-CHECK-065: whether a failed read of an entry is the server refusing its
 * document (gone, in the trash, or not readable). A connection that is down
 * or slow to answer, or an entry this device has no copy of offline, is not:
 * the entry waits for its subscription instead of being redacted.
 */
function entryRefused(error: unknown): boolean {
  return isDocumentRefused(errorText(error))
}

const refreshesQueued = new Set<string>()
let refreshScheduled = false

/**
 * The next frame of the screen, or a timer where frames do not run: a tab
 * hidden before its frame comes still runs it, from the timer.
 */
function nextFrame(run: () => void): void {
  let done = false
  const once = () => {
    if (done) return
    done = true
    run()
  }
  if (
    typeof requestAnimationFrame === 'function' &&
    typeof document !== 'undefined' &&
    document.visibilityState === 'visible'
  ) {
    requestAnimationFrame(once)
    setTimeout(once, 100)
  } else {
    setTimeout(once, 16)
  }
}

/**
 * FR-CHECK-062: recompute a block's rows once per frame of the screen for
 * every entry value that arrived meanwhile. Values arrive in bursts on their
 * own tasks (a frame of the server's answers, or one read of the device's
 * copy per entry when the server is slow to answer), and rebuilding every
 * row for each of them drew the entries one by one.
 */
function queueBlockChecklistRefresh(key: string): void {
  refreshesQueued.add(key)
  if (refreshScheduled) return
  refreshScheduled = true
  nextFrame(() => {
    refreshScheduled = false
    const keys = [...refreshesQueued]
    refreshesQueued.clear()
    for (const queued of keys) refreshBlockChecklistItems(queued)
  })
}

const NONE: ReadonlySet<DocumentId> = new Set()

/**
 * FR-CHECK-065: whether the device may read the document `id` a document
 * entry shows, placed under its list `parentId`: `read` when it may (or
 * cannot tell, the core being unavailable), `denied` when its access model
 * says no. The model is built with the entry in that place, so it always
 * knows the entry; only a page an entry pointed at could be unknown
 * (FR-CHECK-091).
 */
function entryAccess(id: DocumentId, parentId: DocumentId): 'read' | 'denied' {
  return canReadReference(id, parentId) ? 'read' : 'denied'
}

/**
 * FR-CHECK-064: the unanswered entries to show as not available offline. Only
 * while the network is offline: an entry the server is slow to answer, or
 * that waits for a dropped connection to come back, shows as not loaded.
 */
function shownOffline(unanswered: ReadonlySet<DocumentId>): ReadonlySet<DocumentId> {
  return connectionState.networkOnline ? NONE : unanswered
}

/**
 * FR-CHECK-064: rebuild the rows of every block with unanswered entries when
 * the network goes offline or comes back, so they switch between not
 * available offline and not loaded. An effect: it tracks the network state.
 */
export function refreshBlockChecklistsOnNetworkChange(): void {
  void connectionState.networkOnline
  untrack(() => {
    for (const key of Object.keys(blockChecklistsState.blockChecklists)) {
      if ((blockChecklistItemUnanswered.get(key)?.size ?? 0) > 0) {
        refreshBlockChecklistItems(key)
      }
    }
  })
}

/** Recompute a view's rows from the item values already received. */
function refreshBlockChecklistItems(key: string): void {
  const state = blockChecklistsState.blockChecklists[key]
  if (!state) return
  const { values, redacted, unanswered } = blockChecklistMaps(key)
  const items = checklistViewItems(
    state.sectionId,
    state.annotations,
    values,
    redacted,
    pagePropertiesState.propertyDocumentOptions,
    shownOffline(unanswered),
  )
  blockChecklistsState.blockChecklists = {
    ...blockChecklistsState.blockChecklists,
    [key]: { ...state, items },
  }
}

/**
 * Keep every linked checklist view live. A view reads its source array and
 * each entry page; without these sockets a row added, removed, relabelled, or
 * toggled in the source never reaches an open view.
 */
function syncBlockChecklistItemSockets(
  key: string,
  /** The list the entries are parts of. */
  sourceId: DocumentId,
  annotations: ReferenceAnnotation[],
): void {
  const { values, redacted, unanswered } = blockChecklistMaps(key)
  let sockets = blockChecklistItemSockets.get(key)
  if (!sockets) {
    sockets = new Map()
    blockChecklistItemSockets.set(key, sockets)
  }
  const active = new Set(annotations.map((annotation) => annotation.$ref))
  for (const [id, socket] of sockets) {
    if (active.has(id)) continue
    socket.close()
    sockets.delete(id)
    values.delete(id)
    redacted.delete(id)
    unanswered.delete(id)
  }
  for (const annotation of annotations) {
    const id = annotation.$ref
    if (sockets.has(id)) continue
    const access = entryAccess(id, sourceId)
    if (access === 'denied') {
      redacted.add(id)
      values.set(id, {})
      continue
    }
    const paths = new Set<string>()
    for (const entry of annotations) {
      if (entry.$ref !== id) continue
      const mapping = checklistEntryMapping(entry)
      if (mapping.label !== '') paths.add(mapping.label)
      if (mapping.done !== '') paths.add(mapping.done)
    }
    // FR-CHECK-065: the server refused the entry's document. Its socket stays
    // in the map, so the next sync does not subscribe to it again.
    const refuse = () => {
      if (blockChecklistItemSockets.get(key)?.get(id) !== socket) return
      redacted.add(id)
      unanswered.delete(id)
      values.set(id, {})
      queueBlockChecklistRefresh(key)
    }
    const socket = new DocumentSocket(
      id,
      { kind: 'sections', sections: ['properties', ...paths] },
      {
        canWrite: () => false,
        onSectionEvent(event) {
          const current = { ...(values.get(id) ?? {}) }
          if (event.present) current[event.section] = event.value
          else delete current[event.section]
          values.set(id, current)
          redacted.delete(id)
          unanswered.delete(id)
          queueBlockChecklistRefresh(key)
        },
        onError(message) {
          if (entryRefused(message)) refuse()
        },
        onStatus(status, detail) {
          // A closed connection is not a refusal: the entry keeps what it
          // shows, and its subscription comes back with the connection. Only
          // the server dropping the document closes it for good.
          if (status === 'closed' && detail === DOCUMENT_UNAVAILABLE) refuse()
        },
      },
    )
    sockets.set(id, socket)
    socket.connect()
  }
}

/**
 * Show a block checklist's new list of entries. Used for changes that arrive
 * from the list document and for the ones this session writes, so a local
 * change never waits on reading the document back: that read can run ahead
 * of the server saving the write and return the list as it was before.
 */
function applyBlockChecklistAnnotations(
  key: string,
  sourceId: DocumentId,
  annotations: ReferenceAnnotation[],
): void {
  const state = blockChecklistsState.blockChecklists[key]
  if (!state) return
  blockChecklistRevisions.set(key, (blockChecklistRevisions.get(key) ?? 0) + 1)
  blockChecklistsState.blockChecklists = {
    ...blockChecklistsState.blockChecklists,
    [key]: { ...state, annotations },
  }
  syncBlockChecklistItemSockets(key, sourceId, annotations)
  refreshBlockChecklistItems(key)
  void readBlockChecklistItemValues(key, annotations)
    .then(() => refreshBlockChecklistItems(key))
    .catch((error) => {
      noticesState.editorError = errorText(error)
    })
}

function connectBlockChecklistSource(
  key: string,
  sourceId: DocumentId,
  section: string,
): void {
  if (blockChecklistSourceSockets.has(key)) return
  const socket = new DocumentSocket(
    sourceId,
    { kind: 'sections', sections: [section] },
    {
      canWrite: () => false,
      onSectionEvent(event) {
        if (event.section !== section) return
        applyBlockChecklistAnnotations(
          key,
          sourceId,
          Array.isArray(event.value)
            ? event.value.filter(isReferenceAnnotation)
            : [],
        )
      },
    },
  )
  blockChecklistSourceSockets.set(key, socket)
  socket.connect()
}

async function readBlockChecklistItemValues(
  key: string,
  annotations: ReferenceAnnotation[],
): Promise<void> {
  const { values, redacted, unanswered } = blockChecklistMaps(key)
  await Promise.all(
    annotations.map(async (annotation) => {
      if (values.has(annotation.$ref) || redacted.has(annotation.$ref)) {
        return
      }
      // NFR-WS-004: an entry the block subscribes to gets its values from
      // that subscription, whose answer carries them; reading its state as
      // well would cost every entry a request of its own.
      const socket = blockChecklistItemSockets.get(key)?.get(annotation.$ref)
      if (socket) {
        try {
          await socket.waitForInitial(15_000)
        } catch (error) {
          // An entry removed meanwhile is no longer the block's concern.
          if (blockChecklistItemSockets.get(key)?.get(annotation.$ref) !== socket) {
            return
          }
          if (values.has(annotation.$ref)) return
          // FR-CHECK-065: only the server refusing the entry redacts it. Not
          // cached offline, or no answer in time, leaves it unanswered: not
          // available offline while the network is offline, not loaded
          // otherwise. Its subscription fills it in once the connection
          // returns.
          if (!entryRefused(error)) {
            unanswered.add(annotation.$ref)
            return
          }
          redacted.add(annotation.$ref)
          values.set(annotation.$ref, {})
        }
        return
      }
      try {
        const itemInitial = await readPageState(annotation.$ref)
        const itemDocument = new WasmCrdtDocument()
        itemDocument.loadSnapshot(itemInitial)
        const itemSnapshot = parseSnapshot(itemDocument)
        values.set(annotation.$ref, {
          ...itemSnapshot.sections,
          properties: itemSnapshot.properties,
        })
        redacted.delete(annotation.$ref)
        unanswered.delete(annotation.$ref)
      } catch (error) {
        // FR-CHECK-065: as above; the entry's subscription, opened when the
        // block is synced, fills in an entry left unanswered here.
        if (!entryRefused(error)) {
          unanswered.add(annotation.$ref)
          return
        }
        redacted.add(annotation.$ref)
        values.set(annotation.$ref, {})
      }
    }),
  )
}

function stopBlockChecklist(key: string): void {
  blockChecklistSourceSockets.get(key)?.close()
  blockChecklistSourceSockets.delete(key)
  blockChecklistReplicas.get(key)?.release()
  blockChecklistReplicas.delete(key)
  const sockets = blockChecklistItemSockets.get(key)
  if (sockets) {
    for (const socket of sockets.values()) socket.close()
    blockChecklistItemSockets.delete(key)
  }
  blockChecklistItemValues.delete(key)
  blockChecklistItemRedacted.delete(key)
  blockChecklistItemUnanswered.delete(key)
  if (key in blockChecklistsState.blockChecklists) {
    const next = { ...blockChecklistsState.blockChecklists }
    delete next[key]
    blockChecklistsState.blockChecklists = next
  }
}

function stopAllBlockChecklists(): void {
  for (const key of new Set([
    ...blockChecklistSourceSockets.keys(),
    ...blockChecklistReplicas.keys(),
    ...blockChecklistItemSockets.keys(),
    ...Object.keys(blockChecklistsState.blockChecklists),
  ])) {
    stopBlockChecklist(key)
  }
}

/**
 * Build the rendered rows for a checklist block from a known annotation
 * list. Writers use this with the annotations they just wrote, so a block
 * never has to read back a document that was created moments ago.
 */
export async function buildBlockChecklistItems(
  sectionId: string,
  annotations: ReferenceAnnotation[],
  key: string,
): Promise<ChecklistItemState[]> {
  await readBlockChecklistItemValues(key, annotations)
  const { values, redacted, unanswered } = blockChecklistMaps(key)
  return checklistViewItems(
    sectionId,
    annotations,
    values,
    redacted,
    pagePropertiesState.propertyDocumentOptions,
    shownOffline(unanswered),
  )
}

export function primeBlockChecklist(
  sourceId: DocumentId,
  section: string,
  sectionId: string,
  annotations: ReferenceAnnotation[],
  items: ChecklistItemState[],
): void {
  const key = blockChecklistKey(sourceId, section)
  blockChecklistRevisions.set(key, (blockChecklistRevisions.get(key) ?? 0) + 1)
  blockChecklistsState.blockChecklists = {
    ...blockChecklistsState.blockChecklists,
    [key]: {
      sourceId,
      section,
      sectionId,
      annotations,
      items,
    },
  }
}

export async function loadBlockChecklist(
  sectionId: string,
  sourceId: DocumentId,
  section: string,
): Promise<void> {
  const key = blockChecklistKey(sourceId, section)
  if (blockChecklistLoads.has(key)) return
  blockChecklistLoads.add(key)
  try {
    const revision = blockChecklistRevisions.get(key) ?? 0
    const initial = await readPageState(sourceId)
    if ((blockChecklistRevisions.get(key) ?? 0) !== revision) {
      // The list was set while this read was under way (a paste primes it,
      // a write or a live event replaces it). The read may predate that, so
      // keep what is there and only make sure it stays live.
      const current = blockChecklistsState.blockChecklists[key]
      connectBlockChecklistSource(key, sourceId, section)
      if (current) {
        syncBlockChecklistItemSockets(key, sourceId, current.annotations)
        refreshBlockChecklistItems(key)
      }
      return
    }
    const document = new WasmCrdtDocument()
    document.loadSnapshot(initial)
    const source = parseSnapshot(document)
    const raw = source.sections[section]
    const annotations = Array.isArray(raw)
      ? raw.filter(isReferenceAnnotation)
      : []
    // A first load shows placeholder rows until the entries resolve. A
    // reload keeps the resolved rows and swaps them once the new ones exist.
    const reloading = blockChecklistsState.blockChecklists[key] !== undefined
    if (!reloading) {
      primeBlockChecklist(
        sourceId,
        section,
        sectionId,
        annotations,
        checklistViewItems(
          sectionId,
          annotations,
          new Map(),
          new Set(),
          pagePropertiesState.propertyDocumentOptions,
        ),
      )
    }
    const loaded = blockChecklistRevisions.get(key) ?? 0
    connectBlockChecklistSource(key, sourceId, section)
    syncBlockChecklistItemSockets(key, sourceId, annotations)
    const items = await buildBlockChecklistItems(sectionId, annotations, key)
    const current = blockChecklistsState.blockChecklists[key]
    if (current && (blockChecklistRevisions.get(key) ?? 0) === loaded) {
      blockChecklistsState.blockChecklists = {
        ...blockChecklistsState.blockChecklists,
        [key]: reloading
          ? { ...current, annotations, items }
          : { ...current, items },
      }
    } else if (current) {
      // Replaced while the entries were resolving: show the newer list.
      refreshBlockChecklistItems(key)
    }
  } catch (error) {
    noticesState.editorError = errorText(error)
  } finally {
    blockChecklistLoads.delete(key)
  }
}

/**
 * The list block `sectionId` shows: a page block, or a checklist or view
 * object on one of the page's canvases, keyed by its document id (DR-0057).
 */
function sectionChecklistSource(sectionId: string) {
  return blockChecklistSource(
    pageSectionsState.pageAndCanvasSections.find(
      (entry) => entry.id === sectionId,
    ),
  )
}

export function blockChecklistItems(sectionId: string): ChecklistItemState[] {
  const entries = entryChecklistFor(sectionId)
  if (entries) return entries.items
  const source = sectionChecklistSource(sectionId)
  if (!source) return []
  return blockChecklist(source.sourceId, source.section)?.items ?? []
}

export function blockChecklistForSection(
  sectionId: string,
): BlockChecklistState | null {
  const entries = entryChecklistFor(sectionId)
  if (entries) return entries
  const source = sectionChecklistSource(sectionId)
  return source ? blockChecklist(source.sourceId, source.section) : null
}

/** The checklist a page or canvas block shows whose rows hold row `key`. */
export function checklistShowingEntry(key: string): BlockChecklistState | null {
  for (const section of pageSectionsState.pageAndCanvasSections) {
    const state = blockChecklistForSection(section.id)
    if (state?.items.some((item) => item.key === key)) return state
  }
  return null
}


/**
 * FR-CHECK-032, FR-CHECK-058: read the given entries again and swap their
 * values in place. The block keeps every value it has while the read runs:
 * emptying them would draw each row as a placeholder until the read is
 * back, and leave the entries' live subscriptions writing to values nobody
 * reads. Without entries, the list itself is read again.
 */
export async function refreshBlockChecklist(
  sectionId: string,
  entryIds: readonly DocumentId[] = [],
): Promise<void> {
  const state = blockChecklistForSection(sectionId)
  if (!state) return
  const key = blockChecklistKey(state.sourceId, state.section)
  // DR-0060: an entry block shows what the page holds: nothing is read.
  if (state.entries) return
  const documents = entryIds
  if (documents.length === 0) {
    await loadBlockChecklist(sectionId, state.sourceId, state.section)
    return
  }
  const { values, redacted, unanswered } = blockChecklistMaps(key)
  await Promise.all(
    documents.map(async (id) => {
      try {
        const itemDocument = new WasmCrdtDocument()
        itemDocument.loadSnapshot(await readPageState(id))
        const itemSnapshot = parseSnapshot(itemDocument)
        values.set(id, {
          ...itemSnapshot.sections,
          properties: itemSnapshot.properties,
        })
        redacted.delete(id)
        unanswered.delete(id)
      } catch {
        // Keep what is shown; the entry's subscription brings changes.
      }
    }),
  )
  refreshBlockChecklistItems(key)
}

/**
 * FR-CHECK-058: show a change to an entry's value at once, before the write
 * that makes it is answered. A final refusal resets the entry's document,
 * and its subscription brings the stored value back (FR-SYNC-037).
 */
export function setBlockChecklistEntryValue(
  sectionId: string,
  entryId: DocumentId,
  path: string,
  value: unknown,
  isProperty: boolean,
): void {
  const state = blockChecklistForSection(sectionId)
  // A nested path is left to the entry's subscription.
  if (!state || path === '' || path.includes('.')) return
  // DR-0060: an entry block's own values change with the page at once.
  if (state.entries) return
  const document = entryId
  const key = blockChecklistKey(state.sourceId, state.section)
  const { values } = blockChecklistMaps(key)
  const current = values.get(document) ?? {}
  const properties =
    current.properties && typeof current.properties === 'object'
      ? (current.properties as Record<string, unknown>)
      : {}
  values.set(
    document,
    isProperty
      ? { ...current, properties: { ...properties, [path]: value } }
      : { ...current, [path]: value },
  )
  refreshBlockChecklistItems(key)
}

export function checklistListFor(sectionId?: string): ReferenceAnnotation[] {
  const block = sectionId ? blockChecklistForSection(sectionId) : null
  return block ? block.annotations : []
}

export async function setChecklistList(
  sectionId: string | undefined,
  next: ReferenceAnnotation[],
  options: { requires?: DocumentId[] } = {},
): Promise<boolean> {
  // Every write to a checklist array goes through here or through the
  // paste/draft paths, so normalize once to keep removed parents from
  // leaving orphaned indents.
  const normalized = normalizeChecklistIndents(next)
  const entries = sectionId ? entryChecklistFor(sectionId) : null
  if (entries) {
    // DR-0060: what changed from the list on screen, written to the entries
    // it names, so a change someone else made meanwhile stays.
    return writeEntryChecklist(entries, entries.annotations, normalized).sent
  }
  if (sectionId && blockChecklistForSection(sectionId)) {
    // DR-0051: `next` was computed from the list on screen; the replica may
    // already hold entries the screen does not show yet (one just added, or
    // a collaborator's), and they must survive this change.
    const base = checklistListFor(sectionId)
    const shown = new Set(base.map((annotation) => annotation.$ref))
    // FR-SYNC-038: an entry the server refused for good is never named again
    // (an undo would otherwise put it back), and one the change brings back
    // that is still being created goes with its creation if it is refused.
    const wanted = normalized.filter(
      (annotation) => !refusedChecklistEntries.has(annotation.$ref),
    )
    const requires = [
      ...(options.requires ?? []),
      ...wanted
        .filter((annotation) => !shown.has(annotation.$ref))
        .map((annotation) => tryDocumentId(annotation.$ref))
        .filter((id): id is DocumentId => id !== null && isUnsyncedDocument(id)),
    ]
    const written = await writeBlockChecklist(
      sectionId,
      (current) =>
        normalizeChecklistIndents(
          rebaseChecklistList(base, wanted, current).filter(
            (annotation) => !refusedChecklistEntries.has(annotation.$ref),
          ),
        ),
      requires.length > 0 ? { requires } : {},
    )
    return written !== null
  }
  return false
}

export async function updateBlockChecklistArray(
  sectionId: string,
  change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
): Promise<boolean> {
  return (await writeBlockChecklist(sectionId, change)) !== null
}

/**
 * DR-0051: change a checklist block's list through the device's replica of
 * it. The change applies to the replica at once and the block shows it in
 * the same frame; the server's answer comes later. A final refusal rolls the
 * list back to the server's (`FR-SYNC-037`), and the block follows. Null when
 * nothing was written.
 */
export async function writeBlockChecklist(
  sectionId: string,
  change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
  options: {
    requires?: DocumentId[]
    /** Runs in the same step that shows the change, before any render. */
    applied?: (next: ReferenceAnnotation[]) => void
  } = {},
): Promise<ReplicaWrite | null> {
  const state = blockChecklistForSection(sectionId)
  if (!state) return null
  if (state.entries) {
    // DR-0060: one update of the page, stored or rolled back with it. A
    // change the core refused in part is told as refused, as a list
    // document's is, so its writer says what was lost.
    const next = change(state.annotations)
    const written = writeEntryChecklist(state, state.annotations, next)
    if (!written.sent) return null
    options.applied?.(next)
    return {
      key: null,
      outcome: Promise.resolve(written.refused === null ? 'stored' : 'refused'),
    }
  }
  const key = blockChecklistKey(state.sourceId, state.section)
  try {
    const replica = blockChecklistReplica(key, state.sourceId)
    // Set by the change below; a closure assignment TypeScript cannot see.
    let next = null as ReferenceAnnotation[] | null
    const written = await replica.write((document) => {
      // The replica holds the server's list and this device's unanswered
      // changes to it, so a change made a moment ago is part of `current`.
      const raw: unknown = JSON.parse(document.getSection(state.section) || 'null')
      const current = Array.isArray(raw) ? raw.filter(isReferenceAnnotation) : []
      next = change(current)
      return document.setSection(state.section, JSON.stringify(next))
    }, { requires: options.requires })
    if (next) {
      applyBlockChecklistAnnotations(key, state.sourceId, next)
      options.applied?.(next)
    }
    return written
  } catch (error) {
    noticesState.editorError = errorText(error)
    return null
  }
}

/**
 * DR-0060: the last whole value this session knew of an entry block it made
 * or removed, by its id, so that adding it, and an undo or a redo that puts
 * it back, writes it as it was: its label, its checked state, and its
 * indent.
 */
const knownEntryBlocks = new Map<string, CoreBlock>()

/** Remember an entry block whole, for the write that adds it (again). */
export function rememberEntryBlock(entry: CoreBlock): void {
  const { parent: _parent, ...whole } = entry
  knownEntryBlocks.set(entry.id, whole)
}

/**
 * Of `values` in their order, the ones that already stand in increasing
 * order of `place`, as many as there can be: the entries a reorder leaves
 * where they are, so only the others are moved.
 */
function longestOrdered<T>(values: readonly T[], place: (value: T) => number): Set<T> {
  const tails: number[] = []
  const previous: number[] = []
  values.forEach((value, index) => {
    const at = place(value)
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (place(values[tails[middle] as number] as T) < at) low = middle + 1
      else high = middle
    }
    previous[index] = low > 0 ? (tails[low - 1] as number) : -1
    tails[low] = index
  })
  const kept = new Set<T>()
  let index = tails.length > 0 ? (tails[tails.length - 1] as number) : -1
  while (index >= 0) {
    kept.add(values[index] as T)
    index = previous[index] as number
  }
  return kept
}

/**
 * DR-0060, FR-CHECK-067: write a change of an entry-block checklist's list
 * (`base`, the list on screen, made `wanted`) as changes of the entries it
 * names, in one update of the page: the entries it leaves out are removed
 * with their fields, the ones it adds are added whole where they go, the
 * ones whose order it changes are moved before the entry that follows them,
 * and the indents it changes are written as each entry's field. Nothing
 * else is written, so entries another person added, moved, ticked, or
 * relabelled meanwhile keep that change, and an entry another person
 * removed stays removed (FR-CHECK-068).
 */
function writeEntryChecklist(
  state: BlockChecklistState,
  base: readonly ReferenceAnnotation[],
  wanted: readonly ReferenceAnnotation[],
): PageBlocksWrite {
  const entries = state.entries
  if (!entries || entries.view) return { sent: false, refused: null }
  const parent = entries.blockId
  const container = entries.container
  return writePageBlocksOutcome((document, made) => {
    const current = new Map(
      readBlocksInside(document, parent).map((entry) => [entry.id, entry]),
    )
    const baseById = new Map(base.map((annotation) => [annotation.$ref as string, annotation]))
    const wantedIds = new Set(wanted.map((annotation) => annotation.$ref as string))
    const removed = [...baseById.keys()].filter(
      (id) => !wantedIds.has(id) && current.has(id),
    )
    for (const id of removed) rememberEntryBlock(current.get(id) as CoreBlock)
    if (removed.length > 0) made(document.removeBlockTrees(JSON.stringify(removed)))
    // The entries the change shows, in its order: kept, put back, or new.
    const shown: Array<{
      id: string
      indent: number
      add: CoreBlock | null
    }> = []
    const named = new Set<string>()
    for (const annotation of wanted) {
      const id = annotation.$ref as string
      if (named.has(id)) continue
      named.add(id)
      const indent = checklistIndent(annotation)
      if (current.has(id)) {
        shown.push({ id, indent, add: null })
        continue
      }
      // Shown when the change was made and gone now: removed meanwhile.
      if (baseById.has(id)) continue
      // Every writer that adds an entry remembers it first (a new entry, a
      // paste, the undo of a removal); an id this session never knew names
      // no entry, and nothing is added for it.
      const known = knownEntryBlocks.get(id)
      if (known) shown.push({ id, indent, add: known })
    }
    // What keeps its order stays; the rest of the entries already there goes
    // before the one that follows it, from the last entry up, so what
    // follows is already in its place. A run of entries that move together
    // (one with the ones indented under it) is one move.
    const basePlace = new Map(base.map((annotation, at) => [annotation.$ref as string, at]))
    const stays = longestOrdered(
      shown.filter((entry) => !entry.add && basePlace.has(entry.id)),
      (entry) => basePlace.get(entry.id) as number,
    )
    let following: string | null = null
    let moving: string[] = []
    let movingBefore: string | null = null
    const move = () => {
      if (moving.length === 0) return
      made(document.moveBlocks(JSON.stringify(moving), parent, movingBefore))
      moving = []
    }
    for (let at = shown.length - 1; at >= 0; at -= 1) {
      const entry = shown[at]
      if (!entry || entry.add) continue
      if (stays.has(entry)) {
        move()
      } else {
        if (moving.length === 0) movingBefore = following
        moving.unshift(entry.id)
      }
      following = entry.id
    }
    move()
    // FR-CHECK-076: every entry the change adds is added in one write, so
    // an automation that watches the checklist runs once for them. Each goes
    // before the entry that follows it, the last first, so that one is there
    // already.
    const adds: Array<{ block: CoreBlock; parent: string; before: string | null }> = []
    for (let at = shown.length - 1; at >= 0; at -= 1) {
      const entry = shown[at]
      if (!entry?.add) continue
      const { indent: _indent, parent: _parent, ...whole } = entry.add
      adds.push({
        block: entry.indent > 0 ? { ...whole, indent: entry.indent } : whole,
        parent,
        before: shown[at + 1]?.id ?? null,
      })
    }
    // FR-CANVAS-182, FR-CANVAS-205: a canvas checklist object's checklist
    // block is written with its first entry, under the object's id, so two
    // first entries written at once make one block, which merges.
    if (
      adds.length > 0 &&
      container !== null &&
      readBlock(document, parent) === null
    ) {
      adds.unshift({
        block: { id: parent, type: 'checklist' },
        parent: container,
        before: null,
      })
    }
    if (adds.length > 0) made(document.addBlocks(JSON.stringify(adds)))
    for (const entry of shown) {
      if (entry.add) continue
      const was = baseById.get(entry.id)
      if (was && checklistIndent(was) === entry.indent) continue
      made(
        setBlockFields(document, entry.id, {
          indent: entry.indent > 0 ? entry.indent : null,
        }),
      )
    }
  })
}

/**
 * DR-0060, FR-CHECK-067: change fields of the entry block `entryId` of the
 * open page (its `checked`, `label`, or `indent`) one by one, in one update
 * of the page; a change someone else makes to its other fields stays. An
 * entry that is gone is not written (FR-CHECK-068). True unless the change
 * was refused or the page cannot be written: fields that already hold these
 * values are written as they are, which is no failure.
 */
export function setChecklistEntryFields(
  entryId: string,
  fields: Readonly<Record<string, unknown>>,
): boolean {
  return (
    writePageBlocksOutcome((document, made) => {
      made(setBlockFields(document, entryId, fields))
    }).refused === null
  )
}

/**
 * FR-CHECK-056: what the device just wrote to a new entry, so its row has a
 * label in the frame it is added instead of a placeholder while the entry's
 * own subscription reads it back.
 */
export function seedBlockChecklistEntry(
  sectionId: string,
  entryId: DocumentId,
  values: Record<string, unknown>,
): void {
  const state = blockChecklistForSection(sectionId)
  if (!state) return
  const { values: known } = blockChecklistMaps(
    blockChecklistKey(state.sourceId, state.section),
  )
  if (!known.has(entryId)) known.set(entryId, values)
}

/** The device's replica of a block's list, open while the block is shown. */
function blockChecklistReplica(key: string, sourceId: DocumentId): Replica {
  let replica = blockChecklistReplicas.get(key)
  if (!replica) {
    replica = openReplica(sourceId)
    blockChecklistReplicas.set(key, replica)
  }
  return replica
}

/**
 * FR-SYNC-038: entries whose creation or place in their list the server
 * refused for good. Their documents will never exist, so no later change
 * of a list names them again.
 */
const refusedChecklistEntries = new Set<string>()

export function noteRefusedChecklistEntry(id: DocumentId): void {
  refusedChecklistEntries.add(id)
}

const blockChecklistReplicas = new Map<string, Replica>()

/** Open a block's replica, if the block is still shown. */
function openBlockChecklistReplica(key: string, sourceId: DocumentId): void {
  if (blockChecklistReplicas.has(key)) return
  const shown = pageSectionsState.pageAndCanvasSections.some((section) => {
    const source = blockChecklistSource(section)
    return source !== null && blockChecklistKey(source.sourceId, source.section) === key
  })
  if (shown) blockChecklistReplica(key, sourceId)
}

const blockChecklistLoads = new Set<string>()

// Bumped whenever a block checklist's list is set from something this
// session knows to be current (a paste, a local write, a live event), so a
// slower read of the list document cannot put an older list back.
const blockChecklistRevisions = new Map<string, number>()

const blockChecklistSourceSockets = new Map<string, DocumentSocket>()

const blockChecklistItemSockets = new Map<
  string,
  Map<DocumentId, DocumentSocket>
>()

const blockChecklistItemValues = new Map<
  string,
  Map<DocumentId, Record<string, unknown>>
>()

const blockChecklistItemRedacted = new Map<string, Set<DocumentId>>()

/**
 * FR-CHECK-064: entries whose first read got no answer (the connection is
 * down or did not answer in time) while the device holds no copy of them.
 * They show as not available offline while the network is offline, and as
 * not loaded otherwise; their subscription fills them in.
 */
const blockChecklistItemUnanswered = new Map<string, Set<DocumentId>>()

export function syncBlockChecklists() {
  const page = routingState.selectedId
  if (!page) return
  const wanted = new Set<string>()
  // DR-0057: the checklists and views on the page's canvases are read and
  // written as the page's own blocks are.
  for (const section of pageSectionsState.pageAndCanvasSections) {
    const source = blockChecklistSource(section)
    if (!source) continue
    const key = blockChecklistKey(source.sourceId, source.section)
    wanted.add(key)
    // DR-0051: a checklist block's list is written through a replica; open
    // it with the block so the first entry does not wait for it. A view is
    // read-only and needs none, as is a canvas another page's view shows.
    if (
      section.type === 'checklist' &&
      !canvasSectionEntry(section.id)?.viewed
    ) {
      openBlockChecklistReplica(key, source.sourceId)
    }
    const state = blockChecklistsState.blockChecklists[key]
    if (state) {
      connectBlockChecklistSource(key, state.sourceId, state.section)
      syncBlockChecklistItemSockets(key, state.sourceId, state.annotations)
      continue
    }
    void loadBlockChecklist(section.id, source.sourceId, source.section)
  }
  const stale = [
    ...new Set([
      ...Object.keys(blockChecklistsState.blockChecklists),
      ...blockChecklistReplicas.keys(),
      ...blockChecklistItemSockets.keys(),
    ]),
  ].filter((key) => !wanted.has(key))
  for (const key of stale) stopBlockChecklist(key)
}

export function stopBlockChecklistsOnPageChange() {
  const page = routingState.selectedId
  void page
  return () =>
    untrack(() => {
      stopAllBlockChecklists()
    })
}
