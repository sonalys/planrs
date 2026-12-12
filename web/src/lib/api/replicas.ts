import * as Y from 'yjs'
import { newDocumentId, type DocumentId } from '@/lib/models/ids'
import type { DocumentSummary } from '@/lib/models/types'
import {
  cacheDocumentInitial,
  cacheLocalUpdate,
  newUpdateKey,
  setDocumentMutationContent,
} from './offline'
import {
  addsNothing,
  DOCUMENT_UNAVAILABLE,
  DocumentSocket,
  updateOutcome,
  type UpdateOutcome,
} from './socket'
import { reportAutomationRuns, reportLocalChanges } from './automationReports'
import { declareFromRow, loadedCopy } from './pageDeclaration'
import { initWasm, isWasmLoaded, WasmCrdtDocument } from './wasm'
import { encodeCreationContent, queueLocalCreation } from './workspaceSocket'

/**
 * DR-0051: long-lived local copies of documents. App code writes through a
 * replica: the change applies to the copy at once, is stored in the pending
 * queue, shows in every other view of the document in the tab
 * (FR-SYNC-039), and is sent, or held while a creation waits
 * (FR-SYNC-011). Each write reports the durable answer it gets.
 */

/** A write to a replica: its pending record and the server's answer. */
interface ReplicaWrite {
  /** The key of the stored update, or null when the change wrote nothing. */
  key: string | null
  /**
   * `stored` once the server stored it (or when there was nothing to
   * store); `refused` once it was finally refused or discarded by a
   * rollback (FR-SYNC-037, FR-SYNC-038).
   */
  outcome: Promise<UpdateOutcome>
}

type ReplicaChange = (
  doc: WasmCrdtDocument,
) => Uint8Array | Uint8Array[] | undefined

export interface Replica {
  readonly id: DocumentId
  /** Resolves once the local copy is loaded: cache, tab, or server. */
  readonly ready: Promise<void>
  /**
   * The live local copy, null until it is loaded. Do not free it: the
   * wasm-bindgen build frees every `WasmCrdtDocument` through its
   * `FinalizationRegistry` once nothing holds it, so a copy a reset
   * replaced stays usable for whoever still holds it.
   */
  current(): WasmCrdtDocument | null
  /** Called after every local write, remote update, or reset. */
  subscribe(listener: () => void): () => void
  /**
   * Apply `change` to the local copy and send the updates it returns as one.
   * Once the copy is loaded the change applies synchronously, listeners are
   * told before this returns, and the promise is already settled; before
   * that, writes wait and apply in the order they were made. `requires`
   * names documents made on this device that the change refers to
   * (FR-SYNC-038).
   */
  write(
    change: ReplicaChange,
    options?: { requires?: readonly DocumentId[] },
  ): Promise<ReplicaWrite>
  /** Let go of the copy; the last holder closes its subscription. */
  release(): void
}

interface ReplicaEntry {
  readonly id: DocumentId
  socket: DocumentSocket | null
  doc: WasmCrdtDocument | null
  refs: number
  readonly ready: Promise<void>
  markReady: () => void
  failReady: (error: Error) => void
  failure: Error | null
  closed: boolean
  readonly listeners: Set<() => void>
  /** States and updates that arrived before the module could apply them. */
  readonly backlog: Array<() => void>
  /** Writes made before the copy was loaded, in order. */
  readonly waiting: Array<{ run: () => void; fail: (error: Error) => void }>
}

const entries = new Map<DocumentId, ReplicaEntry>()

/** States of documents made in this tab whose local copy is being stored. */
const seeds = new Map<DocumentId, Uint8Array>()

let flushCreations: (() => Promise<unknown>) | null = null

/**
 * The app's way to send the creation queue now (`flushDocumentMutations`),
 * which does nothing while offline or before the device owner is confirmed.
 */
export function setCreationFlush(flush: (() => Promise<unknown>) | null): void {
  flushCreations = flush
}

function notify(entry: ReplicaEntry): void {
  for (const listener of [...entry.listeners]) {
    try {
      listener()
    } catch {
      // One view failing must not keep the others from updating.
    }
  }
}

/** Run `operation` in order, once the module can apply it. */
function apply(entry: ReplicaEntry, operation: () => void): void {
  if (isWasmLoaded() && entry.backlog.length === 0) {
    operation()
    return
  }
  entry.backlog.push(operation)
  if (entry.backlog.length > 1) return
  void initWasm().then(() => {
    for (const next of entry.backlog.splice(0)) {
      if (!entry.closed) next()
    }
  })
}

