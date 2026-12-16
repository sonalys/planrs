import { untrack } from 'svelte'
import { DocumentSocket } from '@/lib/api/socket'
import {
  initWasm,
  isWasmLoaded,
  parseSnapshot,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  type SectionContent,
  sectionContentFromCrdt,
} from '@/lib/editor/sectionContent'
import { normalizePageBlock } from '@/lib/models/page/blockFields'
import type { DocumentId } from '@/lib/models/ids'
import type {
  CoreBlock,
  PageSectionEntry,
  ViewSourceState,
} from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { canReadReference } from '@/lib/app/core/access.svelte'

type BlocksInside = Readonly<Record<string, readonly CoreBlock[]>>

const NO_BLOCKS: readonly CoreBlock[] = Object.freeze([])
const NOTHING_INSIDE: BlocksInside = Object.freeze({})

const NO_ACCESS = 'You do not have access to that page.'
const NOT_FOUND = 'That page no longer exists.'
const NOT_CACHED = 'That page is not available offline.'
const NOT_LOADED = 'That page could not be loaded.'
const INITIAL_TIMEOUT_MS = 15_000

interface Replica {
  holders: number
  socket: DocumentSocket | null
  crdt: WasmCrdtDocument | null
  pending: Uint8Array[]
  hydrating: boolean
  deniedLocally: boolean
  contents: Map<string, { revision: number; value: SectionContent | null }>
}

const replicas = new Map<DocumentId, Replica>()
let sources = $state.raw<Record<DocumentId, ViewSourceState>>({})
let textRevisions = $state.raw<Record<DocumentId, number>>({})
let insides = $state.raw<Record<DocumentId, BlocksInside>>({})

function disposeCrdt(crdt: WasmCrdtDocument | null): void {
  if (crdt && typeof crdt.free === 'function') crdt.free()
}

function setSource(pageId: DocumentId, next: ViewSourceState): void {
  sources = { ...untrack(() => sources), [pageId]: next }
}

function clearInside(pageId: DocumentId): void {
  const current = untrack(() => insides)
  if (!(pageId in current)) return
  const next = { ...current }
  delete next[pageId]
  insides = next
}

function showInside(
  pageId: DocumentId,
  rawInside: Record<string, CoreBlock[]> | undefined,
): void {
  const previous = untrack(() => insides)[pageId] ?? NOTHING_INSIDE
  const next: Record<string, readonly CoreBlock[]> = {}
  let changed = false
  for (const [parent, read] of Object.entries(rawInside ?? {})) {
    const before = previous[parent] ?? NO_BLOCKS
    const known = new Map(before.map((block) => [block.id, block]))
    const blocks = read.map((block) => {
      const old = known.get(block.id)
      return old && sameValue(old, block) ? old : block
    })
    const same =
      before.length === blocks.length &&
      before.every((block, index) => block === blocks[index])
    next[parent] = same ? before : blocks
    if (!same) changed = true
  }
  if (!changed && Object.keys(previous).length === Object.keys(next).length) {
    return
  }
  insides = { ...untrack(() => insides), [pageId]: next }
}

function nextRevision(pageId: DocumentId): number {
  return (untrack(() => sources[pageId])?.revision ?? 0) + 1
}

function bumpText(pageId: DocumentId): void {
  const current = untrack(() => textRevisions)
  textRevisions = { ...current, [pageId]: (current[pageId] ?? 0) + 1 }
}

function showError(pageId: DocumentId, error: string): void {
  clearInside(pageId)
  setSource(pageId, {
    status: 'error',
    error,
    blocks: [],
    revision: nextRevision(pageId),
  })
}

function showReplica(pageId: DocumentId, crdt: WasmCrdtDocument): void {
  const previous = untrack(() => sources[pageId])
  bumpText(pageId)
  const snapshot = parseSnapshot(crdt)
  showInside(pageId, snapshot.inside)
  const before = new Map(
    (previous?.blocks ?? []).map((block) => [block.id, block]),
  )
  const blocks = (snapshot.blocks ?? []).flatMap((raw) => {
    const block = normalizePageBlock(raw)
    if (!block) return []
    const old = before.get(block.id)
    return [old && sameValue(old, block) ? old : block]
  })
  if (
    previous?.status === 'ready' &&
    previous.blocks.length === blocks.length &&
    previous.blocks.every((block, index) => block === blocks[index])
  ) {
    return
  }
  setSource(pageId, {
    status: 'ready',
    error: '',
    blocks,
    revision: nextRevision(pageId),
  })
}

function isEmptyUpdate(update: Uint8Array): boolean {
  return (
    update.byteLength === 0 ||
    (update.byteLength === 2 && update[0] === 0 && update[1] === 0)
  )
}

function applyNow(
  pageId: DocumentId,
  replica: Replica,
  updates: readonly Uint8Array[],
): void {
  const first = replica.crdt === null
  const crdt = replica.crdt ?? new WasmCrdtDocument()
  let appliedAny = false
  try {
    for (const update of updates) {
      if (!first && isEmptyUpdate(update)) continue
      crdt.mergeTrustedUpdate(update)
      appliedAny = true
    }
  } catch {
    if (first) {
      disposeCrdt(crdt)
      close(replica)
      showError(pageId, NOT_LOADED)
    }
    return
  }
  replica.crdt = crdt
  if (first || appliedAny) showReplica(pageId, crdt)
}

