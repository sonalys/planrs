import { readBlock, readBlocksInside, readLabelRichText } from '@/lib/api/wasm'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import {
  type ChecklistClipboardEntry,
  insertChecklistEntriesAfter,
  removeChecklistEntries,
} from '@/lib/editor/checklistClipboard'
import { clipboardEntryNewBlocks } from '@/lib/editor/entryLabelXml'
import { onClipboardCommand } from '@/lib/editor/clipboardCommands'
import type { ChecklistItemState } from '@/lib/models/page/checklist'
import { normalizeChecklistIndents } from '@/lib/models/page/checklistIndent'
import { checklistEntryAnnotation } from '@/lib/models/page/checklistView'
import { type DocumentId, newSectionId, type SectionId } from '@/lib/models/ids'
import type { PageSectionEntry, ReferenceAnnotation } from '@/lib/models/types'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import {
  blockChecklistForSection,
  rememberEntryBlock,
  updateBlockChecklistArray,
} from './blockChecklists.svelte'
import { showWarning } from '@/lib/app/core/notices.svelte'
import { writePageBlocks } from './pageDocument.svelte'
import { pushPageHistory } from './pageHistory'
import {
  findPageSection,
  isReadOnlyView,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
} from './pageSections.svelte'
import { routingState } from '@/lib/app/core/routing.svelte'
import {
  viewSourceBlock,
  viewSourceBlocksInside,
  viewSourceLabelRichText,
  viewSourceState,
} from './viewSources.svelte'
import { sectionCommandsState } from './sectionCommands.svelte'

class ChecklistPasteState {
  pendingChecklistPasteUndo: (() => void) | null = null
}

export const checklistPasteState = new ChecklistPasteState()

export function pasteChecklistEntries(
  item: ChecklistItemState,
  entries: ChecklistClipboardEntry[],
  sectionId?: string,
): void {
  pasteChecklist(entries, { afterItem: item.targetId, sectionId })
}

export function newChecklistBlock(sectionId: SectionId): PageSectionEntry {
  return { id: sectionId, type: 'checklist' }
}

function pageBlockAfter(id: PageSectionKey): string | null {
  const sections = pageSectionsState.pageSections
  const at = sections.findIndex((section) => section.id === id)
  return sections[at + 1]?.id ?? null
}

export function pasteChecklistSection(
  sectionId: PageSectionKey,
  entries: ChecklistClipboardEntry[],
): void {
  if (!requirePageWrite()) return
  if (!pageSectionsState.isTemplatePage) return
  const pageId = routingState.selectedId
  const block: PageSectionEntry = { id: newSectionId(), type: 'checklist' }
  let inside: NewPageBlock[] = clipboardEntryNewBlocks(entries, newSectionId, {
    normalize: true,
  }).map((entry) => ({ ...entry, parent: block.id }))
  if (inside.length === 0) return
  const add = () =>
    writePageBlocks((document, made) => {
      made(
        document.addBlocks(
          JSON.stringify([
            { block, before: pageBlockAfter(sectionId) },
            ...inside,
          ]),
        ),
      )
    })
  if (!add()) return
  pushPageHistory({
    undo: () => {
      if (routingState.selectedId !== pageId) return
      writePageBlocks((document, made) => {
        const held = readBlocksInside(document, block.id)
        if (held.length > 0) {
          inside = held.map(({ parent: _parent, ...entry }) => {
            const label = readLabelRichText(document, entry.id)
            return {
              block: entry,
              parent: block.id,
              ...(label === undefined ? {} : { label }),
            }
          })
        }
        made(document.removeBlockTrees(JSON.stringify([block.id])))
      })
    },
    redo: () => {
      if (routingState.selectedId !== pageId) return
      add()
    },
  })
}