/**
 * The document's whole state: the first one is loaded, a later one merged,
 * unless it is a reset, which replaces the copy (FR-SYNC-037).
 */
function install(entry: ReplicaEntry, state: Uint8Array, reset: boolean): void {
  apply(entry, () => {
    try {
      if (reset || !entry.doc) {
        // DR-0068 6a-3c: declared from its row, as the server's copy is.
        entry.doc = loadedCopy(state, entry.id)
      } else {
        entry.doc.mergeTrustedUpdate(state)
      }
    } catch (error) {
      if (!entry.doc) {
        fail(entry, error instanceof Error ? error : new Error(String(error)))
      }
      return
    }
    entry.markReady()
    notify(entry)
    for (const waiting of entry.waiting.splice(0)) waiting.run()
  })
}

/**
 * The copy cannot be used: it never loaded, or (`fatal`) the server dropped
 * the document, after which every write is refused.
 */
function fail(entry: ReplicaEntry, error: Error, fatal = false): void {
  if (entry.failure || (entry.doc && !fatal)) return
  entry.failure = error
  entry.failReady(error)
  for (const waiting of entry.waiting.splice(0)) waiting.fail(error)
}

function createEntry(id: DocumentId): ReplicaEntry {
  let markReady: () => void = () => {}
  let failReady: (error: Error) => void = () => {}
  const ready = new Promise<void>((resolve, reject) => {
    markReady = resolve
    failReady = reject
  })
  // Nobody may wait on it; a failed load is reported to the writers.
  ready.catch(() => undefined)
  const entry: ReplicaEntry = {
    id,
    socket: null,
    doc: null,
    refs: 0,
    ready,
    markReady,
    failReady,
    failure: null,
    closed: false,
    listeners: new Set(),
    backlog: [],
    waiting: [],
  }
  entry.socket = new DocumentSocket(id, { kind: 'stream' }, {
    onInitial: (state) => install(entry, state, false),
    onUpdate: (update) =>
      apply(entry, () => {
        if (!entry.doc) return
        try {
          entry.doc.mergeTrustedUpdate(update)
        } catch {
          return
        }
        notify(entry)
      }),
    onReset: (state) => install(entry, state, true),
    onStatus: (status, detail) => {
      if (status === 'closed' && detail === DOCUMENT_UNAVAILABLE) {
        fail(entry, new Error(DOCUMENT_UNAVAILABLE), true)
      }
    },
  })
  // Made in this tab a moment ago: usable before the device stores it.
  const seed = seeds.get(id)
  if (seed) install(entry, seed, false)
  entry.socket.connect()
  return entry
}

function perform(
  entry: ReplicaEntry,
  change: ReplicaChange,
  options: { requires?: readonly DocumentId[] },
): ReplicaWrite {
  const doc = entry.doc
  const socket = entry.socket
  if (!doc || !socket) throw new Error('This document is not loaded')
  const result = change(doc)
  const updates = [
    ...(result === undefined ? [] : Array.isArray(result) ? result : [result]),
    // FR-COLLAB-032: the members the document tags follow the change, in
    // the same write.
    doc.reconcileMentions(),
    // FR-COLLAB-090: the members who commented follow the change, in the same
    // write.
    doc.reconcileCommenters(),
    // A write that changes nothing is stored already.
  ].filter((update) => !addsNothing(update))
  // FR-AUTO-015: what the automations the change triggered did.
  reportAutomationRuns(doc.takeAutomationRuns())
  // FR-AUTO-044: what it changed, for automations of other documents.
  reportLocalChanges(entry.id, doc.takeLocalChanges())
  if (updates.length === 0) {
    return { key: null, outcome: Promise.resolve('stored') }
  }
  const [first] = updates
  const update =
    updates.length === 1 && first ? first : Y.mergeUpdates(updates)
  const key = socket.sendUpdate(
    update,
    options.requires?.length ? { requires: options.requires } : {},
  )
  notify(entry)
  return {
    key,
    outcome: key ? updateOutcome(key) : Promise.resolve('refused'),
  }
}

function write(
  entry: ReplicaEntry,
  change: ReplicaChange,
  options: { requires?: readonly DocumentId[] } = {},
): Promise<ReplicaWrite> {
  if (entry.closed) {
    return Promise.reject(new Error('This document is no longer held'))
  }
  if (entry.failure) return Promise.reject(entry.failure)
  if (entry.doc && entry.backlog.length === 0 && entry.waiting.length === 0) {
    try {
      return Promise.resolve(perform(entry, change, options))
    } catch (error) {
      return Promise.reject(error)
    }
  }
  return new Promise<ReplicaWrite>((resolve, reject) => {
    entry.waiting.push({
      run: () => {
        try {
          resolve(perform(entry, change, options))
        } catch (error) {
          reject(error)
        }
      },
      fail: reject,
    })
  })
}

