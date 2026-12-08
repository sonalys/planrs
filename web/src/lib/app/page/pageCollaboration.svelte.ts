import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from 'y-protocols/awareness'
import * as Y from 'yjs'
import { addsNothing, type DocumentSocket } from '@/lib/api/socket'
import { errorText } from '@/lib/api/wasm'
import {
  type AwarenessUser,
  awarenessChangePlan,
  CANVAS_SELECTION_FIELD,
  CANVAS_VIEW_FIELD,
  CELL_FOCUS_FIELD,
  collectAwarenessPresence,
  MAX_CANVAS_SELECTION,
  POINTER_FIELD,
} from '@/lib/collab/awareness'
import {
  observeCanvasOverlays,
  readCanvasOverlays,
} from '@/lib/collab/canvasObjects'
import { caretPublishingAllowed } from '@/lib/collab/caretActivation'
import {
  PAGE_STRUCTURE_ORIGIN,
  pageBlockRoots,
  REMOTE_ORIGIN,
} from '@/lib/collab/pageBlocks'
import { UpdateBatcher } from '@/lib/collab/updateBatcher'
import { memberDisplayName } from '@/lib/models/workspace/users'
import {
  cellFocusKeyFromTarget,
  focusKeyFromTarget,
} from '@/lib/navigation/focusNavigation'
import { avatarColor } from '@/lib/utils/avatar'
import { sameValue } from '@/lib/utils/equality'
import { accessState } from '@/lib/app/core/access.svelte'
import { authState } from '@/lib/app/core/auth.svelte'
import { directoryUser } from '@/lib/app/core/documents.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import {
  isCurrentConnectToken,
  pageDocumentState,
  refreshSnapshot,
  reportPageAutomations,
  sendPageUpdate,
} from './pageDocument.svelte'
import {
  presenceState,
  refreshCollabSelection,
  resetFlowAwarenessTimers,
} from './presence'

let collabUser = $state<AwarenessUser | null>(null)

const collabUpdateBatchers = new Map<DocumentSocket, UpdateBatcher>()

let stopCanvasOverlays: (() => void) | null = null

/**
 * FR-COLLAB-032: how long after the last local change the open page's
 * register of the members it tags is brought in line with its mentions.
 * Typing is not scanned keystroke by keystroke; closing the page does it at
 * once.
 */
export const MENTION_RECONCILE_DELAY = 300

let mentionReconcile: {
  timer: ReturnType<typeof setTimeout>
  token: number
} | null = null

/** The reconcile is writing: its own update schedules no other. */
let reconcilingMentions = false

export function scheduleMentionReconcile(token: number): void {
  if (reconcilingMentions) return
  if (mentionReconcile) clearTimeout(mentionReconcile.timer)
  mentionReconcile = {
    token,
    timer: setTimeout(() => {
      mentionReconcile = null
      reconcilePageMentions(token)
    }, MENTION_RECONCILE_DELAY),
  }
}

/** Forget a reconcile still waiting: the edits it was for are gone. */
export function cancelMentionReconcile(): void {
  if (!mentionReconcile) return
  clearTimeout(mentionReconcile.timer)
  mentionReconcile = null
}

/** Run a reconcile still waiting now, while the page is still open. */
export function flushMentionReconcile(): void {
  const pending = mentionReconcile
  if (!pending) return
  cancelMentionReconcile()
  reconcilePageMentions(pending.token)
}

/**
 * FR-COLLAB-032: register the members the open page mentions and take out
 * the ones it no longer does, through the core, and send that like any
 * other write of the page; nothing is written when the register is in line.
 */
function reconcilePageMentions(token: number): void {
  if (!isCurrentConnectToken(token) || !accessState.pageCanWrite) return
  const crdt = pageDocumentState.crdt
  if (!crdt) return
  let update: Uint8Array
  try {
    update = crdt.reconcileMentions()
  } catch (error) {
    noticesState.editorError = errorText(error)
    return
  }
  if (addsNothing(update)) return
  reconcilingMentions = true
  try {
    sendPageUpdate(update)
  } finally {
    reconcilingMentions = false
  }
}

/**
 * What this client publishes as its awareness `user`: the member's id and
 * shown name (FR-PROFILE-060). Others find the picture in their member
 * directory (FR-PRESENCE-018).
 */
