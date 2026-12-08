import {
  readBlock,
  readBlocksInside,
  readLabelRichText,
} from '@/lib/api/wasm'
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
import {
  type DocumentId,
  newSectionId,
  type SectionId,
} from '@/lib/models/ids'
import type {
  PageSectionEntry,
  ReferenceAnnotation,
} from '@/lib/models/types'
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
  // Also holds the undo of a cut that removed checklist entries or crossed
  // blocks: its parts live in different histories, so the next Ctrl+Z on the
  // page runs them together.
  pendingChecklistPasteUndo: (() => void) | null = null
}

export const checklistPasteState = new ChecklistPasteState()

/**
 * Recreate copied checklist entries after the row that received the paste.
 * Each copied label is a value: the new entry owns its label, and references
 * inside that label keep pointing at their original targets.
 */
export function pasteChecklistEntries(
  item: ChecklistItemState,
  entries: ChecklistClipboardEntry[],
  sectionId?: string,
): void {
  pasteChecklist(entries, { afterItem: item.targetId, sectionId })
}

/**
 * FR-CHECK-054, FR-CHECK-070: a checklist block made from the block menu or
 * a slash command. Its entries are blocks inside it, in the page (DR-0060),
 * so the block alone is the new checklist and nothing else is made. The
 * block starts with no entries, so its first entry can be typed at once
 * (FR-CHECK-026).
 */
export function newChecklistBlock(sectionId: SectionId): PageSectionEntry {
  return { id: sectionId, type: 'checklist' }
}

/**
 * The page block right after page block `id` as the page shows it now
 * (FR-SECTION-113): the first block when `id` is not a page block, and null
 * when `id` is the last.
 */
function pageBlockAfter(id: PageSectionKey): string | null {
  const sections = pageSectionsState.pageSections
  const at = sections.findIndex((section) => section.id === id)
  return sections[at + 1]?.id ?? null
}

/**
 * FR-CHECK-041, FR-CHECK-054, DR-0060: pasting copied checklist entries into
 * page text whose editor does not add blocks itself makes a new checklist
 * block right after block `sectionId`, holding new entry blocks
 * (`newChecklistEntryBlocks`) and no document, written with the page in one
 * update. One step of the page's history takes the block away with its
 * entries (FR-CHECK-011); redo puts them back as they were then.
 */
export function pasteChecklistSection(
  sectionId: PageSectionKey,
  entries: ChecklistClipboardEntry[],
): void {
  if (!requirePageWrite()) return
  if (!pageSectionsState.isTemplatePage) return
  const pageId = routingState.selectedId
  const block: PageSectionEntry = { id: newSectionId(), type: 'checklist' }
  let inside: NewPageBlock[] = clipboardEntryNewBlocks(
    entries,
    newSectionId,
    { normalize: true },
  ).map((entry) => ({ ...entry, parent: block.id }))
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

/**
 * Turn a checklist view into a checklist of this page holding copies of the
 * viewed checklist's entries (FR-CHECK-045, `unlinkEntryChecklist`). The
 * original and every other block that shows it stay untouched.
 */
export async function unlinkChecklistBlock(
  sectionId: PageSectionKey,
): Promise<void> {
  const section = findPageSection(sectionId)
  if (section?.type !== 'view' || !section.view) return
  // DR-0037: a view names a block of its page; copy that block's entries.
  const target = viewSourceBlock(section.view.$ref, section.view.block)
  if (target?.type !== 'checklist') return
  unlinkEntryChecklist(section, section.view.$ref, target.id)
}

/**
 * DR-0060, FR-CHECK-045, FR-SECTION-014: turn view `view` of the checklist
 * of entry blocks inside block `blockId` of page `pageId` into a checklist of
 * this page. In one update of this page the view's block becomes a
 * checklist block holding copies of the entries the view shows, under new
 * ids, with their labels, checked states, and indents. Reading the viewed page and writing this one is all it takes; the
 * viewed page is not written, and its grants are not copied. One step of the
 * page's history makes the block the view again; redo copies the entries as
 * they were when it was undone. A view on a canvas, which has no page block
 * to hold entries, is left as it is.
 */
function unlinkEntryChecklist(
  view: PageSectionEntry,
  pageId: DocumentId,
  blockId: string,
): void {
  if (pageSectionIndex(view.id) < 0) return
  if (!requirePageWrite()) return
  // An entry list not read yet would copy as an empty checklist.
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
  // DR-0037: entries are pasted into the checklist a block shows.
  if (!sectionId || !blockChecklistForSection(sectionId)) return
  pasteEntryBlocks(sectionId, entries, target.afterItem)
}

/**
 * DR-0060, FR-CHECK-043: paste copied entries into the checklist of entry
 * blocks block `sectionId` shows, after entry `afterItem` and the entries
 * indented under it: each a new entry block (`clipboardEntryBlocks`), all
 * written in one update of the page and no document made. The paste is one
 * step of the page's history: undo removes the pasted entries and nothing
 * else, redo puts them back as they were (FR-CHECK-011, FR-CHECK-069).
 */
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
  // A newer edit than a command or a paste waiting for its own undo.
  sectionCommandsState.pendingSectionCommandUndo = null
  checklistPasteState.pendingChecklistPasteUndo = null
  // The page is written at once; what returns only says whether it took it.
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

// A paste is a newer edit than a checklist paste or a cut before it.
export function watchClipboardPaste() {
  return onClipboardCommand((command) => {
    if (command === 'paste')
      checklistPasteState.pendingChecklistPasteUndo = null
  })
}
