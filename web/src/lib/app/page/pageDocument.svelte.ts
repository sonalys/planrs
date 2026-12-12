import { tick, untrack } from 'svelte'
import type { Awareness } from 'y-protocols/awareness'
import * as Y from 'yjs'
import { reportLocalChanges } from '@/lib/api/automationReports'
import { cacheJson, forgetSyncedDocument } from '@/lib/api/offline'
import { declareFromRow, loadedCopy } from '@/lib/api/pageDeclaration'
import {
  addsNothing,
  type DocumentEventMessage,
  DocumentSocket,
  type SocketStatus,
} from '@/lib/api/socket'
import {
  errorText,
  parseSnapshot,
  readsPropertiesById,
  takeAutomationTracesChanged,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import type {
  AwarenessBlockSelection,
  AwarenessCanvasSelection,
  AwarenessCanvasView,
  AwarenessFlowPointer,
  AwarenessFlowSelection,
  AwarenessFlowView,
  AwarenessPointer,
  AwarenessPresence,
} from '@/lib/collab/awareness'
import { REMOTE_ORIGIN } from '@/lib/collab/pageBlocks'
import { BLOCK_CARET_SELECTOR } from '@/lib/editor/blockCaret'
import type { DocumentId } from '@/lib/models/ids'
import type { Snapshot } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { announceAutomationRuns } from '@/lib/app/automations/automationRuns'
import {
  accessState,
  cachedWriteAccess,
  canReadReference,
  canWriteReference,
  requireLocalWrite,
} from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { connectionState } from '@/lib/app/core/connection.svelte'
import {
  applySubscriptionActivity,
  documentsState,
  documentSummary,
  loadPageActivity,
  schedulePageMetaRefresh,
  touchSelectedDocument,
} from '@/lib/app/core/documents.svelte'
import {
  clearNotices,
  noticesState,
  showNotice,
} from '@/lib/app/core/notices.svelte'
import {
  offlinePolicyFor,
  recordOfflineAccess,
} from '@/lib/app/core/offline.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { arrangeState } from './arrange.svelte'
import { checklistEntriesState } from './checklistEntries.svelte'
import { endChecklistDrag } from './checklistReorder.svelte'
import { clearPageHistory } from './pageHistory'
import {
  applyRemoteAwarenessUpdate,
  cancelMentionReconcile,
  createCollaboration,
  destroyCollaboration,
  discardCollabUpdates,
  flushMentionReconcile,
  flushSocketCollabUpdates,
  republishCollaborationAwareness,
  scheduleMentionReconcile,
  sendLocalAwareness,
} from './pageCollaboration.svelte'
import {
  flushQueuedProperties,
  pagePropertiesState,
} from './pageProperties.svelte'
import { pageSectionsState, sectionSaveTimers } from './pageSections.svelte'
import { pageTitleState } from './pageTitle.svelte'
import {
  referencesState,
  stopReferenceResolvers,
  stopReferenceValueSubscriptions,
  syncReferences,
} from './references.svelte'
import { stopTableSubscriptions } from './tableData.svelte'
import { closeViewSourceEditor } from './viewSource.svelte'

export {
  collaborationFor,
  destroyCollaboration,
  displayUsername,
  flushCollabUpdates,
  flushMentionReconcile,
  MENTION_RECONCILE_DELAY,
  refreshCollaborationIdentity,
  reportCanvasPointer,
  reportCanvasSelection,
  reportCanvasView,
} from './pageCollaboration.svelte'

class PageDocumentState {
  collabDoc = $state.raw<Y.Doc | null>(null)
  collabAwareness = $state.raw<Awareness | null>(null)
  awarenessUsers = $state<AwarenessPresence[]>([])
  focusedSections = $state.raw<Record<string, AwarenessPresence[]>>({})
  remoteCellFocus = $state.raw<Record<string, AwarenessPresence[]>>({})
  remotePointers = $state.raw<Record<string, AwarenessPointer[]>>({})
  /** FR-CANVAS-063: what other people have selected in each canvas. */
  remoteCanvasSelections = $state.raw<
    Record<string, AwarenessCanvasSelection[]>
  >({})
  /** FR-CANVAS-064: where other people are looking in each canvas. */
  remoteCanvasViews = $state.raw<Record<string, AwarenessCanvasView[]>>({})
  /** FR-AUTO-235: pointers of other people inside each automation flow canvas. */
  remoteFlowPointers = $state.raw<Record<string, AwarenessFlowPointer[]>>({})
  /** FR-AUTO-235: node selections of other people inside each automation flow canvas. */
  remoteFlowSelections = $state.raw<Record<string, AwarenessFlowSelection[]>>(
    {},
  )
  /** FR-AUTO-235: viewports of other people inside each automation flow canvas. */
  remoteFlowViews = $state.raw<Record<string, AwarenessFlowView[]>>({})
  remoteSelections = $state.raw<Record<string, AwarenessBlockSelection[]>>({})
  crdt: WasmCrdtDocument | null = null
  socket: DocumentSocket | null = null
  /**
   * DR-0068 (l): whether the open document reads its properties by id (a
   * page declared from its row, with no `source`), as of the last snapshot.
   */
  readsById = $state(false)
  initialLoaded = $state(false)
  snapshot = $state<Snapshot>({
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  })
  newPropertyName = $state('')
  /**
   * DR-0096 (`NFR-AUTO-004`): reactive counter bumped whenever
   * `map:automation-traces` changes (locally or via remote sync), so trace UI
   * and error badges update without forcing a full `snapshot` rebuild.
   */
  tracesVersion = $state(0)
}

export const pageDocumentState = new PageDocumentState()

let connectToken = 0

export function isCurrentConnectToken(token: number): boolean {
  return token === connectToken
}

// The connection whose document is installed in `crdt`, and the updates
// that arrived for the current connection before that happened.
let loadedToken = -1

let earlyUpdates: Array<{ token: number; update: Uint8Array }> = []

// A rollback's state that arrived while the page was still being installed.
let pendingReset: { token: number; state: Uint8Array } | null = null

/**
 * FR-SYNC-037: the device rolled the open page back to the server's state
 * plus its remaining edits. Both replicas are rebuilt from that state, and
 * the editor is bound to the new one; merging could not take the discarded
 * edits out. Edits the editor has not handed over yet were made after the
 * refused one, so they go with it.
 */
function resetPage(
  state: Uint8Array,
  token: number,
  pageSocket: DocumentSocket,
): void {
  if (token !== connectToken) return
  discardCollabUpdates()
  // The edits a waiting reconcile was for went with the refused one.
  cancelMentionReconcile()
  // Typing kept as drafts or waiting to be saved came after the refused
  // edit too; saving it on blur would write discarded text back.
  if (pageTitleState.titleSaveTimer) {
    clearTimeout(pageTitleState.titleSaveTimer)
    pageTitleState.titleSaveTimer = null
  }
  pageTitleState.titleEditing = false
  for (const timer of sectionSaveTimers.values()) clearTimeout(timer)
  sectionSaveTimers.clear()
  pageSectionsState.sectionDrafts.value = {}
  pageSectionsState.headingDrafts.value = {}
  const focus = focusedBlock()
  try {
    // The old copy is freed by the bindings once nothing holds it.
    // Declared from its row as the copy it replaces was (DR-0068 6a-3c).
    const nextDocument = loadedCopy(state, routingState.selectedId ?? '')
    nextDocument.setActorId?.(
      authState.session?.user_id ?? authState.currentUserSummary?.id ?? null,
    )
    pageDocumentState.crdt = nextDocument
    // Editors bound to the old Y.Doc remount on the new one (keyed on it).
    createCollaboration(state, token, pageSocket)
    refreshSnapshot()
    takeAutomationTracesChanged(nextDocument)
    pageDocumentState.tracesVersion += 1
  } catch (error) {
    noticesState.editorError = errorText(error)
  }
  // The title now shows the server's; a title still focused keeps being
  // edited from there instead of being overwritten by the next snapshot.
  pageTitleState.titleEditing =
    typeof document !== 'undefined' &&
    document.activeElement?.closest('.page-title-input') != null
  if (focus) void restoreFocusedBlock(focus, token)
}

/**
 * The block that held the caret, by the attributes its rows and blocks
 * carry, so a remount can return focus there instead of to the body. Found
 * from the selection, not the focused element: in the page's one flow
 * editor the focused element is the editor itself, not the block.
 */
function focusedBlock(): string | null {
  if (typeof document === 'undefined') return null
  const active = document.activeElement
  if (!(active instanceof HTMLElement) || active === document.body) return null
  const anchor = window.getSelection()?.anchorNode ?? null
  const from =
    anchor instanceof Element
      ? anchor
      : anchor?.parentElement && active.contains(anchor.parentElement)
        ? anchor.parentElement
        : active
  const selector = (
    element: Element | null,
    attribute: string,
  ): string | null => {
    const value = element?.getAttribute(attribute)
    return value ? `[${attribute}="${CSS.escape(value)}"]` : null
  }
  return (
    selector(from.closest('[data-checklist-key]'), 'data-checklist-key') ??
    selector(from.closest('[data-page-section]'), 'data-page-section') ??
    selector(from.closest('[data-focus-key]'), 'data-focus-key') ??
    (active.closest('[data-page-root]') ? '[data-page-root]' : null)
  )
}

/**
 * Put the caret back at the end of that block once its editor is there.
 * Stops as soon as the member clicks or types: focus is theirs then.
 */
async function restoreFocusedBlock(
  selector: string,
  token: number,
): Promise<void> {
  let interrupted = false
  const interrupt = () => {
    interrupted = true
  }
  document.addEventListener('pointerdown', interrupt, {
    capture: true,
    once: true,
  })
  document.addEventListener('keydown', interrupt, { capture: true, once: true })
  try {
    await tick()
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (interrupted || token !== connectToken) return
      // The member moved on meanwhile: leave focus where they put it.
      const active = document.activeElement
      if (active && active !== document.body) return
      const block = document.querySelector<HTMLElement>(selector)
      const editable = block?.isContentEditable
        ? block.closest<HTMLElement>('[contenteditable="true"]')
        : // The carets beside a block are editable only to show the caret
          // (FR-SECTION-097); the block's own text is what gets focus back.
          block?.querySelector<HTMLElement>(
            `[contenteditable="true"]:not(${BLOCK_CARET_SELECTOR})`,
          )
      if (block && editable) {
        editable.focus({ preventScroll: true })
        // Inside the block, not at the end of the whole editor.
        const range = document.createRange()
        range.selectNodeContents(editable.contains(block) ? block : editable)
        range.collapse(false)
        const selection = window.getSelection()
        selection?.removeAllRanges()
        selection?.addRange(range)
        return
      }
      await new Promise((resolve) => requestAnimationFrame(resolve))
    }
  } finally {
    document.removeEventListener('pointerdown', interrupt, { capture: true })
    document.removeEventListener('keydown', interrupt, { capture: true })
  }
}

