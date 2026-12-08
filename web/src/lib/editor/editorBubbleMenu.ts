import type { Editor } from '@tiptap/core'
import { BubbleMenuPlugin } from '@tiptap/extension-bubble-menu'
import type { EditorState } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import {
  inlineTextSelection,
  ownsDOMPosition,
  rangePositions,
} from './flowSync'
import {
  type RichTextBubbleMenuController,
  registerRichTextBubbleMenu,
  showExclusiveRichTextBubbleMenu,
} from './richTextBubbleMenus'
import { selectionLineBounds } from './richTextSelection'

const BUBBLE_MENU_KEY = 'richTextBubbleMenu'

export interface EditorBubbleMenuHost {
  getEditor: () => Editor | null
  getToolbarElement: () => HTMLDivElement | null
  isLocked: () => boolean
  isCompactOrInline: () => boolean
  isToolbarRequested: () => boolean
  activateToolbarSync: () => void
  releaseToolbar: () => void
  isAnyPopoverOpen: () => boolean
  isAnyPickerOpen: () => boolean
  isBoundUnitRemoved: () => boolean
  bumpRevision: () => void
}

export interface EditorBubbleMenuController {
  isPointerOrShiftDown: () => boolean
  isAttached: () => boolean
  scheduleRevisionBump: () => void
  scheduleToolbarRelease: () => void
  selectToolbarEditorRange: () => void
  handleLazyBubblePointerDown: (event: PointerEvent) => void
  showBubbleForAnchor: () => void
  attachBubbleMenu: (element: HTMLDivElement) => () => void
  hideForFocusOut: () => void
  resetOnUnmount: () => void
}

