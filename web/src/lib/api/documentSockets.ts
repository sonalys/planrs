import type { DocumentId } from '@/lib/models/ids'
import {
  addsNothing,
  DocumentSocket,
  onDocumentRolledBack,
  updateOutcome,
} from './socket'
import type { PageSectionEntry } from '@/lib/models/types'
import { reportAutomationRuns, reportLocalChanges } from './automationReports'
import { writePageProperty } from './pagePropertyWrites'
import { declareFromRow, loadedCopy } from './pageDeclaration'
import type { WasmCrdtDocument } from './wasm'

/**
 * NFR-RELIABILITY-027: the copy a tab makes its one-off writes to a document
 * on. Every CRDT client id that ever wrote stays in the document's state for
 * good, so the tab keeps one copy per document, under one client id, rather
 * than a new copy (and id) per write. A copy authors under its id only while
 * it holds everything written under it, so its writes run one at a time.
 */
interface Writer {
  /** The copy, or null until the next write makes one (let go, or new). */
  document: WasmCrdtDocument | null
  /** Settles when the document's last queued write has finished. */
  queue: Promise<void>
  /** Writes queued or running: a busy writer is never evicted. */
  waiting: number
}

/** Documents whose writer the tab keeps; the least recently used goes first. */
const WRITER_LIMIT = 32
const writers = new Map<DocumentId, Writer>()

function writerOf(id: DocumentId): Writer {
  const writer = writers.get(id) ?? {
    document: null,
    queue: Promise.resolve(),
    waiting: 0,
  }
  // Most recently used last.
  writers.delete(id)
  writers.set(id, writer)
  for (const [oldId, old] of writers) {
    if (writers.size <= WRITER_LIMIT) break
    if (old === writer || old.waiting > 0) continue
    writers.delete(oldId)
    letGo(old)
  }
  return writer
}

/** The next write starts from the server's state under a new client id. */
function letGo(writer: Writer, document = writer.document): void {
  if (!document || writer.document !== document) return
  writer.document = null
  // A copy a write still uses is freed by the collector instead.
  if (writer.waiting === 0) document.free()
}

/**
 * The writer's copy of the document `id` with the server's `state` merged
 * in; a new copy is declared from its row (DR-0068 6a-3c), so a page's
 * properties are written by id as the server reads them.
 */
function loadWriter(
  writer: Writer,
  id: DocumentId,
  state: Uint8Array,
): WasmCrdtDocument {
  if (writer.document) {
    try {
      writer.document.loadSnapshot(state)
      // A copy built before its row was known is declared once it is.
      declareFromRow(writer.document, id)
      return writer.document
    } catch {
      // A copy that cannot take the server's state never blocks the document.
      letGo(writer)
    }
  }
  const document = loadedCopy(state, id)
  writer.document = document
  return document
}

// FR-SYNC-037: a rollback discards edits of the document made on this
// device, by whichever socket. The writer's copy took them in with the
// state it was loaded from and can only merge, so it is let go.
onDocumentRolledBack((documentId) => {
  const writer = writers.get(documentId as DocumentId)
  if (writer) letGo(writer)
})

/** Drop every writer: the next write to any document starts afresh. */
export function forgetDocumentWriters(): void {
  for (const writer of writers.values()) letGo(writer)
  writers.clear()
}

/** Read a page's initial CRDT update without keeping a socket open. */
export async function readPageState(id: DocumentId): Promise<Uint8Array> {
  const sourceSocket = new DocumentSocket(id, { kind: 'stream' }, {})
  sourceSocket.connect()
  try {
    return await sourceSocket.waitForInitial(15_000)
  } finally {
    sourceSocket.close()
  }
}

export function writeTemplateProperties(
  document: WasmCrdtDocument,
  pageSocket: DocumentSocket,
  pageId: DocumentId,
  properties: Record<string, unknown>,
): void {
  for (const [name, value] of Object.entries(properties)) {
    const update = writePageProperty(document, pageId, name, value)
    if (update.length > 0) pageSocket.sendUpdate(update)
  }
}