function receive(pageId: DocumentId, replica: Replica, update: Uint8Array) {
  if (!isWasmLoaded()) {
    replica.pending.push(update)
    if (!replica.hydrating) {
      replica.hydrating = true
      void initWasm()
        .then(() => {
          replica.hydrating = false
          if (replicas.get(pageId) !== replica || replica.pending.length === 0) {
            return
          }
          const queued = replica.pending.splice(0, replica.pending.length)
          applyNow(pageId, replica, queued)
        })
        .catch(() => {
          replica.hydrating = false
        })
    }
    return
  }
  if (replica.pending.length > 0) {
    const queued = replica.pending.splice(0, replica.pending.length)
    queued.push(update)
    applyNow(pageId, replica, queued)
    return
  }
  applyNow(pageId, replica, [update])
}

function close(replica: Replica): void {
  const socket = replica.socket
  replica.socket = null
  socket?.close()
  disposeCrdt(replica.crdt)
  replica.crdt = null
  replica.pending.length = 0
  replica.contents.clear()
}

function open(pageId: DocumentId, replica: Replica): void {
  if (!canReadReference(pageId)) {
    replica.deniedLocally = true
    if (untrack(() => sources[pageId])?.error !== NO_ACCESS)
      showError(pageId, NO_ACCESS)
    return
  }
  replica.deniedLocally = false
  setSource(pageId, {
    status: 'loading',
    error: '',
    blocks: [],
    revision: nextRevision(pageId),
  })
  const socket: DocumentSocket = new DocumentSocket(
    pageId,
    { kind: 'stream' },
    {
      canWrite: () => false,
      onInitial(state) {
        if (replica.socket === socket) receive(pageId, replica, state)
      },
      onUpdate(update) {
        if (replica.socket === socket) receive(pageId, replica, update)
      },
      onReset(state) {
        if (replica.socket !== socket) return
        disposeCrdt(replica.crdt)
        replica.crdt = null
        replica.pending.length = 0
        receive(pageId, replica, state)
      },
      onError(message) {
        if (replica.socket !== socket) return
        const error = /forbidden/i.test(message)
          ? NO_ACCESS
          : /not found/i.test(message)
            ? NOT_FOUND
            : null
        if (!error) return
        close(replica)
        showError(pageId, error)
      },
    },
  )
  replica.socket = socket
  socket.connect()
  socket.waitForInitial(INITIAL_TIMEOUT_MS).catch(() => {
    if (replica.socket !== socket || replica.crdt || replica.pending.length > 0)
      return
    showError(
      pageId,
      typeof navigator !== 'undefined' && !navigator.onLine
        ? NOT_CACHED
        : NOT_LOADED,
    )
  })
}

function release(pageId: DocumentId, replica: Replica): void {
  replica.holders -= 1
  if (replica.holders > 0 || replicas.get(pageId) !== replica) return
  replicas.delete(pageId)
  close(replica)
  const current = untrack(() => sources)
  if (pageId in current) {
    const next = { ...current }
    delete next[pageId]
    sources = next
  }
  const texts = untrack(() => textRevisions)
  if (pageId in texts) {
    const next = { ...texts }
    delete next[pageId]
    textRevisions = next
  }
  clearInside(pageId)
}

export function retainViewSource(pageId: DocumentId): () => void {
  return untrack(() => {
    let replica = replicas.get(pageId)
    if (!replica) {
      replica = {
        holders: 0,
        socket: null,
        crdt: null,
        pending: [],
        hydrating: false,
        deniedLocally: false,
        contents: new Map(),
      }
      replicas.set(pageId, replica)
      open(pageId, replica)
    } else if (replica.deniedLocally) {
      open(pageId, replica)
    }
    replica.holders += 1
    const held = replica
    let released = false
    return () => {
      if (released) return
      released = true
      untrack(() => release(pageId, held))
    }
  })
}

export function viewSourceState(pageId: DocumentId): ViewSourceState | null {
  return sources[pageId] ?? null
}

export function viewSourceBlock(
  pageId: DocumentId,
  blockId: string,
): PageSectionEntry | null {
  return sources[pageId]?.blocks.find((block) => block.id === blockId) ?? null
}

export function viewSourceBlocksInside(
  pageId: DocumentId,
  blockId: string,
): readonly CoreBlock[] {
  return insides[pageId]?.[blockId] ?? NO_BLOCKS
}

export function viewSourceLabelRichText(
  pageId: DocumentId,
  entryId: string,
): string | undefined {
  const crdt = replicas.get(pageId)?.crdt
  return crdt ? (crdt.labelRichText(entryId) ?? undefined) : undefined
}

export function viewSourceSectionContent(
  pageId: DocumentId,
  blockId: string,
): SectionContent | null {
  const source = sources[pageId]
  const revision = textRevisions[pageId] ?? 0
  if (source?.status !== 'ready') return null
  const replica = replicas.get(pageId)
  const crdt = replica?.crdt
  if (!replica || !crdt) return null
  const cached = replica.contents.get(blockId)
  if (cached?.revision === revision) return cached.value
  const next = sectionContentFromCrdt(crdt, blockId, source.blocks)
  const value = cached && sameValue(cached.value, next) ? cached.value : next
  replica.contents.set(blockId, { revision, value })
  return value
}