function collaborationIdentity(): AwarenessUser {
  const session = authState.session
  const id = session?.user_id ?? 'public'
  const name =
    (session ? memberDisplayName(session) : '') ||
    (authState.publicMode ? 'Guest' : '')
  return {
    ...(session?.user_id ? { id: session.user_id } : {}),
    name: name || `User ${id.slice(0, 6)}`,
    color: avatarColor(id),
  }
}

/** The signed-in member's shown name, or `Guest` for a public visitor. */
export function displayUsername(): string {
  return collaborationIdentity().name
}

function refreshAwarenessUsers(awareness: Awareness): void {
  const meta = awareness.meta
  const presence = collectAwarenessPresence(
    awareness.getStates(),
    awareness.clientID,
    (clientId) => meta.get(clientId)?.lastUpdated ?? 0,
    (id) => directoryUser(id)?.avatar_url,
  )
  // A pointer inside a canvas updates awareness many times a second; what
  // did not change keeps its identity, so nothing that reads it runs again.
  if (!sameValue(pageDocumentState.awarenessUsers, presence.users))
    pageDocumentState.awarenessUsers = presence.users
  if (!sameValue(pageDocumentState.focusedSections, presence.focused))
    pageDocumentState.focusedSections = presence.focused
  if (!sameValue(pageDocumentState.remoteCellFocus, presence.cells))
    pageDocumentState.remoteCellFocus = presence.cells
  if (!sameValue(pageDocumentState.remotePointers, presence.pointers))
    pageDocumentState.remotePointers = presence.pointers
  if (
    !sameValue(
      pageDocumentState.remoteCanvasSelections,
      presence.canvasSelections,
    )
  )
    pageDocumentState.remoteCanvasSelections = presence.canvasSelections
  if (!sameValue(pageDocumentState.remoteCanvasViews, presence.canvasViews))
    pageDocumentState.remoteCanvasViews = presence.canvasViews
  if (!sameValue(pageDocumentState.remoteFlowPointers, presence.flowPointers))
    pageDocumentState.remoteFlowPointers = presence.flowPointers
  if (
    !sameValue(pageDocumentState.remoteFlowSelections, presence.flowSelections)
  )
    pageDocumentState.remoteFlowSelections = presence.flowSelections
  if (!sameValue(pageDocumentState.remoteFlowViews, presence.flowViews))
    pageDocumentState.remoteFlowViews = presence.flowViews
  if (!sameValue(pageDocumentState.remoteSelections, presence.selections))
    pageDocumentState.remoteSelections = presence.selections
}

/**
 * FR-CANVAS-060: tell the others on the page where this client's pointer is
 * inside a canvas, in the canvas's coordinates; null when it has left.
 */
export function reportCanvasPointer(
  pointer: { block: string; x: number; y: number } | null,
): void {
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  if (pointer === null && !awareness.getLocalState()?.[POINTER_FIELD]) return
  awareness.setLocalStateField(POINTER_FIELD, pointer)
}

/**
 * FR-CANVAS-062: tell the others on the page which objects of a canvas this
 * client has selected. An empty list clears what that canvas published, and
 * never what another canvas of the page published since.
 */
export function reportCanvasSelection(
  block: string,
  ids: readonly string[],
): void {
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  if (ids.length === 0) {
    const current = awareness.getLocalState()?.[CANVAS_SELECTION_FIELD] as
      | { block?: unknown }
      | null
      | undefined
    if (current?.block !== block) return
    awareness.setLocalStateField(CANVAS_SELECTION_FIELD, null)
    return
  }
  awareness.setLocalStateField(CANVAS_SELECTION_FIELD, {
    block,
    ids: ids.slice(0, MAX_CANVAS_SELECTION),
  })
}

/**
 * FR-CANVAS-064: tell the others on the page where this client is looking
 * inside a canvas. Null clears what that canvas published, and never what
 * another canvas of the page published since.
 */
export function reportCanvasView(
  block: string,
  view: { x: number; y: number; zoom: number } | null,
): void {
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  if (view === null) {
    const current = awareness.getLocalState()?.[CANVAS_VIEW_FIELD] as
      | { block?: unknown }
      | null
      | undefined
    if (current?.block !== block) return
    awareness.setLocalStateField(CANVAS_VIEW_FIELD, null)
    return
  }
  awareness.setLocalStateField(CANVAS_VIEW_FIELD, { block, ...view })
}

export function refreshCollaborationIdentity(): void {
  if (!pageDocumentState.collabAwareness) return
  const user = collaborationIdentity()
  collabUser = user
  pageDocumentState.collabAwareness.setLocalStateField('user', user)
  refreshAwarenessUsers(pageDocumentState.collabAwareness)
}

