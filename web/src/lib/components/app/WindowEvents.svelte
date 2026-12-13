<script lang="ts">
  import { arrangeMoveOffset, arrangeSelectionOffset } from '@/lib/drag/arrange'
  import { isTextEntryTarget } from '@/lib/navigation/focusNavigation'
  import { handleTextSelectAll } from '@/lib/editor/selectAll'
  import {
    arrangeShortcutsBlocked,
    arrangeState,
    exitArrangeMode,
    moveArrangeSelection,
  } from '@/lib/app/page/arrange.svelte'
  import { checklistPasteState } from '@/lib/app/page/checklistPaste'
  import { checklistReorderState } from '@/lib/app/page/checklistReorder.svelte'
  import { connectionState } from '@/lib/app/core/connection.svelte'
  import {
    closeConfirm,
    closeContextMenu,
    dialogsState,
    emojiDrawer,
  } from '@/lib/app/core/dialogs.svelte'
  import { layoutState } from '@/lib/app/core/layout.svelte'
  import {
    handlePageHistoryShortcut,
    stepPageHistory,
  } from '@/lib/app/page/pageHistory'
  import { movePageSection } from '@/lib/app/page/pageSections.svelte'
  import { sectionCommandsState } from '@/lib/app/page/sectionCommands.svelte'
  import { closeSettings, settingsState } from '@/lib/app/workspace/settings.svelte'
  import { shareState } from '@/lib/app/workspace/share.svelte'
  import { endDrag } from '@/lib/app/workspace/sidebarDrag.svelte'
  import {
    clearSelection,
    handleSidebarKeydown,
    sidebarSelectionState,
  } from '@/lib/app/workspace/sidebarSelection.svelte'
  import {
    finishTableCellEdit,
    tableCellsState,
  } from '@/lib/app/page/tableCells.svelte'
  import {
    closeTableColumnEditor,
    closeTableColumnMenu,
    tableColumnsState,
  } from '@/lib/app/page/tableColumns.svelte'
  import { trashState } from '@/lib/app/workspace/trash.svelte'
  import { getViewChrome } from '@/lib/components/navigation/viewChrome.svelte'

  const viewChrome = getViewChrome()
</script>

