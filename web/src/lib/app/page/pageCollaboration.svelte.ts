import {
  applyAwarenessUpdate,
  Awareness,
  encodeAwarenessUpdate,
} from '@/lib/collab/collabAwareness'
import { addsNothing, type DocumentSocket } from '@/lib/api/socket'
import {
  errorText,
  mergeUpdatesWasm,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  type AwarenessUser,
  awarenessChangePlan,
  CANVAS_DRAG_FIELD,
  CANVAS_SELECTION_FIELD,
  CANVAS_VIEW_FIELD,
  type CanvasDragOwner,
  type CanvasDragPayload,
  CELL_FOCUS_FIELD,
  collectAwarenessPresence,
  MAX_CANVAS_SELECTION,
  POINTER_FIELD,
} from '@/lib/collab/awareness'
import { uuidv7 } from '@/lib/models/ids'
import { caretPublishingAllowed } from '@/lib/collab/caretActivation'
import { onCrdtLocalUpdate } from '@/lib/collab/crdtBus'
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
let fallbackDragOwnerId: string | null = null
let unsubLocalUpdates: (() => void) | null = null

const collabUpdateBatchers = new Map<DocumentSocket, UpdateBatcher>()

export const MENTION_RECONCILE_DELAY = 300

let mentionReconcile: {
  timer: ReturnType<typeof setTimeout>
  token: number
} | null = null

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

export function cancelMentionReconcile(): void {
  if (!mentionReconcile) return
  clearTimeout(mentionReconcile.timer)
  mentionReconcile = null
}

export function flushMentionReconcile(): void {
  const pending = mentionReconcile
  if (!pending) return
  cancelMentionReconcile()
  reconcilePageMentions(pending.token)
}

function reconcilePageMentions(token: number): void {
  if (!isCurrentConnectToken(token) || !accessState.pageCanWrite) return
  const crdt = pageDocumentState.crdt
  if (!crdt) return
  const updates: Uint8Array[] = []
  try {
    const mentionsUpdate = crdt.reconcileMentions()
    if (!addsNothing(mentionsUpdate)) updates.push(mentionsUpdate)
    const commentersUpdate = crdt.reconcileCommenters()
    if (!addsNothing(commentersUpdate)) updates.push(commentersUpdate)
  } catch (error) {
    noticesState.editorError = errorText(error)
    return
  }
  if (updates.length === 0) return
  const update =
    updates.length === 1
      ? (updates[0] as Uint8Array)
      : mergeUpdatesWasm(updates)
  reconcilingMentions = true
  try {
    sendPageUpdate(update)
  } finally {
    reconcilingMentions = false
  }
}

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
  if (!sameValue(pageDocumentState.remoteCanvasDrags, presence.canvasDrags))
    pageDocumentState.remoteCanvasDrags = presence.canvasDrags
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

export function reportCanvasPointer(
  pointer: { block: string; x: number; y: number } | null,
): void {
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  if (pointer === null && !awareness.getLocalState()?.[POINTER_FIELD]) return
  awareness.setLocalStateField(POINTER_FIELD, pointer)
}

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

export function localCanvasDragOwner(): CanvasDragOwner {
  if (!fallbackDragOwnerId) fallbackDragOwnerId = uuidv7()
  const ownerId = (authState.session?.user_id ?? fallbackDragOwnerId).toLowerCase()
  return {
    ownerId,
    clientId: pageDocumentState.collabAwareness?.clientID ?? 0,
  }
}

export function reportCanvasDrag(
  block: string,
  drag: CanvasDragPayload | null,
): void {
  const awareness = pageDocumentState.collabAwareness
  if (!awareness) return
  if (drag === null) {
    const current = awareness.getLocalState()?.[CANVAS_DRAG_FIELD] as
      | { block?: unknown }
      | null
      | undefined
    if (current?.block !== block) return
    awareness.setLocalStateField(CANVAS_DRAG_FIELD, null)
    return
  }
  awareness.setLocalStateField(CANVAS_DRAG_FIELD, {
    block,
    ids: drag.ids.slice(0, MAX_CANVAS_SELECTION),
    ownerId: drag.ownerId,
    ping: drag.ping,
  })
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
    !pageDocumentState.crdt ||
    !pageDocumentState.collabAwareness ||
    !collabUser
  )
    return null
  return {
    doc: pageDocumentState.crdt,
    section,
    awareness: pageDocumentState.collabAwareness,
    user: collabUser,
    onSchemaBlocked: blockPageWrites,
  }
}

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
  for (const batcher of collabUpdateBatchers.values()) {
    batcher.flush()
    batcher.dispose()
  }
  collabUpdateBatchers.clear()
  unsubLocalUpdates?.()
  unsubLocalUpdates = null
  const awareness = pageDocumentState.collabAwareness
  awareness?.destroy()
  pageDocumentState.collabAwareness = null
  collabUser = null
  presenceState.collabFocusKey = null
  presenceState.collabCellFocusKey = null
  presenceState.collabSelectionSignature = ''
  if (presenceState.collabSelectionFrame) {
    cancelAnimationFrame(presenceState.collabSelectionFrame)
    presenceState.collabSelectionFrame = 0
  }
  if (presenceState.collabSelectionTimer !== null) {
    clearTimeout(presenceState.collabSelectionTimer)
    presenceState.collabSelectionTimer = null
  }
  presenceState.collabSelectionClearIfEmpty = false
  resetFlowAwarenessTimers()
  pageDocumentState.awarenessUsers = []
  pageDocumentState.focusedSections = {}
  pageDocumentState.remoteCellFocus = {}
  pageDocumentState.remotePointers = {}
  pageDocumentState.remoteCanvasSelections = {}
  pageDocumentState.remoteCanvasViews = {}
  pageDocumentState.remoteCanvasDrags = {}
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
  const awareness = pageDocumentState.collabAwareness
  if (awareness) {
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
  } catch {}
}

export function createCollaboration(
  crdt: WasmCrdtDocument,
  token: number,
  pageSocket: DocumentSocket | null,
): void {
  destroyCollaboration()
  const awareness = new Awareness(crdt)
  const user = collaborationIdentity()
  collabUser = user
  pageDocumentState.collabAwareness = awareness
  if (!pageSocket) return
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
  refreshAwarenessUsers(awareness)
  refreshCollabSelection()

  unsubLocalUpdates = onCrdtLocalUpdate(crdt, (update, meta) => {
    if (!isCurrentConnectToken(token) || pageDocumentState.crdt !== crdt) return
    let written: Uint8Array | undefined
    if (meta.fromBridge) {
      try {
        written = crdt.commitLocalBridgeEdit()
      } catch (error) {
        noticesState.editorError = errorText(error)
      }
    }
    queueCollabUpdate(update, pageSocket, token)
    if (written && !addsNothing(written)) sendPageUpdate(written)
    else reportPageAutomations()
    scheduleMentionReconcile(token)
    const tookStructure = crdt.takeStructureChanged()
    const structureChanged =
      meta.origin !== 'structure' &&
      (tookStructure || Boolean(meta.structureChanged))
    if (structureChanged) {
      flushCollabUpdates()
      refreshSnapshot()
    }
  })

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
      const plan = awarenessChangePlan(changes, origin, awareness.clientID)
      if (plan.refresh) refreshAwarenessUsers(awareness)
      if (plan.send.length === 0) return
      pageSocket.sendAwareness(encodeAwarenessUpdate(awareness, plan.send))
    },
  )

  sendLocalAwareness(token, pageSocket)
  pageSocket.requestAwareness()
}
