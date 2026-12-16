import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'
import type { PmEditor } from './pmEditor'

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

      const updatePosition = (reveal = true) => {
        if (!isVisible || editor.isDestroyed || !element.isConnected) return
        const rect = getReferenceRect()
        if (!rect) return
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

      const onResizeOrScroll = () => {
        if (resizeTimer) clearTimeout(resizeTimer)
        resizeTimer = setTimeout(() => {
          updatePosition()
        }, resizeDelay)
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

      element.addEventListener('mousedown', onMouseDown, { capture: true })
      view.dom.addEventListener('dragstart', onDragStart)
      view.dom.addEventListener('compositionend', onCompositionEnd)
      window.addEventListener('resize', onResizeOrScroll)
      window.addEventListener('scroll', onResizeOrScroll, true)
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
          view.dom.removeEventListener('dragstart', onDragStart)
          view.dom.removeEventListener('compositionend', onCompositionEnd)
          window.removeEventListener('resize', onResizeOrScroll)
          window.removeEventListener('scroll', onResizeOrScroll, true)
          offFocus()
          offBlur()
          offTx()
          if (updateTimer) clearTimeout(updateTimer)
          if (resizeTimer) clearTimeout(resizeTimer)
          if (compositionTimer) clearTimeout(compositionTimer)
          config.options?.onDestroy?.()
        },
      }
    },
  })
}