function releaseEntry(entry: ReplicaEntry): void {
  entry.refs -= 1
  if (entry.refs > 0) return
  entries.delete(entry.id)
  entry.closed = true
  // What was written is stored and keeps its outcome (FR-SYNC-035).
  entry.socket?.close()
  entry.socket = null
  const released = new Error('This document is no longer held')
  for (const waiting of entry.waiting.splice(0)) waiting.fail(released)
  entry.listeners.clear()
}

/**
 * Hold the local copy of a document, backed by one `stream` subscription
 * per document shared by every holder in the tab.
 */
export function openReplica(id: DocumentId): Replica {
  let entry = entries.get(id)
  if (!entry) {
    entry = createEntry(id)
    entries.set(id, entry)
  }
  entry.refs += 1
  const held = entry
  const own = new Set<() => void>()
  let released = false
  return {
    id,
    ready: held.ready,
    current: () => (released ? null : held.doc),
    subscribe(listener) {
      own.add(listener)
      held.listeners.add(listener)
      return () => {
        own.delete(listener)
        held.listeners.delete(listener)
      }
    },
    write(change, options) {
      if (released) {
        return Promise.reject(new Error('This document is no longer held'))
      }
      return write(held, change, options)
    },
    release() {
      if (released) return
      released = true
      for (const listener of own) held.listeners.delete(listener)
      own.clear()
      releaseEntry(held)
    },
  }
}

function buildContent(
  content: (doc: WasmCrdtDocument) => Uint8Array[],
  id: DocumentId,
  contentType: unknown,
): {
  update: Uint8Array | null
  state: Uint8Array
} {
  const doc = new WasmCrdtDocument()
  // DR-0068 6a-3c: a page is declared from the content type it is made
  // with, so its content writes its user properties by id.
  declareFromRow(doc, id, contentType)
  const updates = [
    ...content(doc),
    doc.reconcileMentions(),
    doc.reconcileCommenters(),
  ].filter((update) => !addsNothing(update))
  const [first] = updates
  const update =
    updates.length === 0
      ? null
      : updates.length === 1 && first
        ? first
        : Y.mergeUpdates(updates)
  return { update, state: doc.encodeState() }
}

/** Store the device's copy of a document made here, then send the queue. */
async function storeLocalCopy(id: DocumentId, state: Uint8Array): Promise<void> {
  seeds.set(id, state)
  const opened = entries.get(id)
  if (opened && !opened.doc) install(opened, state, false)
  try {
    await cacheDocumentInitial(id, state)
  } finally {
    seeds.delete(id)
    // Online, the server is told at once; offline, on reconnect (DR-0022).
    void flushCreations?.()
  }
}

/**
 * DR-0051: make a document on this device under a new UUIDv7 of the
 * device, through the creation queue (DR-0022) online too, with the updates
 * `content` returns as its first content, carried by the creation. The
 * creation is queued before this returns, so an update that names the
 * document made right after is held until the server has it (FR-SYNC-011).
 * The document is usable at once: `openReplica(id)` is loaded without the
 * server. Resolves with its listing once the device stored its copy.
 */
export function createLocalDocument(
  properties: Record<string, unknown>,
  content: (doc: WasmCrdtDocument) => Uint8Array[],
  id: DocumentId = newDocumentId(),
): Promise<DocumentSummary> {
  if (isWasmLoaded()) {
    let built: { update: Uint8Array | null; state: Uint8Array }
    try {
      built = buildContent(content, id, properties.content_type)
    } catch (error) {
      return Promise.reject(error)
    }
    const summary = queueLocalCreation({
      id,
      properties,
      ...(built.update ? { update: built.update } : {}),
      state: built.state,
    })
    return storeLocalCopy(id, built.state).then(() => summary)
  }
  // The module is still loading: queue the creation now, so nothing that
  // names the document goes first, and give it its content once loaded.
  const summary = queueLocalCreation({ id, properties })
  return initWasm().then(async () => {
    const { update, state } = buildContent(
      content,
      id,
      properties.content_type,
    )
    if (update && !setDocumentMutationContent(id, encodeCreationContent(update))) {
      // Replayed meanwhile without it: the content follows as an update.
      await cacheLocalUpdate(id, newUpdateKey(), update)
    }
    await storeLocalCopy(id, state)
    return summary
  })
}
