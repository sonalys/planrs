import { tick } from 'svelte'
import { accessState, requirePageWrite } from './access.svelte'
import { cellSetupState, closeTableCellSetup } from './cellSetup.svelte'
import {
  checklistEntryEditorState,
  closeChecklistEntryEditor,
} from './checklistEntryEditor.svelte'
import { connectionState } from './connection.svelte'
import { dialogsState, emojiDrawer } from './dialogs.svelte'
import { layoutState } from './layout.svelte'
import {
  finishPropertyEdit,
  pagePropertiesState,
} from './pageProperties.svelte'
import {
  findPageSection,
  isPageSectionKey,
  pageSectionIndex,
  type PageSectionKey,
  pageSectionsState,
} from './pageSections.svelte'
import { routingState } from './routing.svelte'
import { endPageSectionDrag, sectionDragState } from './sectionDrag.svelte'
import { settingsState } from './settings.svelte'
import { finishTableCellEdit, tableCellsState } from './tableCells.svelte'
import {
  closeTableColumnEditor,
  tableColumnsState,
} from './tableColumns.svelte'
import { trashState } from './trash.svelte'
import { closeViewSourceEditor, viewSourceState } from './viewSource.svelte'

class ArrangeState {
  pageReorderMode = $state(false)
  arrangeActiveSection = $state<PageSectionKey | null>(null)
  arrangeSelection = $state<PageSectionKey[]>([])
  arrangeActiveEntry = $derived(
    this.arrangeActiveSection
      ? findPageSection(this.arrangeActiveSection)
      : null,
  )
}

export const arrangeState = new ArrangeState()

export function keepArrangeModeValid() {
  // Leave layout mode when the page can no longer be edited or has no
  // sections left to arrange, and keep the active target valid.
  if (!arrangeState.pageReorderMode) return
  if (
    !accessState.pageCanWrite ||
    pageSectionsState.pageSections.length === 0
  ) {
    arrangeState.pageReorderMode = false
    arrangeState.arrangeActiveSection = null
    return
  }
  if (
    !arrangeState.arrangeActiveSection ||
    !pageSectionsState.pageSections.some(
      (section) => section.id === arrangeState.arrangeActiveSection,
    )
  ) {
    arrangeState.arrangeActiveSection =
      pageSectionsState.pageSections[0]?.id ?? null
  }
}

export function togglePageReorderMode(): void {
  if (!requirePageWrite()) return
  if (arrangeState.pageReorderMode) {
    exitArrangeMode()
    return
  }
  // Arrange mode makes section content inert; close any open inline editor
  // first so it does not stay half-active underneath the layout mode.
  if (checklistEntryEditorState.checklistEntryEditor)
    closeChecklistEntryEditor()
  if (tableColumnsState.tableColumnEditor) closeTableColumnEditor()
  tableColumnsState.tableColumnMenu = null
  if (cellSetupState.tableCellSetup) closeTableCellSetup()
  if (tableCellsState.tableCellEdit) finishTableCellEdit(true)
  if (pagePropertiesState.editingProperty) finishPropertyEdit()
  closeViewSourceEditor(false)
  arrangeState.pageReorderMode = true
  arrangeState.arrangeActiveSection =
    routingState.focusedSectionKey &&
    isPageSectionKey(routingState.focusedSectionKey)
      ? routingState.focusedSectionKey
      : (pageSectionsState.pageSections[0]?.id ?? null)
  arrangeState.arrangeSelection = arrangeState.arrangeActiveSection
    ? [arrangeState.arrangeActiveSection]
    : []
}

export function exitArrangeMode(): void {
  if (!arrangeState.pageReorderMode) return
  arrangeState.pageReorderMode = false
  arrangeState.arrangeActiveSection = null
  arrangeState.arrangeSelection = []
  endPageSectionDrag()
}

export function noteArrangeTarget(target: EventTarget | null): void {
  if (!arrangeState.pageReorderMode) return
  if (!(target instanceof Element)) return
  const section = target.closest<HTMLElement>('[data-page-section]')
  const key = section?.dataset.pageSection
  if (key && isPageSectionKey(key)) arrangeState.arrangeActiveSection = key
}

function sectionKeyFromTarget(
  target: EventTarget | null,
): PageSectionKey | null {
  if (!(target instanceof Element)) return null
  const section = target.closest<HTMLElement>('[data-page-section]')
  const key = section?.dataset.pageSection
  return key && isPageSectionKey(key) ? key : null
}

export function setArrangeSelection(keys: PageSectionKey[]): void {
  const wanted = new Set(keys)
  arrangeState.arrangeSelection = pageSectionsState.pageSections
    .map((section) => section.id)
    .filter((id) => wanted.has(id))
}

function toggleArrangeSelection(key: PageSectionKey): void {
  if (!arrangeState.arrangeSelection.includes(key)) {
    setArrangeSelection([...arrangeState.arrangeSelection, key])
    return
  }
  const remaining = arrangeState.arrangeSelection.filter((id) => id !== key)
  setArrangeSelection(remaining.length > 0 ? remaining : [key])
}

