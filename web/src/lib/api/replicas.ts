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
import {
  initWasm,
  isWasmLoaded,
  mergeUpdatesWasm,
  WasmCrdtDocument,
} from './wasm'
import { encodeCreationContent, queueLocalCreation } from './workspaceSocket'

interface ReplicaWrite {
  key: string | null

  outcome: Promise<UpdateOutcome>
}

type ReplicaChange = (
  doc: WasmCrdtDocument,
) => Uint8Array | Uint8Array[] | undefined

export interface Replica {
  readonly id: DocumentId

  readonly ready: Promise<void>

  current(): WasmCrdtDocument | null

  subscribe(listener: () => void): () => void

  write(
    change: ReplicaChange,
    options?: { requires?: readonly DocumentId[] },
  ): Promise<ReplicaWrite>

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

  readonly backlog: Array<() => void>

  readonly waiting: Array<{ run: () => void; fail: (error: Error) => void }>
}

const entries = new Map<DocumentId, ReplicaEntry>()

const seeds = new Map<DocumentId, Uint8Array>()

let flushCreations: (() => Promise<unknown>) | null = null

export function setCreationFlush(flush: (() => Promise<unknown>) | null): void {
  flushCreations = flush
}

function notify(entry: ReplicaEntry): void {
  for (const listener of [...entry.listeners]) {
    try {
      listener()
    } catch {}
  }
}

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

function install(entry: ReplicaEntry, state: Uint8Array, reset: boolean): void {
  apply(entry, () => {
    try {
      if (reset || !entry.doc) {
        const nextDoc = loadedCopy(state, entry.id)
        const previous = entry.doc
        entry.doc = nextDoc
        if (previous && typeof previous.free === 'function') previous.free()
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
  entry.socket = new DocumentSocket(
    id,
    { kind: 'stream' },
    {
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
    },
  )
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
    doc.reconcileMentions(),
    doc.reconcileCommenters(),
  ].filter((update) => !addsNothing(update))
  reportAutomationRuns(entry.id, doc.takeAutomationRuns())
  reportLocalChanges(entry.id, doc.takeLocalChanges())
  if (updates.length === 0) {
    return { key: null, outcome: Promise.resolve('stored') }
  }
  const [first] = updates
  const update =
    updates.length === 1 && first ? first : mergeUpdatesWasm(updates)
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
  entry.socket?.close()
  entry.socket = null
  const previous = entry.doc
  entry.doc = null
  if (previous && typeof previous.free === 'function') previous.free()
  const released = new Error('This document is no longer held')
  for (const waiting of entry.waiting.splice(0)) waiting.fail(released)
  entry.listeners.clear()
}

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
  try {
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
          : mergeUpdatesWasm(updates)
    return { update, state: doc.encodeState() }
  } finally {
    if (typeof doc.free === 'function') doc.free()
  }
}

async function storeLocalCopy(
  id: DocumentId,
  state: Uint8Array,
): Promise<void> {
  seeds.set(id, state)
  const opened = entries.get(id)
  if (opened && !opened.doc) install(opened, state, false)
  try {
    await cacheDocumentInitial(id, state)
  } finally {
    seeds.delete(id)
    void flushCreations?.()
  }
}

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
  const summary = queueLocalCreation({ id, properties })
  return initWasm().then(async () => {
    const { update, state } = buildContent(content, id, properties.content_type)
    if (
      update &&
      !setDocumentMutationContent(id, encodeCreationContent(update))
    ) {
      await cacheLocalUpdate(id, newUpdateKey(), update)
    }
    await storeLocalCopy(id, state)
    return summary
  })
}
