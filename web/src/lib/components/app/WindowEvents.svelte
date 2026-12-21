<script lang="ts">
  import {
    arrangeMoveOffset,
    arrangeSelectionOffset,
  } from "@/lib/drag/arrange";
  import { isTextEntryTarget } from "@/lib/navigation/focusNavigation";
  import { handleTextSelectAll } from "@/lib/editor/selectAll";
  import {
    arrangeShortcutsBlocked,
    arrangeState,
    exitArrangeMode,
    moveArrangeSelection,
  } from "@/lib/app/page/arrange.svelte";
  import { authState } from "@/lib/app/core/auth.svelte";
  import { checklistPasteState } from "@/lib/app/page/checklistPaste";
  import { checklistReorderState } from "@/lib/app/page/checklistReorder.svelte";
  import { connectionState } from "@/lib/app/core/connection.svelte";
  import {
    closeConfirm,
    closeContextMenu,
    dialogsState,
    emojiDrawer,
  } from "@/lib/app/core/dialogs.svelte";
  import {
    handleWindowResize,
    layoutState,
    setMobileSidebarOpen,
  } from "@/lib/app/core/layout.svelte";
  import {
    handlePageHistoryShortcut,
    stepPageHistory,
  } from "@/lib/app/page/pageHistory";
  import { movePageSection } from "@/lib/app/page/pageSections.svelte";
  import { sectionCommandsState } from "@/lib/app/page/sectionCommands.svelte";
  import {
    closeSettings,
    settingsState,
  } from "@/lib/app/workspace/settings.svelte";
  import {
    closeGlobalSearch,
    globalSearchState,
    openGlobalSearch,
  } from "@/lib/app/workspace/globalSearch.svelte";
  import { shareState } from "@/lib/app/workspace/share.svelte";
  import { endDrag } from "@/lib/app/workspace/sidebarDrag.svelte";
  import {
    clearSelection,
    handleSidebarKeydown,
    sidebarSelectionState,
  } from "@/lib/app/workspace/sidebarSelection.svelte";
  import {
    finishTableCellEdit,
    tableCellsState,
  } from "@/lib/app/page/tableCells.svelte";
  import {
    closeTableColumnEditor,
    closeTableColumnMenu,
    tableColumnsState,
  } from "@/lib/app/page/tableColumns.svelte";
  import {
    closeTableRowMenu,
    tableRowsState,
  } from "@/lib/app/page/tableRows.svelte";
  import { getViewChrome } from "@/lib/components/navigation/viewChrome.svelte";

  const viewChrome = getViewChrome();

  $effect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const query = window.matchMedia("(max-width: 860px)");
    const onMediaChange = (event: MediaQueryListEvent) => {
      if (!event.matches && layoutState.mobileSidebarOpen) {
        setMobileSidebarOpen(false);
      }
    };
    query.addEventListener("change", onMediaChange);
    return () => {
      query.removeEventListener("change", onMediaChange);
    };
  });
</script>