function makeHandlers(token: number) {
  return {
    canWrite: () => token === connectToken && accessState.pageCanWrite,
    onStatus(status: SocketStatus, detail?: string) {
      if (token !== connectToken) return
      const wasOffline =
        connectionState.connectionStatus === 'offline' ||
        connectionState.connectionStatus === 'closed' ||
        connectionState.connectionStatus === 'error'
      connectionState.connectionStatus = status
      connectionState.connectionDetail = detail ?? ''
      if (status === 'open') {
        connectionState.networkOnline = true
        void flushQueuedProperties()
        if (wasOffline) schedulePageMetaRefresh()
      }
    },
    onUpdate(update: Uint8Array, event: DocumentEventMessage | null) {
      if (token !== connectToken) return
      // FR-COLLAB-015: an update can land between the first state and the
      // moment this page's document is installed. Hold it; dropping it loses
      // content the server will not send again.
      if (loadedToken !== token || !pageDocumentState.crdt) {
        earlyUpdates.push({ token, update })
        return
      }
      try {
        if (pageDocumentState.collabDoc)
          Y.applyUpdate(pageDocumentState.collabDoc, update, REMOTE_ORIGIN)
        // The server stored this update: merge it without the copy of the
        // whole document a checked apply keeps, and read the snapshot again
        // only when something outside rich text changed.
        const structural = pageDocumentState.crdt.mergeTrustedUpdate(update)
        const tracesChanged = takeAutomationTracesChanged(
          pageDocumentState.crdt,
        )
        if (event) {
          if (event.resync) {
            schedulePageMetaRefresh()
          } else {
            applySubscriptionActivity(event)
          }
        } else {
          schedulePageMetaRefresh()
        }
        if (tracesChanged) pageDocumentState.tracesVersion += 1
        if (structural || event?.resync) scheduleSnapshotRefresh()
        touchSelectedDocument()
        if (event?.resync) showNotice('Full state resynced.')
      } catch (error) {
        noticesState.editorError = errorText(error)
      }
    },
    onReset(state: Uint8Array) {
      if (token !== connectToken) return
      const pageSocket = pageDocumentState.socket
      if (loadedToken !== token || !pageDocumentState.crdt || !pageSocket) {
        // Still opening: the state replaces whatever is being installed.
        earlyUpdates = earlyUpdates.filter((early) => early.token !== token)
        pendingReset = { token, state }
        return
      }
      resetPage(state, token, pageSocket)
    },
    onSubscribed() {
      republishCollaborationAwareness(token)
    },
    onAwareness(update: Uint8Array) {
      applyRemoteAwarenessUpdate(token, update)
    },
    onAwarenessRequest() {
      sendLocalAwareness(token)
    },
    onError(message: string) {
      if (token !== connectToken) return
      noticesState.editorError = message
    },
  }
}

