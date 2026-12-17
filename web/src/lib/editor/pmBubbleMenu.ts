import {
  Plugin,
  PluginKey,
  TextSelection,
  type EditorState,
} from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { PmEditor } from './pmEditor'
import {
  dismissSelectionForViewportScroll,
  isRectOutsideViewport,
  isScrollTargetIgnored,
  isSelectionGestureActive,
  scrollTargetAffectsNode,
  trackSelectionGesture,
  visibleScrollViewportBounds,
} from './scrollSelectionDismiss'

export interface VirtualElementLike {
  getBoundingClientRect: () => DOMRect
  getClientRects?: () => DOMRect[]
}

export interface BubbleMenuPluginOptions {
  editor: PmEditor
  element: HTMLElement
  pluginKey: string | PluginKey
  updateDelay?: number
  resizeDelay?: number
  appendTo?: HTMLElement | (() => HTMLElement)
  getReferencedVirtualElement?: () => VirtualElementLike | null
  shouldShow?: (props: {
    editor: PmEditor
    element: HTMLElement
    view: EditorView
    state: EditorState
    oldState?: EditorState
    from: number
    to: number
  }) => boolean
  options?: {
    placement?: 'top' | 'bottom'
    offset?: number
    strategy?: 'fixed' | 'absolute'
    flip?: false | Record<string, unknown>
    onShow?: () => void
    onHide?: () => void
    onUpdate?: () => void
    onDestroy?: () => void
  }
}

let lastPointerType = ''
let pointerTrackingInstalled = false

function ensurePointerTracking(): void {
  if (pointerTrackingInstalled || typeof window === 'undefined') return
  pointerTrackingInstalled = true
  window.addEventListener(
    'pointerdown',
    (event) => {
      if (event.pointerType) {
        lastPointerType = event.pointerType
      }
    },
    { capture: true, passive: true },
  )
  window.addEventListener(
    'touchstart',
    () => {
      lastPointerType = 'touch'
    },
    { capture: true, passive: true },
  )
}

function isVirtualKeyboardOpen(): boolean {
  if (typeof window === 'undefined') return false
  const vv = window.visualViewport
  if (!vv) return false
  return window.innerHeight - vv.height > 100
}

function isMobileDockedMode(): boolean {
  if (typeof window === 'undefined') return false
  ensurePointerTracking()
  if (isVirtualKeyboardOpen()) return true
  if (lastPointerType === 'touch') return true
  return false
}

function posToDOMRect(view: EditorView, from: number, to: number): DOMRect {
  const max = view.state.doc.content.size
  const clampedFrom = Math.max(0, Math.min(from, max))
  const clampedTo = Math.max(clampedFrom, Math.min(to, max))
  const start = view.coordsAtPos(clampedFrom)
  const end = view.coordsAtPos(clampedTo, -1)
  const top = Math.min(start.top, end.top)
  const bottom = Math.max(start.bottom, end.bottom)
  const left = Math.min(start.left, end.left)
  const right = Math.max(start.right, end.right)
  return new DOMRect(left, top, Math.max(0, right - left), Math.max(0, bottom - top))
}

