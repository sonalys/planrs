import {
  readBlock,
  readBlocksInside,
  readLabelRichText,
  setBlockFields,
  type WasmCrdtDocument,
} from '@/lib/api/wasm'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import {
  checklistIndent,
  normalizeChecklistIndents,
} from '@/lib/models/page/checklistIndent'
import {
  checklistEntryAnnotation,
  checklistEntryItems,
} from '@/lib/models/page/checklistView'
import { type DocumentId, tryDocumentId } from '@/lib/models/ids'
import type {
  CoreBlock,
  PageSectionEntry,
  ReferenceAnnotation,
} from '@/lib/models/types'
import { canvasSectionEntry } from '@/lib/app/canvas/canvasSections.svelte'
import { documentSummary } from '@/lib/app/core/documents.svelte'
import {
  type PageBlocksWrite,
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { tableDataState } from './tableData.svelte'
import { viewSourceBlock, viewSourceBlocksInside } from './viewSources.svelte'

/*
 * DR-0060, DR-0068 package 6a-1b: every checklist holds its entries as
 * blocks of its page inside the checklist block (FR-CHECK-089). A list
 * document a checklist stored before names is not read (FR-CHECK-090).
 */

/**
 * DR-0060: a checklist whose entries are blocks inside a checklist block of
 * a page: a checklist block of the open page, a checklist object of one of
 * its canvases, or a view of a checklist block of another page.
 */
interface EntryChecklistSource {
  /** The page that holds the entries. */
  pageId: DocumentId
  /** The checklist block they lie inside. */
  blockId: string
  /** A view of another page's checklist, read-only (FR-CHECK-046). */
  view: boolean
  /**
   * FR-CANVAS-182: for a checklist object of a canvas of the open page, the
   * canvas block its checklist block lies inside. That block is written
   * with the object's first entry (FR-CANVAS-205).
   */
  container: string | null
}

function entryChecklistSource(
  section: PageSectionEntry | undefined,
): EntryChecklistSource | null {
  if (section?.type === 'checklist') {
    const canvas = canvasSectionEntry(section.id)
    if (canvas?.viewed) {
      // FR-CANVAS-141: a checklist object of a canvas that a view of this
      // page shows, read from the viewed page, read only.
      const view = pageSectionsState.pageSections.find(
        (entry) => entry.id === canvas.canvasId,
      )
      const pageId = view?.type === 'view' ? view.view?.$ref : undefined
      return pageId
        ? { pageId, blockId: section.id, view: true, container: null }
        : null
    }
    const pageId = routingState.selectedId
    if (!pageId) return null
    if (canvas) {
      // FR-CANVAS-206: an object of another page that this canvas links is
      // read from that page, read only, as a view reads it.
      const linked = linkedChecklistPage(section.id)
      if (linked) {
        return { pageId: linked, blockId: section.id, view: true, container: null }
      }
      return {
        pageId,
        blockId: section.id,
        view: false,
        container: canvas.canvasId,
      }
    }
    // FR-CHECK-090: a list document it names is not read.
    return { pageId, blockId: section.id, view: false, container: null }
  }
  if (section?.type === 'view' && !section.draft && section.view) {
    // FR-SECTION-117: a view of a checklist whose entries are blocks of its
    // page reads them from that page.
    const target = viewSourceBlock(section.view.$ref, section.view.block)
    if (target?.type !== 'checklist') return null
    return {
      pageId: section.view.$ref,
      blockId: target.id,
      view: true,
      container: null,
    }
  }
  return null
}

/**
 * FR-CANVAS-206: the page a checklist object listed by a canvas of the open
 * page belongs to, when that is another page: an object the canvas links
 * (one a pasted canvas shares with the page it came from) rather than one
 * made for it. Null for an object of this page, or one whose page is not
 * known yet.
 */
export function linkedChecklistPage(objectId: string): DocumentId | null {
  const selected = routingState.selectedId
  if (!selected) return null
  const id = objectId as DocumentId
  const parent =
    documentSummary(id)?.properties.parent ??
    tableDataState.tableDocValues[id]?.parent
  const page = typeof parent === 'string' ? tryDocumentId(parent) : null
  return page !== null && page !== selected ? page : null
}

/** The entries of `source`, in order, each read whole. */
function entryChecklistBlocks(
  source: EntryChecklistSource,
): readonly CoreBlock[] {
  return source.view
    ? viewSourceBlocksInside(source.pageId, source.blockId)
    : (pageDocumentState.snapshot.inside?.[source.blockId] ?? [])
}

const ENTRY_SECTION_PREFIX = 'entries:'

class EntryChecklistsState {
  /**
   * DR-0060: every checklist the page shows whose entries are blocks, by the
   * block that shows it, read from the page document (or, for a view, the
   * viewed page): what it shows is always what the page holds.
   */
  checklists = $derived.by(entryChecklists)
}

const entryChecklistsState = new EntryChecklistsState()

function entryChecklists(): Record<string, BlockChecklistState> {
  const checklists: Record<string, BlockChecklistState> = {}
  for (const section of pageSectionsState.pageAndCanvasSections) {
    const source = entryChecklistSource(section)
    if (!source) continue
    const blocks = entryChecklistBlocks(source)
    checklists[section.id] = {
      sourceId: source.pageId,
      section: `${ENTRY_SECTION_PREFIX}${section.id}`,
      sectionId: section.id,
      annotations: blocks.map(checklistEntryAnnotation),
      items: checklistEntryItems(section.id, blocks),
      entries: {
        blockId: source.blockId,
        view: source.view,
        container: source.container,
        blocks,
      },
    }
  }
  return checklists
}

/** The checklist of entry blocks block `sectionId` shows, if it shows one. */
function entryChecklistFor(sectionId: string): BlockChecklistState | null {
  return entryChecklistsState.checklists[sectionId] ?? null
}

interface BlockChecklistState {
  /** The page that holds the entries. */
  sourceId: DocumentId
  section: string
  sectionId: string
  /** The entries in order, each naming its block (`checklistEntryAnnotation`). */
  annotations: ReferenceAnnotation[]
  items: ChecklistItemState[]
  /** DR-0060: the entries are blocks inside block `blockId` of `sourceId`. */
  entries: {
    blockId: string
    view: boolean
    /** See `EntryChecklistSource.container`. */
    container: string | null
    blocks: readonly CoreBlock[]
  }
}

export function blockChecklistItems(sectionId: string): ChecklistItemState[] {
  return entryChecklistFor(sectionId)?.items ?? []
}

export function blockChecklistForSection(
  sectionId: string,
): BlockChecklistState | null {
  return entryChecklistFor(sectionId)
}

/** The checklist a page or canvas block shows whose rows hold row `key`. */
export function checklistShowingEntry(key: string): BlockChecklistState | null {
  for (const section of pageSectionsState.pageAndCanvasSections) {
    const state = blockChecklistForSection(section.id)
    if (state?.items.some((item) => item.key === key)) return state
  }
  return null
}

export function checklistListFor(sectionId?: string): ReferenceAnnotation[] {
  const block = sectionId ? blockChecklistForSection(sectionId) : null
  return block ? block.annotations : []
}

export async function setChecklistList(
  sectionId: string | undefined,
  next: ReferenceAnnotation[],
): Promise<boolean> {
  const entries = sectionId ? entryChecklistFor(sectionId) : null
  if (!entries) return false
  // Every write to a checklist's list goes through here or through the
  // paste/draft paths, so normalize once to keep removed parents from
  // leaving orphaned indents. DR-0060: what changed from the list on screen
  // is written to the entries it names, so a change someone else made
  // meanwhile stays.
  return writeEntryChecklist(
    entries,
    entries.annotations,
    normalizeChecklistIndents(next),
  ).sent
}

export async function updateBlockChecklistArray(
  sectionId: string,
  change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
): Promise<boolean> {
  return (await writeBlockChecklist(sectionId, change)) !== null
}

/**
 * DR-0060: change a checklist's list as one update of the page, stored or
 * rolled back with it. A change the core refused in part is told as
 * refused, so its writer says what was lost. Null when nothing was written.
 */
export async function writeBlockChecklist(
  sectionId: string,
  change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
  options: {
    /** Runs in the same step that shows the change, before any render. */
    applied?: (next: ReferenceAnnotation[]) => void
  } = {},
): Promise<{ outcome: Promise<'stored' | 'refused'> } | null> {
  const state = blockChecklistForSection(sectionId)
  if (!state) return null
  const next = change(state.annotations)
  const written = writeEntryChecklist(state, state.annotations, next)
  if (!written.sent) return null
  options.applied?.(next)
  return {
    outcome: Promise.resolve(written.refused === null ? 'stored' : 'refused'),
  }
}

/**
 * DR-0060: the last whole value this session knew of an entry block it made
 * or removed, by its id, so that adding it, and an undo or a redo that puts
 * it back, writes it as it was: its label, its checked state, and its
 * indent.
 */
const knownEntryBlocks = new Map<string, CoreBlock>()

/**
 * DR-0068 5d-1: the label in `text:labels` of an entry this session
 * removed, as its XML text form, so that the undo of the removal adds it
 * back with its formatting (FR-CHECK-080).
 */
const knownEntryLabels = new Map<string, string>()

/** Remember an entry block whole, and optionally its rich-text XML label, for the write that adds it (again). */
export function rememberEntryBlock(entry: CoreBlock, label?: string): void {
  const { parent: _parent, ...whole } = entry
  knownEntryBlocks.set(entry.id, whole)
  if (label !== undefined) knownEntryLabels.set(entry.id, label)
  else knownEntryLabels.delete(entry.id)
}

/** Remember the label of entry `id` of `document` before it is removed. */
function rememberEntryLabel(document: WasmCrdtDocument, id: string): void {
  const label = readLabelRichText(document, id)
  if (label === undefined) knownEntryLabels.delete(id)
  else knownEntryLabels.set(id, label)
}

/**
 * Of `values` in their order, the ones that already stand in increasing
 * order of `place`, as many as there can be: the entries a reorder leaves
 * where they are, so only the others are moved.
 */
function longestOrdered<T>(values: readonly T[], place: (value: T) => number): Set<T> {
  const tails: number[] = []
  const previous: number[] = []
  values.forEach((value, index) => {
    const at = place(value)
    let low = 0
    let high = tails.length
    while (low < high) {
      const middle = (low + high) >> 1
      if (place(values[tails[middle] as number] as T) < at) low = middle + 1
      else high = middle
    }
    previous[index] = low > 0 ? (tails[low - 1] as number) : -1
    tails[low] = index
  })
  const kept = new Set<T>()
  let index = tails.length > 0 ? (tails[tails.length - 1] as number) : -1
  while (index >= 0) {
    kept.add(values[index] as T)
    index = previous[index] as number
  }
  return kept
}

/**
 * DR-0060, FR-CHECK-067: write a change of an entry-block checklist's list
 * (`base`, the list on screen, made `wanted`) as changes of the entries it
 * names, in one update of the page: the entries it leaves out are removed
 * with their fields, the ones it adds are added whole where they go, the
 * ones whose order it changes are moved before the entry that follows them,
 * and the indents it changes are written as each entry's field. Nothing
 * else is written, so entries another person added, moved, ticked, or
 * relabelled meanwhile keep that change, and an entry another person
 * removed stays removed (FR-CHECK-068).
 */
function writeEntryChecklist(
  state: BlockChecklistState,
  base: readonly ReferenceAnnotation[],
  wanted: readonly ReferenceAnnotation[],
): PageBlocksWrite {
  const entries = state.entries
  if (!entries || entries.view) return { sent: false, refused: null }
  const parent = entries.blockId
  const container = entries.container
  return writePageBlocksOutcome((document, made) => {
    const current = new Map(
      readBlocksInside(document, parent).map((entry) => [entry.id, entry]),
    )
    const baseById = new Map(base.map((annotation) => [annotation.$ref as string, annotation]))
    const wantedIds = new Set(wanted.map((annotation) => annotation.$ref as string))
    const removed = [...baseById.keys()].filter(
      (id) => !wantedIds.has(id) && current.has(id),
    )
    for (const id of removed) {
      rememberEntryBlock(current.get(id) as CoreBlock)
      rememberEntryLabel(document, id)
    }
    if (removed.length > 0) made(document.removeBlockTrees(JSON.stringify(removed)))
    // The entries the change shows, in its order: kept, put back, or new.
    const shown: Array<{
      id: string
      indent: number
      add: CoreBlock | null
    }> = []
    const named = new Set<string>()
    for (const annotation of wanted) {
      const id = annotation.$ref as string
      if (named.has(id)) continue
      named.add(id)
      const indent = checklistIndent(annotation)
      if (current.has(id)) {
        shown.push({ id, indent, add: null })
        continue
      }
      // Shown when the change was made and gone now: removed meanwhile.
      if (baseById.has(id)) continue
      // Every writer that adds an entry remembers it first (a new entry, a
      // paste, the undo of a removal); an id this session never knew names
      // no entry, and nothing is added for it.
      const known = knownEntryBlocks.get(id)
      if (known) shown.push({ id, indent, add: known })
    }
    // What keeps its order stays; the rest of the entries already there goes
    // before the one that follows it, from the last entry up, so what
    // follows is already in its place. A run of entries that move together
    // (one with the ones indented under it) is one move.
    const basePlace = new Map(base.map((annotation, at) => [annotation.$ref as string, at]))
    const stays = longestOrdered(
      shown.filter((entry) => !entry.add && basePlace.has(entry.id)),
      (entry) => basePlace.get(entry.id) as number,
    )
    let following: string | null = null
    let moving: string[] = []
    let movingBefore: string | null = null
    const move = () => {
      if (moving.length === 0) return
      made(document.moveBlocks(JSON.stringify(moving), parent, movingBefore))
      moving = []
    }
    for (let at = shown.length - 1; at >= 0; at -= 1) {
      const entry = shown[at]
      if (!entry || entry.add) continue
      if (stays.has(entry)) {
        move()
      } else {
        if (moving.length === 0) movingBefore = following
        moving.unshift(entry.id)
      }
      following = entry.id
    }
    move()
    // FR-CHECK-076: every entry the change adds is added in one write, so
    // an automation that watches the checklist runs once for them. Each goes
    // before the entry that follows it, the last first, so that one is there
    // already.
    const adds: Array<{
      block: CoreBlock
      parent: string
      before: string | null
      label?: string
    }> = []
    for (let at = shown.length - 1; at >= 0; at -= 1) {
      const entry = shown[at]
      if (!entry?.add) continue
      const { indent: _indent, parent: _parent, ...whole } = entry.add
      // FR-CHECK-080: an entry put back takes its label as it was.
      const label = knownEntryLabels.get(entry.id)
      adds.push({
        block: entry.indent > 0 ? { ...whole, indent: entry.indent } : whole,
        parent,
        before: shown[at + 1]?.id ?? null,
        ...(label === undefined ? {} : { label }),
      })
    }
    // FR-CANVAS-182, FR-CANVAS-205: a canvas checklist object's checklist
    // block is written with its first entry, under the object's id, so two
    // first entries written at once make one block, which merges.
    if (
      adds.length > 0 &&
      container !== null &&
      readBlock(document, parent) === null
    ) {
      // FR-CANVAS-207: the canvas is gone from the page (removed meanwhile):
      // the entry is refused, and its writer told, instead of dropped.
      if (readBlock(document, container) === null) {
        throw new Error('The canvas of this checklist is no longer on the page')
      }
      adds.unshift({
        block: { id: parent, type: 'checklist' },
        parent: container,
        before: null,
      })
    }
    if (adds.length > 0) made(document.addBlocks(JSON.stringify(adds)))
    for (const entry of shown) {
      if (entry.add) continue
      const was = baseById.get(entry.id)
      if (was && checklistIndent(was) === entry.indent) continue
      made(
        setBlockFields(document, entry.id, {
          indent: entry.indent > 0 ? entry.indent : null,
        }),
      )
    }
  })
}

/**
 * DR-0060, FR-CHECK-067: change fields of the entry block `entryId` of the
 * open page (its `checked`, `label`, or `indent`) one by one, in one update
 * of the page; a change someone else makes to its other fields stays. An
 * entry that is gone is not written (FR-CHECK-068). True unless the change
 * was refused or the page cannot be written: fields that already hold these
 * values are written as they are, which is no failure.
 */
export function setChecklistEntryFields(
  entryId: string,
  fields: Readonly<Record<string, unknown>>,
): boolean {
  return (
    writePageBlocksOutcome((document, made) => {
      made(setBlockFields(document, entryId, fields))
    }).refused === null
  )
}
