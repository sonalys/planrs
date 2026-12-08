import { untrack } from 'svelte'
import * as Y from 'yjs'
import { DocumentSocket } from '@/lib/api/socket'
import { initWasm, isWasmLoaded } from '@/lib/api/wasm'
import { shownBlocksInside } from '@/lib/collab/blocksInside'
import { entryLabelRichText } from '@/lib/collab/entryLabels.svelte'
import {
  type CanvasOverlay,
  readCanvasOverlays,
} from '@/lib/collab/canvasObjects'
import { REMOTE_ORIGIN, shownPageBlocks } from '@/lib/collab/pageBlocks'
import { PAGE_BODY_ROOT, richTextRoot } from '@/lib/collab/pageBody'
import {
  type SectionContent,
  sectionContent,
} from '@/lib/editor/sectionContent'
import { normalizePageBlock } from '@/lib/models/blockFields'
import { canvasOrders } from '@/lib/models/canvas'
import type { DocumentId } from '@/lib/models/ids'
import type { CoreBlock, PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { canReadReference } from './access.svelte'

/**
 * Live, read-only copies of the pages that views show (DR-0037).
 *
 * A view names one block of another page (FR-SECTION-077). Every holder of a
 * page shares one stream of that page's document and one local replica of
 * it; the stream closes when the last holder lets go. Nothing is ever written
 * to a replica except what the stream delivers, and nothing is sent back
 * (FR-SECTION-080).
 */
export interface ViewSourceState {
  status: 'loading' | 'ready' | 'error'
  /** What to say in place of the content; empty unless `status` is error. */
  error: string
  /** The page's blocks in page order, each canvas with its list applied. */
  blocks: PageSectionEntry[]
  /**
   * Counts the changes to the page's status and blocks. A change to the text
   * alone leaves this state as it is and is told to text readers only
   * (`viewSourceSectionContent`, FR-SECTION-079); so is a change to what
   * lies inside a block alone, a checklist's entries, told to the readers of
   * that block's entries (`viewSourceBlocksInside`).
   */
  revision: number
}

/** The blocks inside each block of a page, by the block they lie inside. */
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
  doc: Y.Doc | null
  /** The local access check refused the page: ask again on the next retain. */
  deniedLocally: boolean
  /** The text and heading contents last read, by block id. */
  contents: Map<string, { revision: number; value: SectionContent | null }>
}

const replicas = new Map<DocumentId, Replica>()

// A page's state is replaced only when its status or blocks change; a change
// to its text alone is counted apart, so it wakes only what reads the text.
// Both are module state, created outside any effect, so every reader is told
// of each change wherever it first read them.
let sources = $state.raw<Record<DocumentId, ViewSourceState>>({})
let textRevisions = $state.raw<Record<DocumentId, number>>({})
// DR-0060: what lies inside each block of a page (a checklist's entries) is
// kept apart from its blocks, and replaced only when it changes, so a tick on
// the source page wakes only what reads that checklist's entries.
let insides = $state.raw<Record<DocumentId, BlocksInside>>({})

function setSource(pageId: DocumentId, next: ViewSourceState): void {
  sources = { ...untrack(() => sources), [pageId]: next }
}

/** Forget what lies inside the page's blocks: it shows none now. */
function clearInside(pageId: DocumentId): void {
  const current = untrack(() => insides)
  if (!(pageId in current)) return
  const next = { ...current }
  delete next[pageId]
  insides = next
}

/**
 * FR-SECTION-117: read what lies inside the page's blocks again. A list whose
 * blocks are all the same keeps its identity, and so does every block that
 * stayed the same, so what reads another checklist's entries, or an entry
 * that did not change, is not redrawn.
 */