export function createEditorBubbleMenuController(
  host: EditorBubbleMenuHost,
): EditorBubbleMenuController {
  let bubbleMenuVisible = false
  let bubblePluginAttached = false
  let pendingBubbleShow: { flip: boolean } | null = null
  let revisionBumpQueued = false
  // Floating UI flips the toolbar below the selection when there is no room
  // above. A selection that grows upward out of an opaque widget must keep the
  // toolbar above its top edge, so flipping is disabled for that range only.
  let bubbleFlipAllowed = true
  let bubblePointerDown = false
  // True while Shift is held, so a selection that is still being extended
  // with Shift+Arrow or Shift+click does not raise the toolbar.
  let bubbleShiftDown = false

  const bubbleMenuController: RichTextBubbleMenuController = {
    hide: () => {
      const editor = host.getEditor()
      if (!editor || !bubbleMenuVisible || !bubblePluginAttached) return
      editor.view.dispatch(editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'hide'))
    },
  }

  function scheduleRevisionBump(): void {
    const editor = host.getEditor()
    if (
      !editor ||
      editor.isDestroyed ||
      !bubblePluginAttached ||
      (!bubbleMenuVisible && !host.isAnyPopoverOpen())
    ) {
      return
    }
    if (revisionBumpQueued) return
    revisionBumpQueued = true
    queueMicrotask(() => {
      revisionBumpQueued = false
      const active = host.getEditor()
      if (!active || active.isDestroyed || !bubblePluginAttached) return
      host.bumpRevision()
    })
  }

  /**
   * A native selection can leave this editor and end in a neighboring section
   * or checklist label. Its ProseMirror selection rect would then point at
   * this editor alone, which places the toolbar at the wrong end (for example
   * at the checklist entry when the user selected upward into a text section).
   * The DOM range spans both endpoints, so use its rect for cross-editor
   * selections and keep ProseMirror's own rect for selections inside here.
   */
  function crossEditorSelectionRange(): Range | null {
    const viewDOM = host.getEditor()?.view.dom
    if (!viewDOM) return null
    const selection = window.getSelection()
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return null
    }
    const range = selection.getRangeAt(0)
    if (!selection.anchorNode || !selection.focusNode) return null
    // Only the editor where the gesture started owns the toolbar. A selection
    // growing up out of a widget is anchored in the widget editor even while
    // the focus endpoint sits in the page text above it.
    if (
      !ownsDOMPosition(selection.anchorNode, viewDOM) ||
      ownsDOMPosition(selection.focusNode, viewDOM)
    ) {
      return null
    }
    return range
  }

  function crossEditorSelectionRect(): DOMRect | null {
    const range = crossEditorSelectionRange()
    if (!range) return null
    const rect = range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return null
    // `getBoundingClientRect` unions containers and unrelated boxes with the
    // selected lines, so a multi-line selection can report a top at the page
    // edge and floating-ui flips the toolbar below it. Measure from the line
    // that holds the selection's document-order start instead.
    const start = document.createRange()
    start.setStart(range.startContainer, range.startOffset)
    start.collapse(true)
    const startRect = start.getBoundingClientRect()
    const bounds = selectionLineBounds([...range.getClientRects()], startRect)
    if (!bounds) return rect
    return new DOMRect(
      bounds.left,
      bounds.top,
      bounds.right - bounds.left,
      bounds.bottom - bounds.top,
    )
  }

  function selectToolbarEditorRange(): void {
    const editor = host.getEditor()
    if (!editor) return
    const range = crossEditorSelectionRange()
    if (!range) return
    const { state, view } = editor
    const positions = rangePositions(view, range)
    if (!positions) return
    const selection = inlineTextSelection(
      state.doc,
      positions.from,
      positions.to,
    )
    if (!selection) return
    view.dispatch(state.tr.setSelection(selection))
  }

  function shouldShowBubbleMenu(
    state: EditorState,
    editable: boolean,
    view?: EditorView,
    element?: HTMLElement,
  ): boolean {
    if (
      !editable ||
      bubblePointerDown ||
      bubbleShiftDown ||
      host.isAnyPickerOpen()
    ) {
      return false
    }
    const editor = host.getEditor()
    const crossEditorRange = crossEditorSelectionRange()
    if (crossEditorRange && editor) {
      // A range that only covers line breaks or the empty tail of a label has
      // nothing to format; keep the toolbar hidden.
      if (crossEditorRange.toString().trim() === '') return false
      const positions = rangePositions(editor.view, crossEditorRange)
      return positions !== null
    }
    const selectedText = state.selection.empty
      ? ''
      : state.doc.textBetween(state.selection.from, state.selection.to).trim()
    return (
      !state.selection.empty &&
      selectedText !== '' &&
      // The menu is appended to the body, so the extension's own
      // "related target is a child of the menu parent" check is always true
      // and it never hides on blur. Require focus here, or an interaction
      // with the toolbar itself, so a stale menu from another checklist entry
      // cannot stay on screen.
      (view === undefined ||
        view.hasFocus() ||
        Boolean(element?.contains(document.activeElement)))
    )
  }

  function scheduleToolbarRelease(): void {
    const editor = host.getEditor()
    if (
      !editor ||
      editor.isDestroyed ||
      !host.isCompactOrInline() ||
      !host.isToolbarRequested()
    ) {
      return
    }
    queueMicrotask(() => {
      const active = host.getEditor()
      if (
        !active ||
        active.isDestroyed ||
        !host.isCompactOrInline() ||
        !host.isToolbarRequested() ||
        bubbleMenuVisible ||
        bubblePointerDown ||
        bubbleShiftDown ||
        host.isAnyPopoverOpen() ||
        active.isFocused ||
        (host.getToolbarElement()?.contains(document.activeElement) ?? false) ||
        crossEditorSelectionRange() !== null
      ) {
        return
      }
      host.releaseToolbar()
    })
  }

  function setBubbleFlip(allowed: boolean): void {
    const editor = host.getEditor()
    if (!editor || !bubblePluginAttached || bubbleFlipAllowed === allowed) {
      return
    }
    bubbleFlipAllowed = allowed
    editor.view.dispatch(
      editor.state.tr.setMeta(BUBBLE_MENU_KEY, {
        type: 'updateOptions',
        options: { options: { flip: allowed ? {} : false } },
      }),
    )
  }

  function requestBubbleShow(flipAllowed: boolean): void {
    const editor = host.getEditor()
    if (!editor || host.isLocked()) return
    host.activateToolbarSync()
    if (!bubblePluginAttached) {
      pendingBubbleShow = { flip: flipAllowed }
      return
    }
    setBubbleFlip(flipAllowed)
    editor.view.dispatch(
      editor.state.tr.setMeta(
        BUBBLE_MENU_KEY,
        bubbleMenuVisible ? 'updatePosition' : 'show',
      ),
    )
  }

  const handleBubblePointerDown = (event: PointerEvent): void => {
    const editor = host.getEditor()
    if (event.button > 0 || !editor) return
    const target = event.target as HTMLElement | null
    if (!target || typeof target.nodeType !== 'number') return
    if (!ownsDOMPosition(target, editor.view.dom)) {
      // Pressing anywhere outside this editor hides its toolbar, unless the
      // press is on the toolbar itself (formatting controls, link panel, or
      // color menu). Without this, a checklist label editor that never had
      // focus keeps its toolbar after the user clicks elsewhere.
      if (!host.getToolbarElement()?.contains(target)) {
        bubbleMenuController.hide()
      }
      return
    }
    bubblePointerDown = true
    // A press reports the modifier too, which covers a Shift key event the
    // page never saw (pressed or released while another window had focus).
    bubbleShiftDown = event.shiftKey
    if (!editor.state.selection.empty) bubbleMenuController.hide()
  }

  const handleLazyBubblePointerDown = (event: PointerEvent): void => {
    const editor = host.getEditor()
    if (
      event.button > 0 ||
      !editor ||
      host.isLocked() ||
      bubblePluginAttached
    ) {
      return
    }
    const target = event.target as HTMLElement | null
    if (!target || typeof target.nodeType !== 'number') return
    if (!ownsDOMPosition(target, editor.view.dom)) return
    bubblePointerDown = true
    bubbleShiftDown = event.shiftKey
    host.activateToolbarSync()
  }

  const handleBubblePointerUp = (): void => {
    if (!bubblePointerDown) return
    bubblePointerDown = false
    if (crossEditorSelectionRange()) {
      // The page bridge finalizes its pointer range after native mouseup.
      requestAnimationFrame(() => {
        const editor = host.getEditor()
        if (!editor || !crossEditorSelectionRect()) return
        if (!shouldShowBubbleMenu(editor.state, editor.isEditable)) return
        requestBubbleShow(false)
      })
      return
    }
    const editor = host.getEditor()
    if (!editor || !shouldShowBubbleMenu(editor.state, editor.isEditable)) {
      scheduleToolbarRelease()
      return
    }
    requestBubbleShow(true)
  }

  const handleBubblePointerCancel = (): void => {
    bubblePointerDown = false
    scheduleToolbarRelease()
  }

  const handleBubbleWindowBlur = (): void => {
    bubblePointerDown = false
    bubbleShiftDown = false
    scheduleToolbarRelease()
  }

  const handleBubbleKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Shift') {
      // Any key without the modifier proves Shift is up, even when its
      // keyup was missed.
      if (bubbleShiftDown && !event.shiftKey) bubbleShiftDown = false
      return
    }
    if (bubbleShiftDown) return
    // Typing a capital letter in the toolbar's own link field must not hide
    // the toolbar that holds the field.
    const target = event.target
    if (
      target instanceof globalThis.Node &&
      host.getToolbarElement()?.contains(target)
    ) {
      return
    }
    bubbleShiftDown = true
    bubbleMenuController.hide()
  }

  const handleBubbleKeyUp = (event: KeyboardEvent): void => {
    if (!bubbleShiftDown || event.shiftKey) return
    bubbleShiftDown = false
    const editor = host.getEditor()
    if (!editor || bubblePointerDown) return
    if (crossEditorSelectionRange()) {
      showBubbleForAnchor()
      return
    }
    // Every editor on the page hears this key. Require focus so only the
    // editor that owns the selection shows its toolbar.
    if (
      bubbleMenuVisible ||
      !shouldShowBubbleMenu(
        editor.state,
        editor.isEditable,
        editor.view,
        host.getToolbarElement() ?? undefined,
      )
    ) {
      return
    }
    requestBubbleShow(true)
  }

  const repositionCrossEditorBubbleMenu = (): void => {
    const editor = host.getEditor()
    // A visible toolbar follows the same selection while it grows into a
    // neighboring editor. ProseMirror gets no transaction for that part, so
    // ask the bubble menu to recompute against the DOM range.
    if (!editor || !bubblePluginAttached || !bubbleMenuVisible) return
    if (!crossEditorSelectionRange()) {
      setBubbleFlip(true)
      return
    }
    setBubbleFlip(false)
    if (!shouldShowBubbleMenu(editor.state, editor.isEditable)) return
    editor.view.dispatch(
      editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'updatePosition'),
    )
  }

  const showBubbleForAnchor = (): void => {
    const editor = host.getEditor()
    if (!editor || host.isLocked() || !crossEditorSelectionRect()) return
    if (!shouldShowBubbleMenu(editor.state, editor.isEditable)) return
    requestBubbleShow(false)
  }

  function attachBubbleMenu(element: HTMLDivElement): () => void {
    const current = host.getEditor()
    if (!current || current.isDestroyed) return () => {}
    const unregisterBubbleMenu = registerRichTextBubbleMenu(
      bubbleMenuController,
    )
    const initialFlip = !crossEditorSelectionRange()
    bubbleFlipAllowed = initialFlip
    current.registerPlugin(
      BubbleMenuPlugin({
        editor: current,
        element,
        pluginKey: BUBBLE_MENU_KEY,
        getReferencedVirtualElement: () => {
          const rect = crossEditorSelectionRect()
          return rect
            ? {
                getBoundingClientRect: () => rect,
                getClientRects: () => [rect],
              }
            : null
        },
        // Selection changes must reposition right away. The default 250ms
        // debounce leaves a re-shown menu at its previous coordinates.
        updateDelay: 0,
        appendTo: () => document.body,
        shouldShow: ({ editor: active, state, view, element: menuElement }) =>
          shouldShowBubbleMenu(
            state,
            active.isEditable,
            view,
            menuElement as HTMLElement | undefined,
          ),
        options: {
          placement: 'top',
          offset: 8,
          strategy: 'fixed',
          flip: initialFlip ? {} : false,
          // The extension reveals the toolbar before floating-ui computes
          // coordinates, so a menu hidden during a drag re-appears at its
          // stale spot (or the CSS default 0,0). Keep it invisible until
          // the position has been measured for the current selection.
          onShow: () => {
            bubbleMenuVisible = true
            scheduleRevisionBump()
            if (bubblePluginAttached) {
              setBubbleFlip(!crossEditorSelectionRange())
            }
            // Each editor owns a toolbar on document.body. Showing this one
            // must remove any toolbar another editor left on screen.
            showExclusiveRichTextBubbleMenu(bubbleMenuController)
            if (!element) return
            element.style.visibility = 'hidden'
            const reposition = (): void => {
              const editor = host.getEditor()
              if (!editor || !bubblePluginAttached || !element.isConnected) {
                return
              }
              editor.view.dispatch(
                editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'updatePosition'),
              )
            }
            queueMicrotask(reposition)
            // Firefox can measure the hidden toolbar before it has a real
            // height, which leaves it overlapping the selection. Measure
            // again once the browser has laid it out.
            requestAnimationFrame(reposition)
          },
          onHide: () => {
            bubbleMenuVisible = false
            if (bubblePluginAttached) scheduleToolbarRelease()
          },
        },
      }),
    )
    bubblePluginAttached = true
    if (pendingBubbleShow) {
      const pending = pendingBubbleShow
      pendingBubbleShow = null
      setBubbleFlip(pending.flip)
      current.view.dispatch(
        current.state.tr.setMeta(
          BUBBLE_MENU_KEY,
          bubbleMenuVisible ? 'updatePosition' : 'show',
        ),
      )
    }
    document.addEventListener('pointerdown', handleBubblePointerDown, true)
    document.addEventListener('pointerup', handleBubblePointerUp, true)
    document.addEventListener('pointercancel', handleBubblePointerCancel, true)
    document.addEventListener('keydown', handleBubbleKeyDown, true)
    document.addEventListener('keyup', handleBubbleKeyUp, true)
    document.addEventListener(
      'selectionchange',
      repositionCrossEditorBubbleMenu,
    )
    // The page bridge blocks ProseMirror's selection reader for a range that
    // ends inside an opaque section. The floating toolbar still follows the
    // whole DOM selection through this forwarded event.
    document.addEventListener(
      'planrs-bridge-selectionchange',
      repositionCrossEditorBubbleMenu,
    )
    window.addEventListener('blur', handleBubbleWindowBlur)
    return () => {
      bubblePluginAttached = false
      bubbleMenuVisible = false
      pendingBubbleShow = null
      unregisterBubbleMenu()
      document.removeEventListener('pointerdown', handleBubblePointerDown, true)
      document.removeEventListener('pointerup', handleBubblePointerUp, true)
      document.removeEventListener(
        'pointercancel',
        handleBubblePointerCancel,
        true,
      )
      document.removeEventListener('keydown', handleBubbleKeyDown, true)
      document.removeEventListener('keyup', handleBubbleKeyUp, true)
      document.removeEventListener(
        'selectionchange',
        repositionCrossEditorBubbleMenu,
      )
      document.removeEventListener(
        'planrs-bridge-selectionchange',
        repositionCrossEditorBubbleMenu,
      )
      window.removeEventListener('blur', handleBubbleWindowBlur)
      const editor = host.getEditor()
      if (!host.isBoundUnitRemoved() && editor && !editor.isDestroyed) {
        editor.unregisterPlugin(BUBBLE_MENU_KEY)
      }
      element.remove()
    }
  }

  function hideForFocusOut(): void {
    const editor = host.getEditor()
    // The floating toolbar lives on document.body, which defeats the bubble
    // menu extension's own blur handling. Hide it explicitly when focus leaves
    // the editor, otherwise the previous checklist entry keeps its toolbar.
    if (editor && bubblePluginAttached && bubbleMenuVisible) {
      editor.view.dispatch(editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'hide'))
    }
  }

  function resetOnUnmount(): void {
    bubblePointerDown = false
    bubbleShiftDown = false
    bubblePluginAttached = false
    bubbleMenuVisible = false
    pendingBubbleShow = null
  }

  return {
    isPointerOrShiftDown: () => bubblePointerDown || bubbleShiftDown,
    isAttached: () => bubblePluginAttached,
    scheduleRevisionBump,
    scheduleToolbarRelease,
    selectToolbarEditorRange,
    handleLazyBubblePointerDown,
    showBubbleForAnchor,
    attachBubbleMenu,
    hideForFocusOut,
    resetOnUnmount,
  }
}
