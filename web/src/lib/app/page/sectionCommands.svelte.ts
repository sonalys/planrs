import { tick } from 'svelte'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
import { pickImageFiles } from '@/lib/editor/imageFiles'
import { isRichTextEmpty } from '@/lib/editor/richText'
import { createDraft } from '@/lib/utils/draft.svelte'
import { newSectionId } from '@/lib/models/ids'
import { newPollChildBlocks } from '@/lib/models/page/poll'
import {
  filterSectionCommands,
  SECTION_COMMANDS,
  type SectionCommandId,
} from '@/lib/models/page/sectionCommands'
import { newTableBlocks } from '@/lib/models/page/tableView'
import type { PageSectionEntry } from '@/lib/models/types'
import {
  focusChecklistDraftLabel,
  focusTableCell,
} from '@/lib/navigation/focusNavigation'
import { requirePageWrite } from '@/lib/app/core/access.svelte'
import {
  beginChecklistDraft,
  checklistEntriesState,
} from './checklistEntries.svelte'
import { checklistPasteState, newChecklistBlock } from './checklistPaste'
import { documentsState, touchSelectedDocument } from '@/lib/app/core/documents.svelte'
import { pickAnyFiles, uploadFileBlocks } from './fileUpload.svelte'
import { pasteImageFiles } from './imageUpload.svelte'
import {
  addSectionAfter,
  findPageSection,
  forgetSectionState,
  insertPageSection,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
  removeSection,
} from './pageSections.svelte'
import { openViewSourceEditor, viewSourceState } from './viewSource.svelte'

class SectionCommandsState {
  newSectionAfterKey = $state<PageSectionKey | null>(null)
  newSectionDraft = createDraft('')
  newSectionMenuIndex = $state(0)
  // The block a slash command just inserted, while Ctrl+Z can still take the
  // command back. Typing or choosing another command clears it.
  pendingSectionCommandUndo: (() => void) | null = null
  editorSectionCommands = $derived(SECTION_COMMANDS)
}

export const sectionCommandsState = new SectionCommandsState()

function cancelNewSection(): void {
  sectionCommandsState.newSectionAfterKey = null
  sectionCommandsState.newSectionDraft.value = ''
  sectionCommandsState.newSectionMenuIndex = 0
}

export function availableNewSectionCommands() {
  const draft = sectionCommandsState.newSectionDraft.value.trim()
  if (!draft.startsWith('/')) return []
  const query = draft.slice(1).trim().toLowerCase()
  return filterSectionCommands(
    SECTION_COMMANDS.filter((command) => command.type !== 'format'),
    query,
  )
}

async function insertBuiltInBlockAfter(
  commandId: SectionCommandId,
  afterKey: PageSectionKey,
): Promise<void> {
  const command = SECTION_COMMANDS.find((entry) => entry.command === commandId)
  if (!command || command.type === 'format') return
  if (command.type === 'text') {
    await addSectionAfter(afterKey)
    return
  }
  if (command.type === 'image' || command.type === 'file') return
  const made = builtInBlock(command.type)
  // FR-SECTION-113, FR-TABLE-100: insert next to the anchor together with any
  // initial child blocks (table column + row) in one atomic update.
  const saved = await insertPageSection(
    pageSectionIndex(afterKey) >= 0
      ? { after: afterKey }
      : pageSectionsState.pageSections.length,
    made.block,
    made.inside,
  )
  if (saved) await made.settle()
}

async function pollUntilFocused(
  attempt: () => boolean,
  maxAttempts = 180,
): Promise<void> {
  let remaining = maxAttempts
  const step = () => {
    if (attempt()) return
    remaining -= 1
    if (remaining > 0) requestAnimationFrame(step)
  }
  await tick()
  requestAnimationFrame(step)
}

/**
 * A new built-in opaque block, and what the page does once it is on the page:
 * a view opens its source picker, and other blocks take focus cleanly
 * (FR-SECTION-024, FR-CHECK-026, DR-0099).
 */