function showInside(pageId: DocumentId, doc: Y.Doc): void {
  // DR-0068 5d-2: an entry's label is read through the core, which reads
  // none while it loads; read again once it is loaded, so a view of the
  // page's checklist does not stay without its labels until the next change.
  if (!isWasmLoaded()) {
    void initWasm().then(
      () => {
        if (replicas.get(pageId)?.doc === doc) showInside(pageId, doc)
      },
      () => undefined,
    )
  }
  const previous = untrack(() => insides)[pageId] ?? NOTHING_INSIDE
  const next: Record<string, readonly CoreBlock[]> = {}
  let changed = false
  for (const [parent, read] of shownBlocksInside(doc)) {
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

/**
 * DR-0067: a block of the source page as the open page reads its own
 * (`normalizePageBlock`): a value of another type reads as its zero value,
 * and a block of a type the app does not know is kept.
 */
function parseBlock(block: unknown): PageSectionEntry | null {
  return normalizePageBlock(block)
}

/**
 * DR-0031: a canvas lists what its block started with, as changed by the
 * entries of the page document. The open page does the same in
 * `pageSectionsState.pageSections`.
 */
function withCanvasOverlay(
  block: PageSectionEntry,
  overlay: CanvasOverlay | undefined,
): PageSectionEntry {
  if (block.type !== 'canvas' || !overlay) return block
  const objects = block.canvas?.objects ?? []
  return {
    ...block,
    canvas: {
      ...block.canvas,
      objects: canvasOrders(objects, overlay.orders).map(({ id }) => ({
        $ref: id,
      })),
      ...(overlay.height !== undefined ? { height: overlay.height } : {}),
    },
  }
}

function sourceBlocks(doc: Y.Doc): PageSectionEntry[] {
  const overlays = readCanvasOverlays(doc)
  // FR-SECTION-112: each shown block once.
  return shownPageBlocks(doc).flatMap((shown) => {
    const block = parseBlock(shown)
    return block ? [withCanvasOverlay(block, overlays[block.id])] : []
  })
}

function showReplica(pageId: DocumentId, doc: Y.Doc): void {
  const previous = untrack(() => sources[pageId])
  bumpText(pageId)
  showInside(pageId, doc)
  // Unchanged blocks keep their identity, so a change to one block does not
  // redraw what reads another, and a change to the text alone does not
  // redraw what only reads the blocks.
  const before = new Map(
    (previous?.blocks ?? []).map((block) => [block.id, block]),
  )
  const blocks = sourceBlocks(doc).map((block) => {
    const old = before.get(block.id)
    return old && sameValue(old, block) ? old : block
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

/** Apply what the stream delivered: the page's state or a change to it. */
function receive(pageId: DocumentId, replica: Replica, update: Uint8Array) {
  const first = replica.doc === null
  const doc = replica.doc ?? new Y.Doc()
  let changed = false
  const markChanged = () => {
    changed = true
  }
  doc.on('update', markChanged)
  try {
    Y.applyUpdate(doc, update, REMOTE_ORIGIN)
  } catch {
    if (first) {
      // Later frames are changes to a state this replica never got; stop
      // the stream rather than build a page from them.
      doc.destroy()
      close(replica)
      showError(pageId, NOT_LOADED)
    }
    return
  } finally {
    doc.off('update', markChanged)
  }
  replica.doc = doc
  if (first || changed) showReplica(pageId, doc)
}

/** Stop streaming the page and forget its replica. */
function close(replica: Replica): void {
  const socket = replica.socket
  replica.socket = null
  socket?.close()
  replica.doc?.destroy()
  replica.doc = null
  replica.contents.clear()
}

function open(pageId: DocumentId, replica: Replica): void {
  // FR-SECTION-081: a page the viewer cannot read is not asked for.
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
      // FR-SECTION-080: a view writes nothing to its source.
      canWrite: () => false,
      onInitial(state) {
        if (replica.socket === socket) receive(pageId, replica, state)
      },
      onUpdate(update) {
        if (replica.socket === socket) receive(pageId, replica, update)
      },
      // FR-SYNC-037: a rollback replaces the source instead of merging.
      onReset(state) {
        if (replica.socket !== socket) return
        replica.doc?.destroy()
        replica.doc = null
        receive(pageId, replica, state)
      },
      onError(message) {
        if (replica.socket !== socket) return
        // Only a denial or a missing page ends the stream; other errors are
        // about the shared connection, which recovers on its own.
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
    if (replica.socket !== socket || replica.doc) return
    // The stream stays open: a state that still arrives replaces this.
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

/**
 * Hold a live, read-only copy of a page. The first holder opens the page's
 * stream; the stream closes when every holder has called the function this
 * returns. Safe to call from an effect: it does not track what it reads.
 */
export function retainViewSource(pageId: DocumentId): () => void {
  return untrack(() => {
    let replica = replicas.get(pageId)
    if (!replica) {
      replica = {
        holders: 0,
        socket: null,
        doc: null,
        deniedLocally: false,
        contents: new Map(),
      }
      replicas.set(pageId, replica)
      open(pageId, replica)
    } else if (replica.deniedLocally) {
      // The page may have become known to be readable since.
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

/** The page's copy, or null while nothing holds it. Reactive. */
export function viewSourceState(pageId: DocumentId): ViewSourceState | null {
  return sources[pageId] ?? null
}

/** The block of the page with `blockId`, or null. Reactive. */
export function viewSourceBlock(
  pageId: DocumentId,
  blockId: string,
): PageSectionEntry | null {
  return (
    sources[pageId]?.blocks.find((block) => block.id === blockId) ?? null
  )
}

/**
 * FR-SECTION-117: the blocks inside block `blockId` of the page (a
 * checklist's entries), in order, each read whole with its fields: an
 * entry's `checked`, `label`, and `indent`, never the page one stored before
 * points at (FR-CHECK-092). Empty
 * while the page is not read or the block holds nothing. Reactive: it changes
 * when those blocks change on their page, and returns the same list for as
 * long as they stay the same.
 */
export function viewSourceBlocksInside(
  pageId: DocumentId,
  blockId: string,
): readonly CoreBlock[] {
  return insides[pageId]?.[blockId] ?? NO_BLOCKS
}

/**
 * The entry `entryId`'s rich-text label in `text:labels` on the viewed page
 * `pageId` (`<rich-text v="1">...`), or `undefined` when unavailable.
 */
export function viewSourceLabelRichText(
  pageId: DocumentId,
  entryId: string,
): string | undefined {
  const doc = replicas.get(pageId)?.doc
  return doc ? entryLabelRichText(doc, entryId) : undefined
}

/**
 * What the text or heading block `blockId` of the page holds now, read from
 * the page's text rather than its stale `page_blocks` value (DR-0019).
 * Reactive: it changes with the page's revision, and returns the same object
 * for as long as the block's content stays the same.
 */
export function viewSourceSectionContent(
  pageId: DocumentId,
  blockId: string,
): SectionContent | null {
  const source = sources[pageId]
  const revision = textRevisions[pageId] ?? 0
  if (source?.status !== 'ready') return null
  const replica = replicas.get(pageId)
  const doc = replica?.doc
  if (!replica || !doc) return null
  const cached = replica.contents.get(blockId)
  if (cached?.revision === revision) return cached.value
  const next = sectionContent(
    doc.getXmlFragment(richTextRoot(PAGE_BODY_ROOT)),
    blockId,
    source.blocks,
  )
  const value = cached && sameValue(cached.value, next) ? cached.value : next
  replica.contents.set(blockId, { revision, value })
  return value
}
