import { errorText } from '@/lib/api/wasm'
import { readCanvasValue } from '@/lib/models/canvas/canvas'
import {
  CANVAS_BLOCK_PROPERTY,
  type CanvasBlockValue,
  isCanvasObjectBlock,
  readCanvasBlock,
} from '@/lib/models/canvas/canvasBlock'
import type { CanvasObjectId, SectionId } from '@/lib/models/ids'
import type { PageSectionEntry } from '@/lib/models/types'
import { sameValue } from '@/lib/utils/equality'
import { canvasBlockObjects, saveCanvasBlock } from './canvas.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'
import { pageSectionsState } from '@/lib/app/page/pageSections.svelte'
import {
  viewSourceBlock,
  viewSourceBlocksInside,
} from '@/lib/app/page/viewSources.svelte'

export interface CanvasSectionEntry {
  section: PageSectionEntry

  canvasId: string
  objectId: CanvasObjectId
  block: CanvasBlockValue

  viewed: boolean
}

export function canvasVirtualSection(
  objectId: CanvasObjectId,
  block: CanvasBlockValue,
): PageSectionEntry | null {
  const id = objectId as string as SectionId
  switch (block.type) {
    case 'table':
      return { id, type: 'table' }
    case 'checklist':
      return { id, type: 'checklist' }
    case 'view':
      return block.view ? { id, type: 'view', view: block.view } : null
    default:
      return null
  }
}

function canvasBlockOfSection(
  section: PageSectionEntry,
): CanvasBlockValue | null {
  switch (section.type) {
    case 'table':
      return { type: 'table' }
    case 'checklist':
      return { type: 'checklist' }
    case 'view':
      return { type: 'view', view: section.view ?? null }
    default:
      return null
  }
}

class CanvasSectionsState {
  #last: CanvasSectionEntry[] = []

  entries = $derived.by(() => {
    const previous = new Map(
      this.#last.map((entry) => [entry.objectId as string, entry]),
    )
    const entries: CanvasSectionEntry[] = []
    const seen = new Set<string>()
    const pageCanvases = new Set(
      pageSectionsState.pageSections
        .filter(
          (section) => section.type === 'canvas' || section.type === 'map',
        )
        .map((section) => section.id as string),
    )
    const add = (
      canvasId: string,
      objectId: CanvasObjectId,
      block: CanvasBlockValue,
    ) => {
      if (seen.has(objectId)) return
      const viewed = !pageCanvases.has(canvasId)
      const earlier = previous.get(objectId)
      if (
        earlier &&
        earlier.canvasId === canvasId &&
        earlier.viewed === viewed &&
        sameValue(earlier.block, block)
      ) {
        seen.add(objectId)
        entries.push(earlier)
        return
      }
      const section = canvasVirtualSection(objectId, block)
      if (!section) return
      seen.add(objectId)
      entries.push({ section, canvasId, objectId, block, viewed })
    }
    for (const { sectionId, objectId, block } of canvasBlockObjects()) {
      add(sectionId, objectId, block)
    }
    for (const section of pageSectionsState.pageSections) {
      if (section.type !== 'view' || section.draft || !section.view) continue
      const canvas = viewSourceBlock(section.view.$ref, section.view.block)
      if (canvas?.type !== 'canvas' && canvas?.type !== 'map') continue
      for (const child of viewSourceBlocksInside(
        section.view.$ref,
        canvas.id,
      )) {
        if (!isCanvasObjectBlock(child)) continue
        if (readCanvasValue('shape', child.shape) !== 'block') continue
        const block = readCanvasBlock(child[CANVAS_BLOCK_PROPERTY])
        if (block) add(section.id, child.id as CanvasObjectId, block)
      }
    }
    const last = this.#last
    if (
      entries.length === last.length &&
      entries.every((entry, index) => entry === last[index])
    ) {
      return last
    }
    this.#last = entries
    return entries
  })
  sections = $derived(this.entries.map((entry) => entry.section))
  byId = $derived(
    new Map(this.entries.map((entry) => [entry.objectId as string, entry])),
  )
}

export const canvasSectionsState = new CanvasSectionsState()

export function canvasVirtualSections(): PageSectionEntry[] {
  return canvasSectionsState.sections
}

export function canvasSectionEntry(
  id: string | null | undefined,
): CanvasSectionEntry | null {
  if (!id) return null
  return canvasSectionsState.byId.get(id) ?? null
}

export function isCanvasSection(id: string | null | undefined): boolean {
  return canvasSectionEntry(id) !== null
}

export async function saveCanvasSection(
  section: PageSectionEntry,
): Promise<boolean> {
  const entry = canvasSectionEntry(section.id)
  if (!entry || entry.viewed) return false
  const value = canvasBlockOfSection(section)
  if (!value) return false
  if (sameValue(value, entry.block)) return true
  try {
    return await saveCanvasBlock(entry.objectId, value)
  } catch (error) {
    noticesState.editorError = errorText(error)
    return false
  }
}
