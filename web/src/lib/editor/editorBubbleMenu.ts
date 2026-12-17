import { type EditorState, PluginKey, TextSelection } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import { createBubbleMenuPlugin } from './pmBubbleMenu'
import type { PmEditor } from './pmEditor'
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

const BUBBLE_MENU_KEY = new PluginKey('richTextBubbleMenu')

export interface EditorBubbleMenuHost {
  getEditor: () => PmEditor | null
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
  let bubbleFlipAllowed = true
  let bubblePointerDown = false
  let outsidePointerDown = false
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

  function crossEditorSelectionRange(): Range | null {
    const viewDOM = host.getEditor()?.view.dom
    if (!viewDOM) return null
    const selection = window.getSelection()
    if (
      !selection ||
      selection.rangeCount === 0 ||
      !selection.anchorNode ||
      !selection.focusNode ||
      (selection.anchorNode === selection.focusNode &&
        selection.anchorOffset === selection.focusOffset) ||
      selection.isCollapsed
    ) {
      return null
    }
    const range = selection.getRangeAt(0)
    const ownsAnchor = ownsDOMPosition(selection.anchorNode, viewDOM)
    const ownsFocus = ownsDOMPosition(selection.focusNode, viewDOM)
    if (ownsAnchor && !ownsFocus) return range
    if (!ownsAnchor && ownsFocus) {
      const anchorEl =
        selection.anchorNode instanceof Element
          ? selection.anchorNode
          : selection.anchorNode.parentElement
      const anchorEditor = anchorEl?.closest('.rich-text-content')
      if (anchorEditor && !anchorEditor.classList.contains('ProseMirror')) {
        return range
      }
    }
    return null
  }

  function crossEditorSelectionRect(): DOMRect | null {
    const range = crossEditorSelectionRange()
    if (!range) return null
    const rect = range.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return null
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
    const selection =
      inlineTextSelection(state.doc, positions.from, positions.to) ??
      TextSelection.between(
        state.doc.resolve(positions.from),
        state.doc.resolve(positions.to),
      )
    if (selection.empty) return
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
      outsidePointerDown ||
      bubbleShiftDown ||
      host.isAnyPickerOpen()
    ) {
      return false
    }
    const editor = host.getEditor()
    const crossEditorRange = crossEditorSelectionRange()
    if (crossEditorRange && editor) {
      if (crossEditorRange.toString().trim() === '') return false
      const positions = rangePositions(editor.view, crossEditorRange)
      if (!positions) return false
      return (
        editor.state.doc
          .textBetween(positions.from, positions.to, ' ', '\ufffc')
          .trim() !== ''
      )
    }
    const selectedText = state.selection.empty
      ? ''
      : state.doc.textBetween(state.selection.from, state.selection.to).trim()
    return (
      !state.selection.empty &&
      selectedText !== '' &&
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
      if (!host.getToolbarElement()?.contains(target)) {
        bubbleMenuController.hide()
        outsidePointerDown = true
      }
      return
    }
    outsidePointerDown = false
    bubblePointerDown = true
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
    outsidePointerDown = false
    bubblePointerDown = true
    bubbleShiftDown = event.shiftKey
    host.activateToolbarSync()
  }

  const handleBubblePointerUp = (): void => {
    outsidePointerDown = false
    if (!bubblePointerDown) return
    bubblePointerDown = false
    if (crossEditorSelectionRange()) {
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
    outsidePointerDown = false
    bubblePointerDown = false
    const editor = host.getEditor()
    if (editor && shouldShowBubbleMenu(editor.state, editor.isEditable)) {
      requestBubbleShow(true)
      return
    }
    scheduleToolbarRelease()
  }

  const handleBubbleWindowBlur = (): void => {
    outsidePointerDown = false
    bubblePointerDown = false
    bubbleShiftDown = false
    scheduleToolbarRelease()
  }

  const handleBubbleKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Shift') {
      if (bubbleShiftDown && !event.shiftKey) bubbleShiftDown = false
      return
    }
    if (bubbleShiftDown) return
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
    const unregisterBubbleMenu =
      registerRichTextBubbleMenu(bubbleMenuController)
    const initialFlip = true
    bubbleFlipAllowed = initialFlip
    current.registerPlugin(
      createBubbleMenuPlugin({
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
          onShow: () => {
            bubbleMenuVisible = true
            scheduleRevisionBump()
            if (bubblePluginAttached) {
              setBubbleFlip(!crossEditorSelectionRange())
            }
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
    document.addEventListener(
      'planrs-bridge-selectionchange',
      repositionCrossEditorBubbleMenu,
    )
    window.addEventListener('blur', handleBubbleWindowBlur)
    return () => {
      outsidePointerDown = false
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
    if (editor && bubblePluginAttached && bubbleMenuVisible) {
      editor.view.dispatch(editor.state.tr.setMeta(BUBBLE_MENU_KEY, 'hide'))
    }
  }

  function resetOnUnmount(): void {
    outsidePointerDown = false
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