<svelte:window
  onresize={handleWindowResize}
  ondragend={endDrag}
  onpointerdown={() => {
    layoutState.pointerGestureActive = true;
  }}
  onpointerup={() => {
    layoutState.pointerGestureActive = false;
  }}
  onpointercancel={() => {
    layoutState.pointerGestureActive = false;
  }}
  onblur={() => {
    layoutState.pointerGestureActive = false;
  }}
  onbeforeinput={() => {
    sectionCommandsState.pendingSectionCommandUndo = null;
    checklistPasteState.pendingChecklistPasteUndo = null;
    checklistReorderState.pendingChecklistIndentHistory = null;
  }}
  onkeydowncapture={(event) => {
    if (event.defaultPrevented) return;
    const pendingIndentHistory =
      checklistReorderState.pendingChecklistIndentHistory;
    if (pendingIndentHistory) {
      const target = event.target;
      const insideLabel =
        target instanceof Element &&
        target.closest(".checklist .rich-text-content, [data-flow-editor]") !==
          null;
      const key = event.key.toLowerCase();
      const undo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        key === "z";
      const redo =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        (key === "y" || (key === "z" && event.shiftKey));
      if (
        insideLabel &&
        ((undo && pendingIndentHistory === "undo") ||
          (redo && pendingIndentHistory === "redo"))
      ) {
        event.preventDefault();
        event.stopPropagation();
        checklistReorderState.pendingChecklistIndentHistory = undo
          ? "redo"
          : "undo";
        void stepPageHistory(undo ? "undo" : "redo");
        return;
      }
      if (
        !undo &&
        !redo &&
        !["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)
      ) {
        checklistReorderState.pendingChecklistIndentHistory = null;
      }
    }
    if (!checklistPasteState.pendingChecklistPasteUndo) return;
    const undoShortcut =
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "z";
    if (
      !undoShortcut &&
      !(event.metaKey || event.ctrlKey) &&
      !["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)
    ) {
      checklistPasteState.pendingChecklistPasteUndo = null;
      return;
    }
    const target = event.target;
    const insidePage =
      target instanceof Element &&
      (target === document.body ||
        Boolean(target.closest(".page-selection-bridge"))) &&
      !target.closest("input, textarea");
    if (!undoShortcut || !insidePage) return;
    event.preventDefault();
    event.stopPropagation();
    checklistPasteState.pendingChecklistPasteUndo();
  }}
  oncontextmenu={() => {
    if (dialogsState.contextMenu) closeContextMenu();
  }}
  onkeydown={(event) => {
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "k" &&
      !event.defaultPrevented &&
      !authState.authMode &&
      (authState.session !== null || authState.publicMode)
    ) {
      if (globalSearchState.open) {
        event.preventDefault();
        closeGlobalSearch();
        return;
      }
      if (!document.querySelector("dialog[open]")) {
        event.preventDefault();
        openGlobalSearch();
        return;
      }
    }
    if (handlePageHistoryShortcut(event)) return;
    if (sectionCommandsState.pendingSectionCommandUndo) {
      const commandUndo = sectionCommandsState.pendingSectionCommandUndo;
      const undoShortcut =
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "z";
      const target = event.target;
      const typingField =
        target instanceof Element && target.closest("input, textarea") !== null;
      if (undoShortcut && !event.defaultPrevented && !typingField) {
        event.preventDefault();
        commandUndo();
        return;
      }
    }
    if (
      event.key === "Escape" &&
      arrangeState.pageReorderMode &&
      !arrangeShortcutsBlocked()
    ) {
      event.preventDefault();
      exitArrangeMode();
      return;
    }
    handleSidebarKeydown(event);
    if (event.defaultPrevented) return;
    handleTextSelectAll(event);
    if (event.defaultPrevented) return;
    const selectionOffset = arrangeSelectionOffset(event);
    if (
      arrangeState.pageReorderMode &&
      !arrangeShortcutsBlocked() &&
      !isTextEntryTarget(event.target) &&
      selectionOffset !== null
    ) {
      event.preventDefault();
      moveArrangeSelection(selectionOffset);
      return;
    }
    const arrangeOffset = arrangeMoveOffset(event);
    if (
      arrangeState.pageReorderMode &&
      arrangeState.arrangeActiveSection &&
      !arrangeShortcutsBlocked() &&
      !isTextEntryTarget(event.target) &&
      arrangeOffset !== null
    ) {
      event.preventDefault();
      void movePageSection(arrangeState.arrangeActiveSection, arrangeOffset);
      return;
    }
    if (event.key === "Escape" && !event.isComposing) {
      if (layoutState.mobileSidebarOpen) {
        setMobileSidebarOpen(false);
        return;
      }
      if (connectionState.connectionMenuOpen) {
        connectionState.connectionMenuOpen = false;
        return;
      }
      if (tableRowsState.tableRowMenu) {
        closeTableRowMenu(true);
        return;
      }
      if (tableColumnsState.tableColumnMenu) {
        closeTableColumnMenu(true);
        return;
      }
      if (tableColumnsState.tableColumnEditor) {
        closeTableColumnEditor();
        return;
      }
      if (tableCellsState.tableCellEdit) {
        finishTableCellEdit(true);
        return;
      }
      if (emojiDrawer.open) {
        event.preventDefault();
        emojiDrawer.close();
        return;
      }
      if (dialogsState.confirmDialog) {
        closeConfirm();
        return;
      }
      if (globalSearchState.open) return;
      if (shareState.shareTarget) return;
      if (viewChrome?.handleEscape()) {
        return;
      }
      if (settingsState.settingsOpen) {
        closeSettings();
        return;
      }
      if (arrangeState.pageReorderMode && !arrangeShortcutsBlocked()) {
        exitArrangeMode();
        return;
      }
      dialogsState.contextMenu = null;
      if (
        sidebarSelectionState.selectedPageIds.length > 0 ||
        sidebarSelectionState.selectedFolderIds.length > 0
      ) {
        clearSelection();
      }
    }
  }}
/>