export async function connectDocument(id: DocumentId): Promise<void> {
  // FR-COLLAB-032: the page being left registers whom it mentions first.
  flushMentionReconcile()
  destroyCollaboration()
  const previousId = routingState.selectedId
  const token = ++connectToken
  if (documentsState.pageMetaRefreshTimer) {
    clearTimeout(documentsState.pageMetaRefreshTimer)
    documentsState.pageMetaRefreshTimer = null
  }
  if (pageTitleState.titleSaveTimer) {
    clearTimeout(pageTitleState.titleSaveTimer)
    pageTitleState.titleSaveTimer = null
  }
  for (const timer of sectionSaveTimers.values()) clearTimeout(timer)
  sectionSaveTimers.clear()
  pageSectionsState.sectionDrafts.value = {}
  pageSectionsState.headingDrafts.value = {}
  pagePropertiesState.propertyDrafts.value = {}
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
  pagePropertiesState.propertyRenamePending = null
  pageDocumentState.newPropertyName = ''
  pagePropertiesState.newPropertyValue = ''
  pagePropertiesState.newPropertyType = 'string'
  checklistEntriesState.checklistDraft = null
  stopReferenceValueSubscriptions()
  referencesState.richTextReferences = {}
  stopReferenceResolvers(true)
  pageDocumentState.socket?.close()
  pageDocumentState.socket = null
  if (
    previousId &&
    previousId !== id &&
    offlinePolicyFor(previousId) === 'excluded'
  ) {
    void forgetSyncedDocument(previousId)
  }
  pageDocumentState.crdt = null
  pageDocumentState.initialLoaded = false
  pageDocumentState.tracesVersion += 1
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  }
  // FR-NOTICE-012: notices about the previous page go with it.
  clearNotices()
  pageTitleState.titleDraft.value = ''
  pageTitleState.titleEditing = false
  if (routingState.selectedId !== id) {
    clearPageHistory()
    routingState.focusedSectionKey = null
    arrangeState.pageReorderMode = false
    arrangeState.arrangeActiveSection = null
    endChecklistDrag()
  }
  routingState.selectedId = id
  connectionState.connectionStatus = 'connecting'
  connectionState.connectionDetail = ''
  documentsState.pageActivity = null
  accessState.pageSchemaBlocked = false
  accessState.pageCanWrite = cachedWriteAccess(id)
  void loadPageActivity(id)

  const handlers = makeHandlers(token)
  earlyUpdates = []
  const nextSocket = new DocumentSocket(id, { kind: 'document' }, handlers)
  pageDocumentState.socket = nextSocket
  nextSocket.connect()

  try {
    const loaded = await nextSocket.waitForInitial(30_000)
    if (token !== connectToken) return
    // FR-SYNC-037: a rollback that arrived while the page was opening
    // replaces the first state. Install from it, then apply what came after
    // it (`onReset` dropped the updates that came before).
    const reset = pendingReset?.token === token ? pendingReset : null
    pendingReset = null
    const initial = reset ? reset.state : loaded
    // DR-0068 6a-3c: a page is declared from its row, as the server's
    // copy is, so its properties are read and written by id.
    const nextDocument = loadedCopy(initial, id)
    // Reads/writes are decided by the same WASM model online and offline.
    // The server still enforces every subscription and update.
    const summary = documentSummary(id)
    const deletedAt =
      summary?.deleted_at ?? documentsState.documentDeletedAt[id] ?? null
    if (summary) {
      documentsState.documentDeletedAt = {
        ...documentsState.documentDeletedAt,
        [id]: summary.deleted_at,
      }
    }
    const readAccess = canReadReference(id)
    const writeAccess = !deletedAt && canWriteReference(id)
    accessState.pageAccessCache = {
      ...accessState.pageAccessCache,
      [id]: { read: readAccess, write: writeAccess },
    }
    cacheJson('pageAccess', accessState.pageAccessCache)
    if (token !== connectToken) return
    nextDocument.setActorId?.(
      authState.session?.user_id ?? authState.currentUserSummary?.id ?? null,
    )
    pageDocumentState.crdt = nextDocument
    accessState.pageCanWrite = writeAccess && !accessState.pageSchemaBlocked
    createCollaboration(initial, token, nextSocket)
    pageDocumentState.initialLoaded = true
    loadedToken = token
    for (const early of earlyUpdates.splice(0)) {
      if (early.token === token) handlers.onUpdate(early.update, null)
    }
    refreshSnapshot()
    takeAutomationTracesChanged(nextDocument)
    pageDocumentState.tracesVersion += 1
    recordOfflineAccess(id)
  } catch (error) {
    if (token !== connectToken) return
    noticesState.editorError = errorText(error)
  }
}