export function createBubbleMenuPlugin(
  config: BubbleMenuPluginOptions,
): Plugin {
  ensurePointerTracking()
  const key =
    typeof config.pluginKey === 'string'
      ? new PluginKey(config.pluginKey)
      : config.pluginKey

  return new Plugin({
    key,
    view(view) {
      const editor = config.editor
      const element = config.element
      let isVisible = false
      let preventHide = false
      let flipEnabled = config.options?.flip !== false
      const offset = config.options?.offset ?? 8
      const strategy = config.options?.strategy ?? 'fixed'
      const updateDelay = config.updateDelay ?? 0
      const resizeDelay = config.resizeDelay ?? 60
      let updateTimer: ReturnType<typeof setTimeout> | null = null
      let resizeTimer: ReturnType<typeof setTimeout> | null = null
      let compositionTimer: ReturnType<typeof setTimeout> | null = null
      let viewportRaf = 0

      element.style.visibility = 'hidden'
      element.style.opacity = '0'
      element.style.position = strategy

      const getReferenceRect = (): DOMRect | null => {
        const virtual = config.getReferencedVirtualElement?.()
        if (virtual) return virtual.getBoundingClientRect()
        const { ranges } = view.state.selection
        if (ranges.length === 0) return null
        const from = Math.min(...ranges.map((r) => r.$from.pos))
        const to = Math.max(...ranges.map((r) => r.$to.pos))
        try {
          return posToDOMRect(view, from, to)
        } catch {
          return null
        }
      }

      const getSelectionAnchorNode = (): Node => {
        const selection = window.getSelection()
        if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
          return selection.getRangeAt(0).commonAncestorContainer
        }
        return view.dom
      }

      const isSelectionScrolledOutOfView = (): boolean => {
        const rect = getReferenceRect()
        if (!rect) return false
        const bounds = visibleScrollViewportBounds(getSelectionAnchorNode())
        return isRectOutsideViewport(rect, bounds)
      }

      const updatePosition = (reveal = true, hideIfOffscreen = true) => {
        if (!isVisible || editor.isDestroyed || !element.isConnected) return
        const rect = getReferenceRect()
        if (!rect) return
        if (hideIfOffscreen) {
          const bounds = visibleScrollViewportBounds(getSelectionAnchorNode())
          if (isRectOutsideViewport(rect, bounds)) {
            hide()
            return
          }
        }
        if (isMobileDockedMode()) {
          const vv = window.visualViewport
          const vpLeft = vv ? vv.offsetLeft : 0
          const vpTop = vv ? vv.offsetTop : 0
          const vpWidth = vv
            ? vv.width
            : window.innerWidth || document.documentElement.clientWidth
          const vpHeight = vv
            ? vv.height
            : window.innerHeight || document.documentElement.clientHeight
          element.dataset.mobileDocked = 'true'
          element.style.position = 'fixed'
          element.style.width = `${Math.round(vpWidth)}px`
          const menuRect = element.getBoundingClientRect()
          const height = menuRect.height || element.offsetHeight
          element.style.left = `${Math.round(vpLeft)}px`
          element.style.top = `${Math.max(0, Math.round(vpTop + vpHeight - height))}px`
          if (reveal) {
            element.style.visibility = 'visible'
          }
          config.options?.onUpdate?.()
          return
        }
        delete element.dataset.mobileDocked
        element.style.width = 'max-content'
        element.style.position = strategy
        const menuRect = element.getBoundingClientRect()
        const width = menuRect.width || element.offsetWidth
        const height = menuRect.height || element.offsetHeight
        const viewportW =
          window.innerWidth || document.documentElement.clientWidth
        const viewportH =
          window.innerHeight || document.documentElement.clientHeight
        const padding = 8
        let x = rect.left + rect.width / 2 - width / 2
        if (viewportW > 0) {
          x = Math.max(padding, Math.min(x, viewportW - width - padding))
        }
        let y = rect.top - height - offset
        if (flipEnabled && y < padding && viewportH > 0) {
          const below = rect.bottom + offset
          if (below + height <= viewportH - padding || below > y) {
            y = below
          }
        }
        element.style.left = `${Math.round(x)}px`
        element.style.top = `${Math.round(y)}px`
        if (reveal) {
          element.style.visibility = 'visible'
        }
        config.options?.onUpdate?.()
      }

      const show = () => {
        if (isVisible) return
        isVisible = true
        const target =
          typeof config.appendTo === 'function'
            ? config.appendTo()
            : (config.appendTo ?? view.dom.parentElement)
        if (target && element.parentElement !== target) {
          target.appendChild(element)
        }
        element.style.visibility = 'visible'
        element.style.opacity = '1'
        updatePosition(false)
        config.options?.onShow?.()
      }

      const hide = () => {
        if (!isVisible) return
        isVisible = false
        element.style.visibility = 'hidden'
        element.style.opacity = '0'
        element.remove()
        config.options?.onHide?.()
      }

      const shouldShow = (oldState?: EditorState): boolean => {
        if (!config.shouldShow) return false
        const { state } = view
        const { ranges } = state.selection
        const from = Math.min(...ranges.map((r) => r.$from.pos))
        const to = Math.max(...ranges.map((r) => r.$to.pos))
        return config.shouldShow({
          editor,
          element,
          view,
          state,
          oldState,
          from,
          to,
        })
      }

      const runUpdate = (
        selectionChanged: boolean,
        docChanged: boolean,
        oldState?: EditorState,
      ) => {
        if (view.composing || (!selectionChanged && !docChanged)) return
        if (!shouldShow(oldState)) {
          hide()
          return
        }
        if (isVisible) {
          updatePosition()
        } else {
          show()
        }
      }

      const onMouseDown = () => {
        preventHide = true
      }

      const onDragStart = () => {
        hide()
      }

      const onCompositionEnd = () => {
        if (compositionTimer) clearTimeout(compositionTimer)
        compositionTimer = setTimeout(() => {
          if (editor.isDestroyed) return
          runUpdate(true, true)
        }, 0)
      }

      const dismissSelectionOnScroll = () => {
        if (resizeTimer) {
          clearTimeout(resizeTimer)
          resizeTimer = null
        }
        if (viewportRaf !== 0) {
          cancelAnimationFrame(viewportRaf)
          viewportRaf = 0
        }
        hide()
        dismissSelectionForViewportScroll(view.dom)
        if (
          !editor.isDestroyed &&
          !view.hasFocus() &&
          !view.state.selection.empty
        ) {
          try {
            view.dispatch(
              view.state.tr.setSelection(
                TextSelection.near(
                  view.state.doc.resolve(view.state.selection.to),
                ),
              ),
            )
          } catch {}
        }
      }

      const scheduleReposition = (hideIfOffscreen: boolean) => {
        if (isMobileDockedMode()) {
          if (viewportRaf !== 0) return
          viewportRaf = requestAnimationFrame(() => {
            viewportRaf = 0
            updatePosition(true, hideIfOffscreen)
          })
          return
        }
        if (resizeTimer) clearTimeout(resizeTimer)
        resizeTimer = setTimeout(() => {
          updatePosition(true, hideIfOffscreen)
        }, resizeDelay)
      }

      const onViewportResize = () => {
        if (!isVisible) return
        scheduleReposition(false)
      }

      const onViewportScroll = (event: Event) => {
        const target = event.target ?? window
        if (
          target instanceof Node &&
          (element === target || element.contains(target))
        ) {
          return
        }
        if (isScrollTargetIgnored(target)) return
        const anchorNode = getSelectionAnchorNode()
        if (
          !scrollTargetAffectsNode(target, view.dom) &&
          !scrollTargetAffectsNode(target, anchorNode)
        ) {
          return
        }
        const hasActiveSelection =
          isVisible ||
          (!view.state.selection.empty &&
            (view.hasFocus() || element.contains(document.activeElement)))
        if (!hasActiveSelection) return
        if (isSelectionScrolledOutOfView()) {
          if (!isSelectionGestureActive()) {
            dismissSelectionOnScroll()
          }
          return
        }
        if (isVisible) {
          scheduleReposition(true)
        }
      }

      const onVisualViewportScroll = () => {
        const hasActiveSelection =
          isVisible ||
          (!view.state.selection.empty &&
            (view.hasFocus() || element.contains(document.activeElement)))
        if (!hasActiveSelection) return
        if (isSelectionScrolledOutOfView()) {
          if (!isSelectionGestureActive()) {
            dismissSelectionOnScroll()
          }
          return
        }
        if (isVisible) {
          scheduleReposition(true)
        }
      }

      const onFocus = () => {
        setTimeout(() => {
          if (!editor.isDestroyed) runUpdate(true, false)
        }, 0)
      }

      const onBlur = ({ event }: { event: FocusEvent }) => {
        if (editor.isDestroyed) return
        if (preventHide) {
          preventHide = false
          return
        }
        const related = event.relatedTarget as Node | null
        if (related && (element.contains(related) || related === view.dom)) {
          return
        }
        hide()
      }

      const onTransaction = ({
        transaction,
      }: {
        transaction: { getMeta: (k: string | PluginKey) => unknown }
      }) => {
        const meta =
          transaction.getMeta(key) ??
          (typeof config.pluginKey === 'string'
            ? transaction.getMeta(config.pluginKey)
            : undefined)
        if (meta === 'updatePosition') {
          updatePosition()
        } else if (meta === 'hide') {
          hide()
        } else if (meta === 'show') {
          if (!shouldShow()) {
            hide()
          } else if (isVisible) {
            updatePosition()
          } else {
            show()
          }
        } else if (
          meta &&
          typeof meta === 'object' &&
          'type' in meta &&
          (meta as { type?: unknown }).type === 'updateOptions'
        ) {
          const next = (
            meta as { options?: { options?: { flip?: false | object } } }
          ).options?.options
          if (next && 'flip' in next) {
            flipEnabled = next.flip !== false
          }
        }
      }

      const releaseGestureTracking = trackSelectionGesture()
      element.addEventListener('mousedown', onMouseDown, { capture: true })
      element.addEventListener('pointerdown', onMouseDown, { capture: true })
      view.dom.addEventListener('dragstart', onDragStart)
      view.dom.addEventListener('compositionend', onCompositionEnd)
      window.addEventListener('resize', onViewportResize)
      window.addEventListener('scroll', onViewportScroll, true)
      window.visualViewport?.addEventListener('resize', onViewportResize)
      window.visualViewport?.addEventListener('scroll', onVisualViewportScroll)
      const offFocus = editor.on('focus', onFocus)
      const offBlur = editor.on('blur', onBlur)
      const offTx = editor.on('transaction', onTransaction)

      return {
        update(currentView, oldState) {
          const selectionChanged = !oldState?.selection.eq(
            currentView.state.selection,
          )
          const docChanged = !oldState?.doc.eq(currentView.state.doc)
          if (
            updateDelay > 0 &&
            currentView.state.selection.from !== currentView.state.selection.to
          ) {
            if (updateTimer) clearTimeout(updateTimer)
            updateTimer = setTimeout(() => {
              runUpdate(selectionChanged, docChanged, oldState)
            }, updateDelay)
            return
          }
          runUpdate(selectionChanged, docChanged, oldState)
        },
        destroy() {
          hide()
          element.removeEventListener('mousedown', onMouseDown, {
            capture: true,
          })
          element.removeEventListener('pointerdown', onMouseDown, {
            capture: true,
          })
          view.dom.removeEventListener('dragstart', onDragStart)
          view.dom.removeEventListener('compositionend', onCompositionEnd)
          window.removeEventListener('resize', onViewportResize)
          window.removeEventListener('scroll', onViewportScroll, true)
          window.visualViewport?.removeEventListener('resize', onViewportResize)
          window.visualViewport?.removeEventListener(
            'scroll',
            onVisualViewportScroll,
          )
          releaseGestureTracking()
          offFocus()
          offBlur()
          offTx()
          if (updateTimer) clearTimeout(updateTimer)
          if (resizeTimer) clearTimeout(resizeTimer)
          if (compositionTimer) clearTimeout(compositionTimer)
          if (viewportRaf !== 0) cancelAnimationFrame(viewportRaf)
          config.options?.onDestroy?.()
        },
      }
    },
  })
}