function builtInBlock(
  type:
    | 'checklist'
    | 'table'
    | 'view'
    | 'canvas'
    | 'poll'
    | 'map'
    | 'math'
    | 'embed'
    | 'comments',
): {
  block: PageSectionEntry
  inside?: readonly NewPageBlock[]
  settle: () => Promise<void>
} {
  const sectionId = newSectionId()
  if (type === 'view') {
    return {
      block: { id: sectionId, type: 'view', draft: true },
      settle: async () => {
        viewSourceState.viewDraftSection = sectionId
        await tick()
        // Skip the extra click: open the source picker straight away.
        openViewSourceEditor(sectionId)
      },
    }
  }
  if (type === 'poll') {
    return {
      block: { id: sectionId, type: 'poll', poll: { question: '' } },
      inside: newPollChildBlocks(sectionId),
      settle: async () => {
        let opened = false
        await pollUntilFocused(() => {
          const host = document.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(sectionId)}"]`,
          )
          if (!host) return false
          const input = host.querySelector<HTMLInputElement>(
            '.poll-editor .poll-settings-form input[type="text"]',
          )
          if (input) {
            input.focus({ preventScroll: true })
            return true
          }
          if (!opened) {
            const editBtn = host.querySelector<HTMLButtonElement>('.poll-icon-btn')
            if (editBtn) {
              opened = true
              editBtn.click()
            }
          }
          return false
        })
      },
    }
  }
  if (type === 'map') {
    return {
      block: { id: sectionId, type: 'map' },
      settle: async () => {
        // FR-MAP-026: a newly inserted map block takes keyboard focus,
        // matching `/canvas` (FR-CANVAS-002).
        await pollUntilFocused(() => {
          const surface = document.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(sectionId)}"] .map-surface`,
          )
          if (!surface) return false
          surface.focus({ preventScroll: true })
          return true
        })
      },
    }
  }
  if (type === 'math') {
    return {
      block: { id: sectionId, type: 'math', math: { latex: '' } },
      settle: async () => {
        let opened = false
        await pollUntilFocused(() => {
          const host = document.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(sectionId)}"]`,
          )
          if (!host) return false
          const textarea = host.querySelector<HTMLTextAreaElement>(
            'textarea.math-textarea',
          )
          if (textarea) {
            textarea.focus({ preventScroll: true })
            return true
          }
          if (!opened) {
            const trigger = host.querySelector<HTMLButtonElement>(
              'button.math-empty-trigger',
            )
            if (trigger) {
              opened = true
              trigger.click()
            }
          }
          return false
        })
      },
    }
  }
  if (type === 'embed') {
    return {
      block: { id: sectionId, type: 'embed' },
      settle: async () => {
        await pollUntilFocused(() => {
          const input = document.querySelector<HTMLInputElement>(
            `[data-page-section="${CSS.escape(sectionId)}"] input[name="embedUrl"]`,
          )
          if (!input) return false
          input.focus({ preventScroll: true })
          return true
        })
      },
    }
  }
  if (type === 'comments') {
    return {
      block: { id: sectionId, type: 'comments', comments: {} },
      settle: async () => {
        await pollUntilFocused(() => {
          const input = document.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(sectionId)}"] .comments-composer :is(.rich-text-content, textarea)`,
          )
          if (!input) return false
          input.focus({ preventScroll: true })
          return true
        })
      },
    }
  }
  if (type === 'canvas') {
    return {
      block: { id: sectionId, type },
      settle: async () => {
        // FR-CANVAS-002: a new canvas takes the focus, so its shortcuts
        // work without a click and typing does not continue above it.
        let attempts = 180
        const focusSurface = () => {
          const surface = document.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(sectionId)}"] .canvas-surface`,
          )
          if (surface) {
            surface.focus({ preventScroll: true })
            return
          }
          attempts -= 1
          if (attempts > 0) requestAnimationFrame(focusSurface)
        }
        await tick()
        focusSurface()
      },
    }
  }
  if (type === 'table') {
    // FR-TABLE-100: a new table inserts the `table` block, its initial `Name`
    // string column, and its initial empty plain `row` block in one atomic
    // page update and one history step.
    const { columnId, rowId, inside } = newTableBlocks(sectionId)
    return {
      block: { id: sectionId, type },
      inside,
      settle: async () => {
        // FR-SECTION-024: a new table takes the caret, so typing does not
        // continue in the text above it. The cell mounts a moment after
        // the section.
        let attempts = 180
        const focusFirstCell = () => {
          if (focusTableCell(rowId, columnId, sectionId)) return
          attempts -= 1
          if (attempts > 0) requestAnimationFrame(focusFirstCell)
        }
        await tick()
        focusFirstCell()
      },
    }
  }
  return {
    // FR-CHECK-054: every new checklist block gets an empty list of its own.
    block: newChecklistBlock(sectionId),
    settle: async () => {
      // FR-CHECK-026, FR-SECTION-127: an empty checklist has no row to type
      // in, so wait until the checklist widget mounts (matching table and
      // canvas), open its first draft entry, and focus its label editor so
      // typing immediately enters the first item.
      let attempts = 180
      let opened = false
      const settleChecklist = () => {
        const host = document.querySelector<HTMLElement>(
          `[data-page-section="${CSS.escape(sectionId)}"] .checklist`,
        )
        if (host) {
          if (!opened) {
            opened = true
            if (
              checklistEntriesState.checklistDraft &&
              checklistEntriesState.checklistDraft.sectionId !== sectionId
            ) {
              checklistEntriesState.checklistDraft = null
            }
            beginChecklistDraft(null, sectionId)
          }
          const draft = checklistEntriesState.checklistDraft
          if (!draft || draft.sectionId !== sectionId) return
          if (focusChecklistDraftLabel(sectionId, draft.key)) return
        }
        attempts -= 1
        if (attempts > 0) requestAnimationFrame(settleChecklist)
      }
      await tick()
      settleChecklist()
    },
  }
}