let snapshotRefreshFrame: number | null = null

function scheduleSnapshotRefresh(): void {
  if (snapshotRefreshFrame !== null) return
  snapshotRefreshFrame = requestAnimationFrame(() => {
    snapshotRefreshFrame = null
    refreshSnapshot()
  })
}

/**
 * DR-0068 6a-3c: the open page declared from its row once the tab knows
 * it. A page opened from this device's cache before its row arrived reads
 * and writes its properties by name, which the server would never read;
 * once the row says it is a page, the open copy is declared, so the next
 * edit writes by id, and the page is shown again as declared.
 */
function declareOpenPageFromRow(): void {
  const id = routingState.selectedId
  const crdt = pageDocumentState.crdt
  if (!id || !crdt) return
  if (declareFromRow(crdt, id)) refreshSnapshot()
}

/**
 * DR-0068 6a-3c: watch the open page's row, as it arrives, and each copy
 * installed for it, declaring the open copy once the row says it is a page.
 * Registered as a named effect in `App.svelte` (DR-0028).
 */
export function watchOpenPageRow(): void {
  const id = routingState.selectedId
  void (id ? documentSummary(id)?.properties.content_type : undefined)
  void pageDocumentState.initialLoaded
  untrack(declareOpenPageFromRow)
}

export function refreshSnapshot(): void {
  if (snapshotRefreshFrame !== null) {
    cancelAnimationFrame(snapshotRefreshFrame)
    snapshotRefreshFrame = null
  }
  if (!pageDocumentState.crdt) {
    pageDocumentState.readsById = false
    pageDocumentState.snapshot = {
      shape: null,
      sections: {},
      properties: {},
      blocks: null,
    }
    return
  }
  try {
    pageDocumentState.snapshot = parseSnapshot(pageDocumentState.crdt)
    pageDocumentState.readsById = readsPropertiesById(pageDocumentState.crdt)
  } catch (error) {
    noticesState.editorError = errorText(error)
    return
  }
  pageDocumentState.initialLoaded = true

  const storedProperties =
    pageDocumentState.snapshot.properties &&
    typeof pageDocumentState.snapshot.properties === 'object' &&
    !Array.isArray(pageDocumentState.snapshot.properties)
      ? (pageDocumentState.snapshot.properties as Record<string, unknown>)
      : {}
  const nextTitle =
    typeof storedProperties.title === 'string'
      ? storedProperties.title
      : typeof documentsState.selectedDocument?.properties.title === 'string'
        ? documentsState.selectedDocument.properties.title
        : ''
  if (!pageTitleState.titleEditing) pageTitleState.titleDraft.value = nextTitle

  if (routingState.selectedId) {
    const sidebarTitle = nextTitle.trim() || 'Untitled'
    if (documentsState.pageTitles[routingState.selectedId] !== sidebarTitle) {
      documentsState.pageTitles = {
        ...documentsState.pageTitles,
        [routingState.selectedId]: sidebarTitle,
      }
    }
  }

  if (!pageDocumentState.snapshot.shape) return
  syncReferences()
}