export function writeTemplatePageBlocks(
  document: WasmCrdtDocument,
  pageSocket: DocumentSocket,
  sections: PageSectionEntry[],
): void {
  const update = document.setPageBlocks(JSON.stringify(sections))
  if (update.length > 0) pageSocket.sendUpdate(update)
}

/**
 * Write to a document once: `action` edits the tab's writer copy of it,
 * holding the tab's earlier writes and the server's current state, and
 * sends each update through the socket (NFR-RELIABILITY-027). Writes to one
 * document run one at a time, in the order they were asked for.
 */
export async function withDocumentSocket(
  id: DocumentId,
  action: (
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
  ) => void | Promise<void>,
  barrierSection?: string,
): Promise<void> {
  const writer = writerOf(id)
  writer.waiting += 1
  const run = writer.queue.then(() => write(id, writer, action, barrierSection))
  // A failed write does not stop the ones after it.
  writer.queue = run.then(
    () => undefined,
    () => undefined,
  )
  try {
    await run
  } finally {
    writer.waiting -= 1
  }
}

async function write(
  id: DocumentId,
  writer: Writer,
  action: (
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
  ) => void | Promise<void>,
  barrierSection?: string,
): Promise<void> {
  const pageSocket = new DocumentSocket(id, { kind: 'stream' }, {})
  pageSocket.connect()
  let document: WasmCrdtDocument | null = null
  const keys: string[] = []
  // An edit the server will not get (not stored, or refused) would leave
  // the copy ahead of the server for good.
  let unsent = false
  try {
    const initial = await pageSocket.waitForInitial(30_000)
    document = loadWriter(writer, id, initial)
    const send = pageSocket.sendUpdate
    if (typeof send === 'function') {
      pageSocket.sendUpdate = (update, options) => {
        const key = send.call(pageSocket, update, options)
        if (typeof key === 'string') keys.push(key)
        else if (!addsNothing(update)) unsent = true
        return key
      }
    }
    await action(document, pageSocket)
    // FR-COLLAB-032: the members the document tags follow what the write
    // left in it; nothing is sent when they already do.
    const reconciledMentions = document.reconcileMentions()
    if (!addsNothing(reconciledMentions)) pageSocket.sendUpdate(reconciledMentions)
    // FR-COLLAB-090: the members who commented follow what the write left in
    // it; nothing is sent when they already do.
    const reconciledCommenters = document.reconcileCommenters()
    if (!addsNothing(reconciledCommenters)) {
      pageSocket.sendUpdate(reconciledCommenters)
    }
    // FR-AUTO-015: what the automations the write triggered did.
    reportAutomationRuns(document.takeAutomationRuns())
    // FR-AUTO-044: what it changed, for automations of other documents.
    reportLocalChanges(id, document.takeLocalChanges())
    if (barrierSection) await pageSocket.requestSection(barrierSection)
  } catch (error) {
    // The action may have edited the copy and not sent the edit.
    if (document) letGo(writer, document)
    throw error
  } finally {
    pageSocket.close()
    if (document) {
      const written = document
      if (unsent) letGo(writer, written)
      // Watched, not awaited: the answer may come long after the write.
      for (const key of keys) {
        void updateOutcome(key).then((outcome) => {
          if (outcome === 'refused') letGo(writer, written)
        })
      }
    }
  }
}

export async function withPageSocket(
  id: DocumentId,
  action: (
    document: WasmCrdtDocument,
    pageSocket: DocumentSocket,
  ) => void | Promise<void>,
  barrierSection = 'properties',
): Promise<void> {
  await withDocumentSocket(id, action, barrierSection)
}

/** Moved to the hub, which replays every document's held updates (FR-SYNC-035). */
export { syncPendingUpdates } from './socket'