/**
 * FR-IMAGE-001: open the file picker now, while the key press or click that
 * chose the command lets the page open it, and add the chosen images after
 * `afterKey` once they uploaded, all in one step to undo. This path has no
 * page editor to place them; an image not added is named in an error.
 */
function pickImagesAfter(afterKey: PageSectionKey): void {
  if (!requirePageWrite()) return
  pickImageFiles((files) => {
    pasteImageFiles(afterKey, files, false, null)
  })
}

/**
 * FR-FILE-001: open the file picker synchronously during the command's user
 * gesture and add the chosen file cards after `afterKey`.
 */
function pickFilesAfter(afterKey: PageSectionKey): void {
  if (!requirePageWrite()) return
  pickAnyFiles((files) => {
    uploadFileBlocks(afterKey, files, false, null)
  })
}

export function chooseNewSectionCommand(commandId: SectionCommandId): void {
  const afterKey = sectionCommandsState.newSectionAfterKey
  cancelNewSection()
  if (!afterKey) return
  if (commandId === 'image') {
    pickImagesAfter(afterKey)
    return
  }
  if (commandId === 'file') {
    pickFilesAfter(afterKey)
    return
  }
  void insertBuiltInBlockAfter(commandId, afterKey)
}

/**
 * Runs a slash command typed directly inside a text section. The editor has
 * already removed the `/query` text before calling this.
 */