export function applySectionValues(entries: Array<[string, unknown]>): void {
  if (!pageDocumentState.crdt) return
  if (!requireLocalWrite()) return
  if (!pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return
  }
  noticesState.editorError = ''
  try {
    let changed = false
    for (const [section, value] of entries) {
      if (sameValue(pageDocumentState.snapshot.sections[section], value))
        continue
      const update = pageDocumentState.crdt.setSection(
        section,
        JSON.stringify(value),
      )
      if (update.length > 0) {
        sendPageUpdate(update)
        changed = true
      }
    }
    if (changed) {
      refreshSnapshot()
      touchSelectedDocument()
    }
  } catch (error) {
    noticesState.editorError = errorText(error)
  }
}

/**
 * What a write of the open page's blocks did: whether an update of the page
 * went out, and why a change was not made, if one was not: the core refused
 * it, or the page cannot be written here. A write that changed nothing
 * (`sent` false, `refused` null) is neither a failure nor a step of the
 * page's history.
 */
export interface PageBlocksWrite {
  sent: boolean
  refused: unknown
}

/** Why a write of the open page's blocks was not tried (already shown). */
const PAGE_NOT_WRITABLE = new Error('The page cannot be written here')

/**
 * DR-0060: change the open page's blocks through the core. `write` makes its
 * changes to the page's WASM copy and hands each update to `made`; they go
 * out as one update of the page, and the page shows them at once. What the
 * copy took before a change the core refused goes out too, so the copy and
 * the page never differ, and the refusal is shown. Nothing is sent when the
 * page cannot be written here (read-only, not connected: refused, and said
 * so) or nothing changed.
 */