<svelte:window
  ondragend={endDrag}
  onpointerdown={() => {
    layoutState.pointerGestureActive = true
  }}
  onpointerup={() => {
    layoutState.pointerGestureActive = false
  }}
  onpointercancel={() => {
    layoutState.pointerGestureActive = false
  }}
  onblur={() => {
    layoutState.pointerGestureActive = false
  }}
  onbeforeinput={() => {
    // Typing is a newer edit than a section command or a checklist paste.
    sectionCommandsState.pendingSectionCommandUndo = null
    checklistPasteState.pendingChecklistPasteUndo = null
    checklistReorderState.pendingChecklistIndentHistory = null
  }}
  onkeydowncapture={(event) => {
    if (event.defaultPrevented) return
    const pendingIndentHistory = checklistReorderState.pendingChecklistIndentHistory
    if (pendingIndentHistory) {
      const target = event.target
      // A pointer reorder can leave focus in the page text instead of a label.
      const insideLabel =
        target instanceof Element &&
        target.closest('.checklist .rich-text-content, [data-flow-editor]') !==
          null
      const key = event.key.toLowerCase()
      const undo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        key === 'z'
      const redo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        (key === 'y' || (key === 'z' && event.shiftKey))
      if (
        insideLabel &&
        ((undo && pendingIndentHistory === 'undo') ||
          (redo && pendingIndentHistory === 'redo'))
      ) {
        event.preventDefault()
        event.stopPropagation()
        checklistReorderState.pendingChecklistIndentHistory = undo ? 'redo' : 'undo'
        void stepPageHistory(undo ? 'undo' : 'redo')
        return
      }
      // Keys the editor handles itself, such as Enter, never reach
      // beforeinput, yet they are newer edits than the pending step.
      if (
        !undo &&
        !redo &&
        !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)
      ) {
        checklistReorderState.pendingChecklistIndentHistory = null
      }
    }
    if (!checklistPasteState.pendingChecklistPasteUndo) return
    const undoShortcut = (event.metaKey || event.ctrlKey) && !event.altKey &&
      !event.shiftKey && event.key.toLowerCase() === 'z'
    // Keys the editor handles itself never reach beforeinput, yet they are
    // newer edits than the pending paste or cut.
    if (
      !undoShortcut &&
      !(event.metaKey || event.ctrlKey) &&
      !['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)
    ) {
      checklistPasteState.pendingChecklistPasteUndo = null
      return
    }
    const target = event.target
    const insidePage = target instanceof Element &&
      (target === document.body || Boolean(target.closest('.page-selection-bridge'))) &&
      !target.closest('input, textarea')
    if (!undoShortcut || !insidePage) return
    event.preventDefault()
    event.stopPropagation()
    checklistPasteState.pendingChecklistPasteUndo()
  }}
  oncontextmenu={() => {
    if (dialogsState.contextMenu) closeContextMenu()
  }}
  onkeydown={(event) => {
    if (handlePageHistoryShortcut(event)) return
    if (sectionCommandsState.pendingSectionCommandUndo) {
      const commandUndo = sectionCommandsState.pendingSectionCommandUndo
      const undoShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === 'z'
      const target = event.target
      const typingField =
        target instanceof Element &&
        target.closest('input, textarea') !== null
      if (undoShortcut && !event.defaultPrevented && !typingField) {
        // A focused editor handles this itself so it can also restore the
        // command text. This path covers a command that moved focus to a new
        // section editor or removed the source section entirely.
        event.preventDefault()
        commandUndo()
        return
      }
    }
    if (
      event.key === 'Escape' &&
      arrangeState.pageReorderMode &&
      !arrangeShortcutsBlocked()
    ) {
      event.preventDefault()
      exitArrangeMode()
      return
    }
    handleSidebarKeydown(event)
    if (event.defaultPrevented) return
    handleTextSelectAll(event)
    if (event.defaultPrevented) return
    const selectionOffset = arrangeSelectionOffset(event)
    if (
      arrangeState.pageReorderMode &&
      !arrangeShortcutsBlocked() &&
      !isTextEntryTarget(event.target) &&
      selectionOffset !== null
    ) {
      event.preventDefault()
      moveArrangeSelection(selectionOffset)
      return
    }
    const arrangeOffset = arrangeMoveOffset(event)
    if (
      arrangeState.pageReorderMode &&
      arrangeState.arrangeActiveSection &&
      !arrangeShortcutsBlocked() &&
      !isTextEntryTarget(event.target) &&
      arrangeOffset !== null
    ) {
      event.preventDefault()
      void movePageSection(arrangeState.arrangeActiveSection, arrangeOffset)
      return
    }
    if (event.key === 'Escape' && !event.isComposing) {
      if (layoutState.mobileSidebarOpen) {
        layoutState.mobileSidebarOpen = false
        return
      }
      if (connectionState.connectionMenuOpen) {
        connectionState.connectionMenuOpen = false
        return
      }
      if (tableColumnsState.tableColumnMenu) {
        closeTableColumnMenu(true)
        return
      }
      if (tableColumnsState.tableColumnEditor) {
        closeTableColumnEditor()
        return
      }
      if (tableCellsState.tableCellEdit) {
        finishTableCellEdit(true)
        return
      }
      if (emojiDrawer.open) {
        event.preventDefault()
        emojiDrawer.close()
        return
      }
      if (dialogsState.confirmDialog) {
        closeConfirm()
        return
      }
      // The share dialog handles its own dismissal; Escape inside it must not
      // also clear the selection or collapse panels behind it.
      if (shareState.shareTarget) return
      // FR-NAV-024: unwind the topmost Escape-enabled back step (e.g. nested
      // Settings sub-views and dirty-state guards) before closing Settings.
      if (viewChrome?.handleEscape()) {
        return
      }
      if (settingsState.settingsOpen) {
        closeSettings()
        return
      }
      if (arrangeState.pageReorderMode && !arrangeShortcutsBlocked()) {
        exitArrangeMode()
        return
      }
      trashState.trashOpen = false
      dialogsState.contextMenu = null
      if (sidebarSelectionState.selectedPageIds.length > 0 || sidebarSelectionState.selectedFolderIds.length > 0) {
        clearSelection()
      }
    }
  }}
/>