function extendArrangeSelection(key: PageSectionKey): void {
  const anchor = arrangeState.arrangeActiveSection ?? key
  const anchorIndex = pageSectionIndex(anchor)
  const keyIndex = pageSectionIndex(key)
  if (anchorIndex < 0 || keyIndex < 0) {
    setArrangeSelection([key])
    return
  }
  const start = Math.min(anchorIndex, keyIndex)
  const end = Math.max(anchorIndex, keyIndex)
  setArrangeSelection(
    pageSectionsState.pageSections
      .slice(start, end + 1)
      .map((section) => section.id),
  )
}

let arrangeTapStart: {
  key: PageSectionKey
  x: number
  y: number
  time: number
} | null = null

let arrangeClickStart: {
  key: PageSectionKey
  x: number
  y: number
  wasSelected: boolean
} | null = null

export function handleArrangePointerDown(event: PointerEvent): void {
  if (!arrangeState.pageReorderMode) return
  const key = sectionKeyFromTarget(event.target)
  if (!key) return
  if (event.pointerType === 'touch') {
    const target = event.target
    const interactive =
      target instanceof Element &&
      target.closest(
        'button, a, input, textarea, select, [contenteditable="true"]',
      )
    arrangeTapStart = interactive
      ? null
      : {
          key,
          x: event.clientX,
          y: event.clientY,
          time: Date.now(),
        }
    arrangeState.arrangeActiveSection = key
    return
  }
  arrangeTapStart = null
  if (event.metaKey || event.ctrlKey) {
    arrangeClickStart = null
    toggleArrangeSelection(key)
  } else if (event.shiftKey) {
    arrangeClickStart = null
    extendArrangeSelection(key)
  } else {
    // A plain press keeps an existing multi-selection intact so the whole
    // group can be dragged. If the pointer comes up without moving, treat it
    // as a normal click and select just this section.
    const wasSelected = arrangeState.arrangeSelection.includes(key)
    arrangeClickStart = {
      key,
      x: event.clientX,
      y: event.clientY,
      wasSelected,
    }
    if (!wasSelected) setArrangeSelection([key])
  }
  arrangeState.arrangeActiveSection = key
}

export function handleArrangePointerUp(event: PointerEvent): void {
  const tap = arrangeTapStart
  const click = arrangeClickStart
  arrangeTapStart = null
  arrangeClickStart = null
  if (!arrangeState.pageReorderMode) return
  if (event.pointerType === 'touch') {
    if (!tap) return
    const dx = event.clientX - tap.x
    const dy = event.clientY - tap.y
    if (dx * dx + dy * dy > 64) return
    if (Date.now() - tap.time > 500) return
    toggleArrangeSelection(tap.key)
    arrangeState.arrangeActiveSection = tap.key
    return
  }
  if (!click || sectionDragState.pageSectionDrag) return
  const dx = event.clientX - click.x
  const dy = event.clientY - click.y
  if (dx * dx + dy * dy > 64) return
  if (click.wasSelected && arrangeState.arrangeSelection.length > 1) {
    setArrangeSelection([click.key])
  }
}

export function moveArrangeSelection(offset: -1 | 1): void {
  if (!arrangeState.pageReorderMode) return
  const index = arrangeState.arrangeActiveSection
    ? pageSectionIndex(arrangeState.arrangeActiveSection)
    : -1
  const nextIndex = Math.min(
    Math.max(index + offset, 0),
    Math.max(pageSectionsState.pageSections.length - 1, 0),
  )
  if (nextIndex === index) return
  const next = pageSectionsState.pageSections[nextIndex]
  if (!next) return
  arrangeState.arrangeActiveSection = next.id
  setArrangeSelection([next.id])
  void tick().then(() => {
    document
      .querySelector<HTMLElement>(
        `[data-page-block-handle="${CSS.escape(next.id)}"]`,
      )
      ?.focus({ preventScroll: true })
    document
      .querySelector<HTMLElement>(
        `[data-page-section="${CSS.escape(next.id)}"]`,
      )
      ?.scrollIntoView({ block: 'nearest' })
  })
}

export function arrangeShortcutsBlocked(): boolean {
  return Boolean(
    layoutState.mobileSidebarOpen ||
      connectionState.connectionMenuOpen ||
      dialogsState.contextMenu ||
      dialogsState.confirmDialog ||
      settingsState.settingsOpen ||
      trashState.trashOpen ||
      pagePropertiesState.editingProperty ||
      viewSourceState.viewSourceEditor ||
      checklistEntryEditorState.checklistEntryEditor ||
      tableColumnsState.tableColumnEditor ||
      cellSetupState.tableCellSetup ||
      tableCellsState.tableCellEdit ||
      emojiDrawer.open,
  )
}
