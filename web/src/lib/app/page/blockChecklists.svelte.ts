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
import type { DocumentId } from '@/lib/models/ids'
import type {
  CoreBlock,
  PageSectionEntry,
  ReferenceAnnotation,
} from '@/lib/models/types'
import { canvasSectionEntry } from '@/lib/app/canvas/canvasSections.svelte'
import {
  type PageBlocksWrite,
  pageDocumentState,
  writePageBlocksOutcome,
} from './pageDocument.svelte'
import { pageSectionsState } from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import { viewSourceBlock, viewSourceBlocksInside } from './viewSources.svelte'

interface EntryChecklistSource {
  pageId: DocumentId

  blockId: string

  view: boolean

  container: string | null
}

function entryChecklistSource(
  section: PageSectionEntry | undefined,
): EntryChecklistSource | null {
  if (section?.type === 'checklist') {
    const canvas = canvasSectionEntry(section.id)
    if (canvas?.viewed) {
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
      return {
        pageId,
        blockId: section.id,
        view: false,
        container: canvas.canvasId,
      }
    }
    return { pageId, blockId: section.id, view: false, container: null }
  }
  if (section?.type === 'view' && !section.draft && section.view) {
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

function entryChecklistBlocks(
  source: EntryChecklistSource,
): readonly CoreBlock[] {
  return source.view
    ? viewSourceBlocksInside(source.pageId, source.blockId)
    : (pageDocumentState.snapshot.inside?.[source.blockId] ?? [])
}

const ENTRY_SECTION_PREFIX = 'entries:'

class EntryChecklistsState {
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

function entryChecklistFor(sectionId: string): BlockChecklistState | null {
  return entryChecklistsState.checklists[sectionId] ?? null
}

interface BlockChecklistState {
  sourceId: DocumentId
  section: string
  sectionId: string

  annotations: ReferenceAnnotation[]
  items: ChecklistItemState[]

  entries: {
    blockId: string
    view: boolean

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

export async function writeBlockChecklist(
  sectionId: string,
  change: (current: ReferenceAnnotation[]) => ReferenceAnnotation[],
  options: {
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

const knownEntryBlocks = new Map<string, CoreBlock>()

const knownEntryLabels = new Map<string, string>()

export function rememberEntryBlock(entry: CoreBlock, label?: string): void {
  const { parent: _parent, ...whole } = entry
  knownEntryBlocks.set(entry.id, whole)
  if (label !== undefined) knownEntryLabels.set(entry.id, label)
  else knownEntryLabels.delete(entry.id)
}

function rememberEntryLabel(document: WasmCrdtDocument, id: string): void {
  const label = readLabelRichText(document, id)
  if (label === undefined) knownEntryLabels.delete(id)
  else knownEntryLabels.set(id, label)
}

function longestOrdered<T>(
  values: readonly T[],
  place: (value: T) => number,
): Set<T> {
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
    const baseById = new Map(
      base.map((annotation) => [annotation.$ref as string, annotation]),
    )
    const wantedIds = new Set(
      wanted.map((annotation) => annotation.$ref as string),
    )
    const removed = [...baseById.keys()].filter(
      (id) => !wantedIds.has(id) && current.has(id),
    )
    for (const id of removed) {
      rememberEntryBlock(current.get(id) as CoreBlock)
      rememberEntryLabel(document, id)
    }
    if (removed.length > 0)
      made(document.removeBlockTrees(JSON.stringify(removed)))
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
      if (baseById.has(id)) continue
      const known = knownEntryBlocks.get(id)
      if (known) shown.push({ id, indent, add: known })
    }
    const basePlace = new Map(
      base.map((annotation, at) => [annotation.$ref as string, at]),
    )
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
      const label = knownEntryLabels.get(entry.id)
      adds.push({
        block: entry.indent > 0 ? { ...whole, indent: entry.indent } : whole,
        parent,
        before: shown[at + 1]?.id ?? null,
        ...(label === undefined ? {} : { label }),
      })
    }
    if (
      adds.length > 0 &&
      container !== null &&
      readBlock(document, parent) === null
    ) {
      if (readBlock(document, container) === null) {
        throw new Error('The canvas of this checklist is no longer on the page')
      }
      throw new Error('This checklist is no longer on the canvas')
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
