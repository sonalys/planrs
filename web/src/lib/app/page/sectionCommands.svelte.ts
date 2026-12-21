import { tick } from 'svelte'
import type { NewPageBlock } from '@/lib/collab/pageBlocks'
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
import {
  documentsState,
  touchSelectedDocument,
} from '@/lib/app/core/documents.svelte'
import { openBlobPicker } from './blobPicker.svelte'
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

function builtInBlock(
  type:
    | 'checklist'
    | 'table'
    | 'view'
    | 'canvas'
    | 'poll'
    | 'map'
    | 'math'
    | 'link'
    | 'embed'
    | 'comments'
    | 'recurring',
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
            const editBtn =
              host.querySelector<HTMLButtonElement>('.poll-icon-btn')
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
        await pollUntilFocused(() => {
          const surface = document.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(sectionId)}"] :is(.canvas-surface, .map-surface)`,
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
  if (type === 'link') {
    return {
      block: { id: sectionId, type: 'link' },
      settle: async () => {
        await pollUntilFocused(() => {
          const input = document.querySelector<HTMLInputElement>(
            `[data-page-section="${CSS.escape(sectionId)}"] input[name="linkUrl"]`,
          )
          if (!input) return false
          input.focus({ preventScroll: true })
          return true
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
  if (type === 'recurring') {
    return {
      block: { id: sectionId, type: 'recurring', recurring: {} },
      settle: async () => {
        let opened = false
        await pollUntilFocused(() => {
          const host = document.querySelector<HTMLElement>(
            `[data-page-section="${CSS.escape(sectionId)}"]`,
          )
          if (!host) return false
          const input = host.querySelector<HTMLInputElement>(
            '.recurring-form input[name="taskTitle"]',
          )
          if (input) {
            input.focus({ preventScroll: true })
            return true
          }
          if (!opened) {
            const addBtn = host.querySelector<HTMLButtonElement>(
              '.recurring-empty-add-btn, .recurring-ghost-add',
            )
            if (addBtn) {
              opened = true
              addBtn.click()
            }
          }
          return false
        })
      },
    }
  }
  if (type === 'canvas') {
    return {
      block: { id: sectionId, type },
      settle: async () => {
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
    const { columnId, rowId, inside } = newTableBlocks(sectionId)
    return {
      block: { id: sectionId, type },
      inside,
      settle: async () => {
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
    block: newChecklistBlock(sectionId),
    settle: async () => {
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

function openBlobPickerAfter(
  mode: 'image' | 'file',
  afterKey: PageSectionKey,
): void {
  openBlobPicker(mode, afterKey, false, null)
}

export function chooseNewSectionCommand(commandId: SectionCommandId): void {
  const afterKey = sectionCommandsState.newSectionAfterKey
  cancelNewSection()
  if (!afterKey) return
  if (commandId === 'image') {
    openBlobPickerAfter('image', afterKey)
    return
  }
  if (commandId === 'file') {
    openBlobPickerAfter('file', afterKey)
    return
  }
  void insertBuiltInBlockAfter(commandId, afterKey)
}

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
    openBlobPicker('image', sectionId, isRichTextEmpty(html), insert ?? null)
    return
  }
  if (command.type === 'file') {
    openBlobPicker('file', sectionId, isRichTextEmpty(html), insert ?? null)
    return
  }
  if (insert) {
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
  const restore = async (): Promise<void> => {
    if (restoring) return
    restoring = true
    try {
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
    const source = findPageSection(sectionId)
    if (source?.type === 'text') await removeSection(source)
  })()

  const undo = (): void => {
    if (sectionCommandsState.pendingSectionCommandUndo === undo) {
      sectionCommandsState.pendingSectionCommandUndo = null
    }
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