export function writePageBlocksOutcome(
  write: (
    document: WasmCrdtDocument,
    made: (update: Uint8Array) => void,
  ) => void,
): PageBlocksWrite {
  const document = pageDocumentState.crdt
  if (!document) return { sent: false, refused: PAGE_NOT_WRITABLE }
  if (!requireLocalWrite()) return { sent: false, refused: PAGE_NOT_WRITABLE }
  if (!pageDocumentState.socket) {
    noticesState.editorError = 'Connect to a page before editing'
    return { sent: false, refused: PAGE_NOT_WRITABLE }
  }
  const updates: Uint8Array[] = []
  let refused: unknown = null
  try {
    write(document, (update) => {
      // A write that changed nothing gives an update holding nothing.
      if (!addsNothing(update)) updates.push(update)
    })
  } catch (error) {
    refused = error
  }
  if (updates.length > 0) {
    // FR-COLLAB-090: keep `map:commenters` aligned atomically with block
    // mutations (adding/deleting comments, removing a comments section, or
    // undo/redo) so profiles reflect the change immediately without waiting
    // for the debounce timer. Catch errors so already-recorded `updates`
    // still flush via `sendPageUpdate` and `refreshSnapshot`.
    if (typeof document.reconcileCommenters === 'function') {
      try {
        const reconciledCommenters = document.reconcileCommenters()
        if (!addsNothing(reconciledCommenters)) {
          updates.push(reconciledCommenters)
        }
      } catch (error) {
        refused ??= error
      }
    }
    sendPageUpdate(
      updates.length === 1
        ? (updates[0] as Uint8Array)
        : Y.mergeUpdates(updates),
    )
    refreshSnapshot()
    touchSelectedDocument()
  }
  if (refused !== null) noticesState.editorError = errorText(refused)
  return { sent: updates.length > 0, refused }
}

/**
 * `writePageBlocksOutcome`, as whether an update of the page went out: true
 * for a change the page took, in part too (the refusal of the rest is
 * shown), so its caller records the step an undo takes back; false when
 * nothing changed or nothing could be written.
 */
export function writePageBlocks(
  write: (
    document: WasmCrdtDocument,
    made: (update: Uint8Array) => void,
  ) => void,
): boolean {
  return writePageBlocksOutcome(write).sent
}