export function collaborationFor(section: string) {
  if (
    !pageDocumentState.collabDoc ||
    !pageDocumentState.collabAwareness ||
    !collabUser
  )
    return null
  return {
    doc: pageDocumentState.collabDoc,
    section,
    awareness: pageDocumentState.collabAwareness,
    user: collabUser,
    onSchemaBlocked: blockPageWrites,
  }
}

/**
 * FR-EDITOR-048: an editor of the open page found rich text this build
 * cannot represent. The whole page turns read-only: a block removed, moved,
 * or saved from here would take content this build does not see with it.
 */
function blockPageWrites(): void {
  accessState.pageSchemaBlocked = true
  accessState.pageCanWrite = false
}

export function flushCollabUpdates(): void {
  for (const batcher of collabUpdateBatchers.values()) batcher.flush()
}

export function flushSocketCollabUpdates(socket: DocumentSocket): void {
  collabUpdateBatchers.get(socket)?.flush()
}

export function discardCollabUpdates(): void {
  for (const batcher of collabUpdateBatchers.values()) batcher.dispose()
  collabUpdateBatchers.clear()
}

function queueCollabUpdate(
  update: Uint8Array,
  pageSocket: DocumentSocket,
  token: number,
): void {
  let batcher = collabUpdateBatchers.get(pageSocket)
  if (!batcher) {
    batcher = new UpdateBatcher({
      onFlush: (merged) => {
        if (
          !isCurrentConnectToken(token) ||
          pageSocket !== pageDocumentState.socket
        )
          return
        pageSocket.sendUpdate(merged)
      },
    })
    collabUpdateBatchers.set(pageSocket, batcher)
  }
  batcher.push(update)
}

export function destroyCollaboration(): void {
  stopCanvasOverlays?.()
  stopCanvasOverlays = null
  pageDocumentState.canvasOverlays = {}
  for (const batcher of collabUpdateBatchers.values()) {
    batcher.flush()
    batcher.dispose()
  }
  collabUpdateBatchers.clear()
  const doc = pageDocumentState.collabDoc
  const awareness = pageDocumentState.collabAwareness
  if (doc) doc.destroy()
  else awareness?.destroy()
  pageDocumentState.collabAwareness = null
  pageDocumentState.collabDoc = null
  collabUser = null
  presenceState.collabFocusKey = null
  presenceState.collabCellFocusKey = null
  presenceState.collabSelectionSignature = ''
  if (presenceState.collabSelectionFrame) {
    cancelAnimationFrame(presenceState.collabSelectionFrame)
    presenceState.collabSelectionFrame = 0
  }
  resetFlowAwarenessTimers()
  pageDocumentState.awarenessUsers = []
  pageDocumentState.focusedSections = {}
  pageDocumentState.remoteCellFocus = {}
  pageDocumentState.remotePointers = {}
  pageDocumentState.remoteCanvasSelections = {}
  pageDocumentState.remoteCanvasViews = {}
  pageDocumentState.remoteFlowPointers = {}
  pageDocumentState.remoteFlowSelections = {}
  pageDocumentState.remoteFlowViews = {}
  pageDocumentState.remoteSelections = {}
}

export function sendLocalAwareness(
  token: number,
  target: DocumentSocket | null = pageDocumentState.socket,
): void {
  if (!isCurrentConnectToken(token) || !pageDocumentState.collabAwareness)
    return
  target?.sendAwareness(
    encodeAwarenessUpdate(pageDocumentState.collabAwareness, [
      pageDocumentState.collabAwareness.clientID,
    ]),
  )
}

export function republishCollaborationAwareness(token: number): void {
  if (!isCurrentConnectToken(token)) return
  // The server has now registered the subscription, so document-scoped
  // commands and awareness are safe to send.
  const awareness = pageDocumentState.collabAwareness
  if (awareness) {
    // DR-0036: the server removed this client's state when the previous
    // connection ended, and the others ignore a state that comes back
    // with the clock they removed. Publishing it again moves the clock on
    // and sends it through the awareness update handler.
    const local = awareness.getLocalState()
    if (local) awareness.setLocalState(local)
    else sendLocalAwareness(token)
    pageDocumentState.socket?.requestAwareness()
  }
}