export async function unlinkChecklistBlock(
  sectionId: PageSectionKey,
): Promise<void> {
  const section = findPageSection(sectionId)
  if (section?.type !== 'view' || !section.view) return
  const target = viewSourceBlock(section.view.$ref, section.view.block)
  if (target?.type !== 'checklist') return
  unlinkEntryChecklist(section, section.view.$ref, target.id)
}

function unlinkEntryChecklist(
  view: PageSectionEntry,
  pageId: DocumentId,
  blockId: string,
): void {
  if (pageSectionIndex(view.id) < 0) return
  if (!requirePageWrite()) return
  if (viewSourceState(pageId)?.status !== 'ready') {
    showWarning('This checklist has not loaded yet.')
    return
  }
  const unlinked: PageSectionEntry = { id: view.id, type: 'checklist' }
  let copies: NewPageBlock[] = viewSourceBlocksInside(pageId, blockId).map(
    ({ id: sourceId, parent: _parent, ...entry }) => {
      const label = viewSourceLabelRichText(pageId, sourceId)
      return {
        block: { ...entry, id: newSectionId() },
        parent: view.id,
        ...(label === undefined ? {} : { label }),
      }
    },
  )
  const unlink = () =>
    writePageBlocks((document, made) => {
      made(document.setBlock(JSON.stringify(unlinked)))
      made(document.addBlocks(JSON.stringify(copies)))
    })
  if (!unlink()) return
  pushPageHistory({
    undo: () => {
      writePageBlocks((document, made) => {
        if (readBlock(document, view.id)?.type !== 'checklist') return
        const held = readBlocksInside(document, view.id)
        copies = held.map(({ parent: _parent, ...entry }) => {
          const label = readLabelRichText(document, entry.id)
          return {
            block: entry,
            parent: view.id,
            ...(label === undefined ? {} : { label }),
          }
        })
        made(
          document.removeBlockTrees(
            JSON.stringify(held.map((entry) => entry.id)),
          ),
        )
        made(document.setBlock(JSON.stringify(view)))
      })
    },
    redo: () => {
      if (findPageSection(view.id)?.type === 'view') unlink()
    },
  })
}

function pasteChecklist(
  entries: ChecklistClipboardEntry[],
  target: { afterItem: DocumentId; sectionId?: string },
): void {
  if (!requirePageWrite()) return
  if (isReadOnlyView(target.sectionId)) return
  if (!pageSectionsState.isTemplatePage) return
  const sectionId = target.sectionId
  if (!sectionId || !blockChecklistForSection(sectionId)) return
  pasteEntryBlocks(sectionId, entries, target.afterItem)
}

function pasteEntryBlocks(
  sectionId: string,
  entries: ChecklistClipboardEntry[],
  afterItem: DocumentId,
): void {
  const prepared = clipboardEntryNewBlocks(entries, newSectionId)
  if (prepared.length === 0) return
  const blocks = prepared.map(({ block, label }) => {
    rememberEntryBlock(block, label)
    return block
  })
  const pasted = blocks.map(checklistEntryAnnotation)
  const ids: ReadonlySet<string> = new Set(blocks.map((block) => block.id))
  const place = (current: ReferenceAnnotation[]) =>
    normalizeChecklistIndents(
      insertChecklistEntriesAfter(current, afterItem, pasted),
    )
  const pageId = routingState.selectedId
  sectionCommandsState.pendingSectionCommandUndo = null
  checklistPasteState.pendingChecklistPasteUndo = null
  void updateBlockChecklistArray(sectionId, place).then((written) => {
    if (!written) return
    pushPageHistory({
      undo: async () => {
        if (routingState.selectedId !== pageId) return
        await updateBlockChecklistArray(sectionId, (current) =>
          removeChecklistEntries(current, ids),
        )
      },
      redo: async () => {
        if (routingState.selectedId !== pageId) return
        await updateBlockChecklistArray(sectionId, place)
      },
    })
  })
}
export function watchClipboardPaste() {
  return onClipboardCommand((command) => {
    if (command === 'paste')
      checklistPasteState.pendingChecklistPasteUndo = null
  })
}
