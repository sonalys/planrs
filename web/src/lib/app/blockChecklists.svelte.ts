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
import { errorText, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  checklistEntryMapping,
  type ChecklistItemState,
} from '@/lib/models/checklist'
import { normalizeChecklistIndents } from '@/lib/models/checklistIndent'
import { rebaseChecklistList } from '@/lib/models/checklistRebase'
import { checklistViewItems } from '@/lib/models/checklistView'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import {
  isReferenceAnnotation,
  type PageSectionEntry,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import { canReadReference } from './access.svelte'
import { canvasSectionEntry } from './canvasSections.svelte'
import { connectionState } from './connection.svelte'
import { checklistItemsState } from './checklistItems.svelte'
import {
  linkedChecklistState,
  updateLinkedChecklistArray,
} from './linkedChecklist.svelte'
import { noticesState } from './notices.svelte'
import { applySectionValues } from './pageDocument.svelte'
import { pagePropertiesState } from './pageProperties.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { viewSourceBlock } from './viewSources.svelte'

class BlockChecklistsState {
  /**
   * Per-block checklist content, keyed by the list a block shows: a
   * checklist block's own list (FR-CHECK-054), or the list a view names.
   */
  blockChecklists = $state<Record<string, BlockChecklistState>>({})
}

export const blockChecklistsState = new BlockChecklistsState()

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

// A list the `/checklist` command named before the server has it: the block
// is placed at once, and reads and writes of its list wait for the list.
const pendingChecklistLists = new Map<DocumentId, Promise<boolean>>()

/** Hold reads and writes of `id` until `created` says whether it exists. */
export function notePendingChecklistList(
  id: DocumentId,
  created: Promise<boolean>,
): void {
  const settled = created.catch(() => false)
  pendingChecklistLists.set(id, settled)
  void settled.then(() => {
    if (pendingChecklistLists.get(id) === settled) {
      pendingChecklistLists.delete(id)
    }
  })
}

/** Whether a list can be read and written: false while it failed to be made. */
export async function checklistListReady(id: DocumentId): Promise<boolean> {
  return (await pendingChecklistLists.get(id)) ?? true
}

interface BlockChecklistState {
  sourceId: DocumentId
  section: string
  sectionId: string
  annotations: ReferenceAnnotation[]
  items: ChecklistItemState[]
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
    if (!canReadReference(id, sourceId)) {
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
  const pending = pendingChecklistLists.get(sourceId)
  if (pending) {
    // The list is still being made: listen once it exists, if the block is
    // still shown.
    void pending.then((created) => {
      if (created && key in blockChecklistsState.blockChecklists) {
        connectBlockChecklistSource(key, sourceId, section)
      }
    })
    return
  }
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
    if (!(await checklistListReady(sourceId))) return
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
 * object on one of the page's canvases, keyed by its document id (DR-0056).
 */
function sectionChecklistSource(sectionId: string) {
  return blockChecklistSource(
    pageSectionsState.pageAndCanvasSections.find(
      (entry) => entry.id === sectionId,
    ),
  )
}

export function blockChecklistItems(sectionId: string): ChecklistItemState[] {
  const source = sectionChecklistSource(sectionId)
  if (!source) return checklistItemsState.checklistItems
  return blockChecklist(source.sourceId, source.section)?.items ?? []
}

export function blockChecklistForSection(
  sectionId: string,
): BlockChecklistState | null {
  const source = sectionChecklistSource(sectionId)
  return source ? blockChecklist(source.sourceId, source.section) : null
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
  if (entryIds.length === 0) {
    await loadBlockChecklist(sectionId, state.sourceId, state.section)
    return
  }
  const { values, redacted, unanswered } = blockChecklistMaps(key)
  await Promise.all(
    entryIds.map(async (id) => {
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
  const key = blockChecklistKey(state.sourceId, state.section)
  const { values } = blockChecklistMaps(key)
  const current = values.get(entryId) ?? {}
  const properties =
    current.properties && typeof current.properties === 'object'
      ? (current.properties as Record<string, unknown>)
      : {}
  values.set(
    entryId,
    isProperty
      ? { ...current, properties: { ...properties, [path]: value } }
      : { ...current, [path]: value },
  )
  refreshBlockChecklistItems(key)
}

export function checklistListFor(sectionId?: string): ReferenceAnnotation[] {
  const block = sectionId ? blockChecklistForSection(sectionId) : null
  if (block) return block.annotations
  if (linkedChecklistState.checklistSourceId)
    return linkedChecklistState.linkedChecklistAnnotations
  return checklistItemsState.checklistRefs.map((entry) => entry.annotation)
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
  if (linkedChecklistState.checklistSourceId) {
    await updateLinkedChecklistArray(normalized)
    return true
  }
  applySectionValues([['checklist', normalized]])
  return true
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
  const key = blockChecklistKey(state.sourceId, state.section)
  try {
    if (!(await checklistListReady(state.sourceId))) {
      noticesState.editorError = 'This checklist could not be created'
      return null
    }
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

/** Open a block's replica once its list exists, if the block is still shown. */
async function openBlockChecklistReplica(
  key: string,
  sourceId: DocumentId,
): Promise<void> {
  if (blockChecklistReplicas.has(key)) return
  if (!(await checklistListReady(sourceId))) return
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
  // DR-0056: the checklists and views on the page's canvases are read and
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
      void openBlockChecklistReplica(key, source.sourceId)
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