export function applyRemoteAwarenessUpdate(
  token: number,
  update: Uint8Array,
): void {
  if (!isCurrentConnectToken(token) || !pageDocumentState.collabAwareness)
    return
  try {
    applyAwarenessUpdate(pageDocumentState.collabAwareness, update, 'remote')
  } catch {
    // A malformed awareness update only affects presence; ignore it.
  }
}

/**
 * Whether `transaction` changed the page's blocks: the blocks, their order,
 * where each lies, or their fields (DR-0060), such as a checklist's entries
 * the editor added or its undo took back.
 */
function changesPageBlocks(doc: Y.Doc, transaction: Y.Transaction): boolean {
  const { blocks, order, parents, fields } = pageBlockRoots(doc)
  const changed: ReadonlyMap<unknown, unknown> = transaction.changed
  return (
    changed.has(blocks) ||
    changed.has(order) ||
    changed.has(parents) ||
    changed.has(fields)
  )
}

export function createCollaboration(
  initial: Uint8Array,
  token: number,
  pageSocket: DocumentSocket,
): void {
  destroyCollaboration()
  const doc = new Y.Doc()
  Y.applyUpdate(doc, initial)
  const awareness = new Awareness(doc)
  const user = collaborationIdentity()
  awareness.setLocalStateField('user', user)
  const activeFocus = focusKeyFromTarget(document.activeElement)
  if (activeFocus !== null && caretPublishingAllowed()) {
    presenceState.collabFocusKey = activeFocus
    awareness.setLocalStateField('focus', { key: activeFocus })
  }
  const activeCellFocus = cellFocusKeyFromTarget(document.activeElement)
  if (activeCellFocus !== null && caretPublishingAllowed()) {
    presenceState.collabCellFocusKey = activeCellFocus
    awareness.setLocalStateField(CELL_FOCUS_FIELD, { key: activeCellFocus })
  }
  collabUser = user
  pageDocumentState.collabDoc = doc
  pageDocumentState.collabAwareness = awareness
  const showCanvasOverlays = () => {
    if (pageDocumentState.collabDoc !== doc) return
    const next = readCanvasOverlays(doc)
    if (!sameValue(pageDocumentState.canvasOverlays, next))
      pageDocumentState.canvasOverlays = next
  }
  showCanvasOverlays()
  stopCanvasOverlays = observeCanvasOverlays(doc, showCanvasOverlays)
  refreshAwarenessUsers(awareness)
  refreshCollabSelection()

  doc.on(
    'update',
    (
      update: Uint8Array,
      origin: unknown,
      _doc: Y.Doc,
      transaction: Y.Transaction,
    ) => {
      if (!isCurrentConnectToken(token) || pageDocumentState.collabDoc !== doc)
        return
      if (origin === REMOTE_ORIGIN) return
      let written: Uint8Array | undefined
      try {
        // The editor's document holds this update already; the copy beside
        // it has to hold the same, so nothing is checked or kept to undo.
        // It is this device's own change, its undo and redo too: the
        // automations it fires run, and what they wrote follows it
        // (FR-AUTO-087).
        written = pageDocumentState.crdt?.mergeLocalUpdate(update)
      } catch (error) {
        noticesState.editorError = errorText(error)
      }
      queueCollabUpdate(update, pageSocket, token)
      if (written && !addsNothing(written)) sendPageUpdate(written)
      else reportPageAutomations()
      scheduleMentionReconcile(token)
      // The block list changed along with the text (an action recorded in the
      // editor's history, or its undo or redo): show it, and send it at once.
      if (
        origin !== PAGE_STRUCTURE_ORIGIN &&
        changesPageBlocks(doc, transaction)
      ) {
        flushCollabUpdates()
        refreshSnapshot()
      }
    },
  )

  awareness.on(
    'update',
    (
      changes: {
        added: number[]
        updated: number[]
        removed: number[]
      },
      origin: unknown,
    ) => {
      if (
        !isCurrentConnectToken(token) ||
        pageDocumentState.collabAwareness !== awareness
      )
        return
      // Only remote updates, and others' states timing out, change the
      // visible presence and remote selections. Rebuilding them on every
      // local caret move made the page re-render during a drag and disturbed
      // the native selection.
      const plan = awarenessChangePlan(changes, origin, awareness.clientID)
      if (plan.refresh) refreshAwarenessUsers(awareness)
      if (plan.send.length === 0) return
      pageSocket.sendAwareness(encodeAwarenessUpdate(awareness, plan.send))
    },
  )

  sendLocalAwareness(token, pageSocket)
  pageSocket.requestAwareness()
}
