import { untrack } from 'svelte'
import { readPageState, withDocumentSocket } from '@/lib/api/documentSockets'
import { DocumentSocket } from '@/lib/api/socket'
import { errorText, parseSnapshot, WasmCrdtDocument } from '@/lib/api/wasm'
import {
  checklistEntryMapping,
  type ChecklistItemState,
} from '@/lib/models/checklist'
import { normalizeChecklistIndents } from '@/lib/models/checklistIndent'
import { checklistViewItems } from '@/lib/models/checklistView'
import type { DocumentId } from '@/lib/models/ids'
import {
  isReferenceAnnotation,
  type PageSectionEntry,
  type ReferenceAnnotation,
} from '@/lib/models/types'
import { canReadReference } from './access.svelte'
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
 * DR-0034: the list a block shows. A checklist block names its own list in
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
  return { values, redacted }
}

/** Recompute a view's rows from the item values already received. */
function refreshBlockChecklistItems(key: string): void {
  const state = blockChecklistsState.blockChecklists[key]
  if (!state) return
  const { values, redacted } = blockChecklistMaps(key)
  const items = checklistViewItems(
    state.sectionId,
    state.annotations,
    values,
    redacted,
    pagePropertiesState.propertyDocumentOptions,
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
  const { values, redacted } = blockChecklistMaps(key)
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
          refreshBlockChecklistItems(key)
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
  const { values, redacted } = blockChecklistMaps(key)
  await Promise.all(
    annotations.map(async (annotation) => {
      if (values.has(annotation.$ref) || redacted.has(annotation.$ref)) {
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
      } catch {
        redacted.add(annotation.$ref)
        values.set(annotation.$ref, {})
      }
    }),
  )
}

function stopBlockChecklist(key: string): void {
  blockChecklistSourceSockets.get(key)?.close()
  blockChecklistSourceSockets.delete(key)
  const sockets = blockChecklistItemSockets.get(key)
  if (sockets) {
    for (const socket of sockets.values()) socket.close()
    blockChecklistItemSockets.delete(key)
  }
  blockChecklistItemValues.delete(key)
  blockChecklistItemRedacted.delete(key)
  if (key in blockChecklistsState.blockChecklists) {
    const next = { ...blockChecklistsState.blockChecklists }
    delete next[key]
    blockChecklistsState.blockChecklists = next
  }
}

function stopAllBlockChecklists(): void {
  for (const key of new Set([
    ...blockChecklistSourceSockets.keys(),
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
  const { values, redacted } = blockChecklistMaps(key)
  return checklistViewItems(
    sectionId,
    annotations,
    values,
    redacted,
    pagePropertiesState.propertyDocumentOptions,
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

function sectionChecklistSource(sectionId: string) {
  return blockChecklistSource(
    pageSectionsState.pageSections.find((entry) => entry.id === sectionId),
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

export async function refreshBlockChecklist(sectionId: string): Promise<void> {
  const state = blockChecklistForSection(sectionId)
  if (!state) return
  const key = blockChecklistKey(state.sourceId, state.section)
  blockChecklistItemValues.delete(key)
  blockChecklistItemRedacted.delete(key)
  // Keep the rendered entries while the reload runs. Dropping them unmounts
  // every label editor and the entry being typed, and takes focus with them.
  await loadBlockChecklist(sectionId, state.sourceId, state.section)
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
): Promise<boolean> {
  // Every write to a checklist array goes through here or through the
  // paste/draft paths, so normalize once to keep removed parents from
  // leaving orphaned indents.
  const normalized = normalizeChecklistIndents(next)
  if (sectionId && blockChecklistForSection(sectionId)) {
    return updateBlockChecklistArray(sectionId, () => normalized)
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
  const state = blockChecklistForSection(sectionId)
  if (!state) return false
  const next = change(state.annotations)
  try {
    if (!(await checklistListReady(state.sourceId))) {
      noticesState.editorError = 'This checklist could not be created'
      return false
    }
    await withDocumentSocket(
      state.sourceId,
      (document, socket) => {
        const update = document.setSection(state.section, JSON.stringify(next))
        if (update.length > 0) socket.sendUpdate(update)
      },
      state.section,
    )
    applyBlockChecklistAnnotations(
      blockChecklistKey(state.sourceId, state.section),
      state.sourceId,
      next,
    )
    return true
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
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

export function syncBlockChecklists() {
  const page = routingState.selectedId
  if (!page) return
  const wanted = new Set<string>()
  for (const section of pageSectionsState.pageSections) {
    const source = blockChecklistSource(section)
    if (!source) continue
    const key = blockChecklistKey(source.sourceId, source.section)
    wanted.add(key)
    const state = blockChecklistsState.blockChecklists[key]
    if (state) {
      connectBlockChecklistSource(key, state.sourceId, state.section)
      syncBlockChecklistItemSockets(key, state.sourceId, state.annotations)
      continue
    }
    void loadBlockChecklist(section.id, source.sourceId, source.section)
  }
  const stale = Object.keys(blockChecklistsState.blockChecklists).filter(
    (key) => !wanted.has(key),
  )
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