export function applyTextSectionCommand(
  sectionId: PageSectionKey,
  commandId: SectionCommandId,
  html: string,
  insert?: (
    sections: PageSectionEntry[],
    replaceEmpty: boolean,
    inside?: readonly NewPageBlock[],
  ) => { replaced: boolean } | null,
): (() => void) | undefined {
  if (!requirePageWrite()) return
  checklistPasteState.pendingChecklistPasteUndo = null
  const command = SECTION_COMMANDS.find((entry) => entry.command === commandId)
  if (!command || command.type === 'text' || command.type === 'format') return
  if (command.type === 'image') {
    // FR-IMAGE-001: the picker opens within the command's key press or
    // click; the images go where the command was typed once they uploaded.
    // Cancelling the picker adds nothing.
    if (!insert) {
      pickImagesAfter(sectionId)
      return
    }
    const replaceEmpty = isRichTextEmpty(html)
    pickImageFiles((files) => {
      pasteImageFiles(sectionId, files, replaceEmpty, insert)
    })
    return
  }
  if (command.type === 'file') {
    // FR-FILE-001: open the file picker synchronously during the user gesture;
    // cancelling adds nothing.
    if (!insert) {
      pickFilesAfter(sectionId)
      return
    }
    const replaceEmpty = isRichTextEmpty(html)
    pickAnyFiles((files) => {
      uploadFileBlocks(sectionId, files, replaceEmpty, insert)
    })
    return
  }
  if (insert) {
    // FR-SECTION-075: the block goes where the command was typed, dividing
    // the text around it, as one step of the page editor's history. Undo
    // and redo are the editor's own, so nothing is handed back to take the
    // command back with.
    const made = builtInBlock(command.type)
    const source = findPageSection(sectionId)
    const placed = insert([made.block], isRichTextEmpty(html), made.inside)
    if (placed) {
      if (placed.replaced && source) forgetSectionState(source)
      touchSelectedDocument()
      void made.settle()
      return
    }
  }
  const pageId = documentsState.selectedDocument?.id ?? null
  const before = pageSectionsState.pageSections.map((section) => ({
    ...section,
  }))
  const beforeIds = new Set(before.map((section) => section.id))
  let createdIds: string[] = []
  let undone = false
  let settled = false
  let restoring = false

  // Take the command back: drop the section it inserted and reinstate any
  // section it replaced (the view command swaps a checklist out).
  const restore = async (): Promise<void> => {
    if (restoring) return
    restoring = true
    try {
      // Reinstate replaced or removed sections first. Removing a created
      // section while it is the page's only section would otherwise insert
      // an extra empty text section.
      for (const [index, section] of before.entries()) {
        if (findPageSection(section.id)) continue
        await insertPageSection(
          Math.min(index, pageSectionsState.pageSections.length),
          section,
        )
      }
      for (const section of [...pageSectionsState.pageSections]) {
        if (!createdIds.includes(section.id)) continue
        await removeSection(section)
      }
      pageSectionsState.flowRevision += 1
    } finally {
      restoring = false
    }
  }

  const work = (async () => {
    await insertBuiltInBlockAfter(commandId, sectionId)
    if (undone) return
    createdIds = pageSectionsState.pageSections
      .filter((section) => !beforeIds.has(section.id))
      .map((section) => section.id)
    if (createdIds.length === 0 || !isRichTextEmpty(html)) return
    // The source text held only the command; drop it so the page does not
    // keep an empty text block above the inserted section.
    const source = findPageSection(sectionId)
    if (source?.type === 'text') await removeSection(source)
  })()

  const undo = (): void => {
    if (sectionCommandsState.pendingSectionCommandUndo === undo) {
      sectionCommandsState.pendingSectionCommandUndo = null
    }
    // Never take a command back on a page the user has since left.
    if ((documentsState.selectedDocument?.id ?? null) !== pageId) return
    undone = true
    if (settled) void restore()
  }

  const settle = (): void => {
    settled = true
    if (undone) void restore()
  }
  void work.then(settle, settle)
  sectionCommandsState.pendingSectionCommandUndo = undo
  return undo
}

export async function commitNewSection(): Promise<void> {
  const afterKey = sectionCommandsState.newSectionAfterKey
  if (!afterKey) return
  const draft = sectionCommandsState.newSectionDraft.value.trim()
  if (draft === '' || draft.startsWith('/')) {
    cancelNewSection()
    return
  }
  cancelNewSection()
  await addSectionAfter(afterKey, draft)
}

export function handleNewSectionKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    cancelNewSection()
    return
  }
  const commands = availableNewSectionCommands()
  if (sectionCommandsState.newSectionDraft.value.trim().startsWith('/')) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (commands.length === 0) return
      const offset = event.key === 'ArrowDown' ? 1 : -1
      sectionCommandsState.newSectionMenuIndex =
        (sectionCommandsState.newSectionMenuIndex + offset + commands.length) %
        commands.length
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
      const command =
        commands[sectionCommandsState.newSectionMenuIndex] ?? commands[0]
      if (command) chooseNewSectionCommand(command.command)
      return
    }
  } else if (event.key === 'Enter') {
    event.preventDefault()
    void commitNewSection()
  }
}