/**
 * Send an update the WASM replica of the open page made, and give it to the
 * replica the editor is bound to as well, so the two never differ (DR-0026).
 */
export function sendPageUpdate(update: Uint8Array): void {
  if (update.length === 0) return
  const socket = pageDocumentState.socket
  // FR-SYNC-043: typing still batched was made first, and this update may
  // build on it: it is stored, and sent, first.
  if (socket) flushSocketCollabUpdates(socket)
  socket?.sendUpdate(update)
  if (pageDocumentState.collabDoc)
    Y.applyUpdate(pageDocumentState.collabDoc, update, REMOTE_ORIGIN)
  // FR-COLLAB-032: a property or a block may name a member.
  if (!addsNothing(update)) scheduleMentionReconcile(connectToken)
  reportPageAutomations()
}

/**
 * Sends a trace-only CRDT update produced by `recordAutomationTrace` on the
 * open page (`DR-0096`, `NFR-AUTO-004`): forwards the update to the socket and
 * Yjs editor doc and bumps `tracesVersion` without scheduling mention
 * reconciliation, rebuilding `snapshot`, or draining unrelated automation runs.
 */
export function sendPageTraceUpdate(update: Uint8Array): void {
  if (update.length === 0) return
  const socket = pageDocumentState.socket
  if (socket) flushSocketCollabUpdates(socket)
  socket?.sendUpdate(update)
  if (pageDocumentState.collabDoc)
    Y.applyUpdate(pageDocumentState.collabDoc, update, REMOTE_ORIGIN)
  if (pageDocumentState.crdt) takeAutomationTracesChanged(pageDocumentState.crdt)
  pageDocumentState.tracesVersion += 1
}

/**
 * FR-AUTO-015: says what the automations a change of the page ran did (the
 * update carries what they wrote); FR-AUTO-044, FR-AUTO-087: hands on what
 * the change did, for the automations the device runs beside it.
 */
export function reportPageAutomations(): void {
  const crdt = pageDocumentState.crdt
  if (crdt && takeAutomationTracesChanged(crdt)) {
    pageDocumentState.tracesVersion += 1
  }
  announceAutomationRuns(crdt?.takeAutomationRuns())
  const pageId = routingState.selectedId
  const changes = crdt?.takeLocalChanges()
  if (pageId && changes) reportLocalChanges(pageId, changes)
}

export function closeSelectedPage(): void {
  flushMentionReconcile()
  destroyCollaboration()
  const closedId = routingState.selectedId
  pageDocumentState.socket?.close()
  pageDocumentState.socket = null
  connectToken += 1
  if (closedId && offlinePolicyFor(closedId) === 'excluded') {
    void forgetSyncedDocument(closedId)
  }
  clearPageHistory()
  routingState.selectedId = null
  routingState.focusedSectionKey = null
  arrangeState.pageReorderMode = false
  arrangeState.arrangeActiveSection = null
  endChecklistDrag()
  pageDocumentState.crdt = null
  pageDocumentState.initialLoaded = false
  pageDocumentState.tracesVersion += 1
  documentsState.pageActivity = null
  accessState.pageSchemaBlocked = false
  accessState.pageCanWrite = true
  pageDocumentState.snapshot = {
    shape: null,
    sections: {},
    properties: {},
    blocks: null,
  }
  pageTitleState.titleDraft.value = ''
  pageSectionsState.sectionDrafts.value = {}
  pageSectionsState.headingDrafts.value = {}
  pagePropertiesState.propertyDrafts.value = {}
  if (pagePropertiesState.propertyBlurTimer) {
    clearTimeout(pagePropertiesState.propertyBlurTimer)
    pagePropertiesState.propertyBlurTimer = null
  }
  pagePropertiesState.editingProperty = null
  pagePropertiesState.propertyNameDraft = ''
  pagePropertiesState.propertyRenamePending = null
  pageDocumentState.newPropertyName = ''
  pagePropertiesState.newPropertyValue = ''
  pagePropertiesState.newPropertyType = 'string'
  checklistEntriesState.checklistDraft = null
  stopReferenceValueSubscriptions()
  stopReferenceResolvers(true)
  stopTableSubscriptions()
  closeViewSourceEditor(false)
}
