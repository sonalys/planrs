import {
  type ArrowRoute,
  CANVAS_ARROW_STYLES,
  type CanvasArrowStyle,
  type CanvasObject,
  type Point,
  type Viewport,
  withGroups,
} from '@/lib/models/canvas/canvas'
import type { CanvasObjectId } from '@/lib/models/ids'
import { type Draft, isLocked, type PointerTool, type Tool } from './canvasGestures'

export const TOOLS: Array<{
  tool: Tool
  label: string
  key: string
  digit?: string
}> = [
  { tool: 'hand', label: 'Hand (panning tool)', key: 'h' },
  { tool: 'select', label: 'Selection', key: 'v', digit: '1' },
  { tool: 'rectangle', label: 'Rectangle', key: 'r', digit: '2' },
  { tool: 'diamond', label: 'Diamond', key: 'd', digit: '3' },
  { tool: 'ellipse', label: 'Ellipse', key: 'o', digit: '4' },
  { tool: 'arrow', label: 'Arrow', key: 'a', digit: '5' },
  { tool: 'text', label: 'Text', key: 't', digit: '6' },
]

const MAP_TOOLS: Array<{
  tool: Tool
  label: string
  key: string
  digit?: string
}> = [
  { tool: 'hand', label: 'Hand (panning tool)', key: 'h' },
  { tool: 'select', label: 'Selection', key: 'v', digit: '1' },
  { tool: 'pin', label: 'Pin', key: 'p', digit: '2' },
  { tool: 'rectangle', label: 'Rectangle', key: 'r', digit: '3' },
  { tool: 'diamond', label: 'Diamond', key: 'd', digit: '4' },
  { tool: 'ellipse', label: 'Ellipse', key: 'o', digit: '5' },
  { tool: 'arrow', label: 'Arrow', key: 'a', digit: '6' },
  { tool: 'text', label: 'Text', key: 't', digit: '7' },
]

const ADD_PAGE_KEY = '7'

export const INSERT_KEY = '8'

export function getTools(hasPin: boolean): typeof TOOLS {
  return hasPin ? MAP_TOOLS : TOOLS
}

export function getAddPageKey(hasPin: boolean): string {
  return hasPin ? '8' : ADD_PAGE_KEY
}

export function getInsertKey(hasPin: boolean): string {
  return hasPin ? '9' : INSERT_KEY
}

const CANVAS_KEY_PAN_STEP = 40
const CANVAS_KEY_PAN_SHIFT_STEP = 120

const RICH_TEXT_POPUP_SELECTOR =
  '.slash-picker, .mention-picker, .reference-picker, .rich-text-link-popup, .rich-text-link-panel, .rich-text-aligns, .rich-text-colors'

export interface CanvasKeyboardContext {
  isDestroyed: () => boolean
  getRoot: () => HTMLDivElement | null
  getSurface: () => HTMLDivElement | null
  getCanWrite: () => boolean
  getExpanded: () => boolean
  getEntered: () => boolean
  setEntered: (next: boolean) => void
  panBy: (dx: number, dy: number) => void
  fitToContent: () => void
  getTool: () => Tool
  getPreferredTool: () => PointerTool
  setTool: (next: Tool) => void
  getNextPanelCollapsed: () => boolean
  setNextPanelCollapsed: (next: boolean) => void
  setSpaceHeld: (held: boolean) => void
  getViewport: () => Viewport
  getObjects: () => CanvasObject[]
  getShown: () => CanvasObject[]
  getSelected: () => CanvasObject[]
  getSelection: () => CanvasObjectId[]
  setSelection: (next: CanvasObjectId[]) => void
  getSingle: () => CanvasObject | null
  getRoutes: () => ReadonlyMap<string, ArrowRoute>
  getDrafts: () => Record<string, Draft>
  setDrafts: (next: Record<string, Draft>) => void
  hasGesture: () => boolean
  hasMenu: () => boolean
  closeMenu: () => void
  hasArrowBend: () => boolean
  closeArrowBend: () => void
  chooseArrowStyle: (style: CanvasArrowStyle) => void
  hasEditing: () => boolean
  cancelEditing: () => void
  commitEditing: (refocus?: boolean) => void
  hasEditingValue: () => boolean
  closeValueEditor: () => void
  bumpCreateGeneration: () => void
  cancelActiveGesture: () => void
  commitDrafts: () => void
  openMenu: (screen: Point) => void
  canOpenMenu?: () => boolean
  chooseTool: (tool: Tool) => void
  groupSelected: () => void
  ungroupSelected: () => void
  duplicateSelected: () => Promise<void>
  removeSelected: () => void
  startEditing: (object: CanvasObject, rename?: boolean) => void
  addFromPage: () => void
  canInsert: () => boolean
  openInsertMenu: (fromKey: boolean) => void
  toggleExpanded: () => Promise<void>
  getOnExit: () =>
    | ((direction: -1 | 1, sideways?: boolean) => unknown)
    | undefined
  getOnBlockEnd: () => (() => boolean) | undefined
  hasPin?: () => boolean
  toggleMapLayers?: () => void
}

export function createCanvasKeyboardController(ctx: CanvasKeyboardContext) {
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null
  const prosemirrorPlainEscapes = new WeakSet<KeyboardEvent>()

  function isDrawingTool(tool: Tool): boolean {
    return tool !== 'hand' && tool !== 'select'
  }

  function restorePreferredTool(): void {
    const preferred = ctx.getPreferredTool()
    if (ctx.getTool() !== preferred) ctx.setTool(preferred)
  }

  function focusedBlockContent(target: EventTarget | null): HTMLElement | null {
    const content =
      target instanceof Element
        ? target.closest<HTMLElement>('[data-canvas-block-content]')
        : null
    return content && ctx.getSurface()?.contains(content) ? content : null
  }

  function flushNudge(): void {
    if (!nudgeTimer) return
    clearTimeout(nudgeTimer)
    nudgeTimer = null
    ctx.commitDrafts()
  }

  function nudge(dx: number, dy: number): void {
    const scale = ctx.hasPin?.()
      ? 1 / Math.max(0.05, ctx.getViewport().zoom)
      : 1
    const sdx = dx * scale
    const sdy = dy * scale
    const next = { ...ctx.getDrafts() }
    for (const object of ctx.getSelected()) {
      if (object.shape === 'arrow') {
        if (object.points.length === 0) continue
        next[object.id] = {
          points: object.points.map((entry) => ({
            x: entry.x + sdx,
            y: entry.y + sdy,
          })),
        }
        continue
      }
      if (
        object.shape === 'pin'
          ? object.pin?.locked.includes('coordinates')
          : isLocked(object, 'x') && isLocked(object, 'y')
      ) {
        continue
      }
      next[object.id] = { x: object.x + sdx, y: object.y + sdy }
    }
    ctx.setDrafts(next)
    if (nudgeTimer) clearTimeout(nudgeTimer)
    nudgeTimer = setTimeout(flushNudge, 350)
  }

  function handleKeydownCapture(event: KeyboardEvent): void {
    if (ctx.isDestroyed() || event.key !== 'Escape') return
    const target = event.target instanceof Element ? event.target : null
    if (!target) return
    const content = focusedBlockContent(target)
    if (!content || !target.closest('.rich-text-content')) return
    if (document.querySelector(RICH_TEXT_POPUP_SELECTOR)) return
    prosemirrorPlainEscapes.add(event)
  }

  function handleContentKeydown(
    event: KeyboardEvent,
    content: HTMLElement,
  ): void {
    if (event.key !== 'Escape') return
    if (event.defaultPrevented && !prosemirrorPlainEscapes.has(event)) return
    event.preventDefault()
    event.stopPropagation()
    const id = content.dataset.canvasBlockContent as CanvasObjectId | undefined
    ctx.setEntered(true)
    ctx.setTool('select')
    ctx.closeMenu()
    if (id) ctx.setSelection(withGroups(ctx.getShown(), [id]))
    ctx.getSurface()?.focus({ preventScroll: true })
  }

  function isEditableTarget(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false
    const editable = target.closest(
      'input, textarea, select, [contenteditable]',
    )
    const root = ctx.getRoot()
    if (!editable || (root && !root.contains(editable))) return false
    if (
      editable instanceof HTMLInputElement ||
      editable instanceof HTMLTextAreaElement ||
      editable instanceof HTMLSelectElement
    ) {
      return true
    }
    return editable.getAttribute('contenteditable') !== 'false'
  }

  function handleRootKeydown(event: KeyboardEvent): void {
    if (ctx.isDestroyed() || event.defaultPrevented) return
    const surface = ctx.getSurface()
    if (
      ctx.hasArrowBend() &&
      !event.isComposing &&
      event.keyCode !== 229 &&
      !isEditableTarget(event.target) &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey
    ) {
      const bend = CANVAS_ARROW_STYLES.find((entry) => entry.key === event.key)
      if (bend) {
        event.preventDefault()
        event.stopPropagation()
        ctx.chooseArrowStyle(bend.value)
        surface?.focus({ preventScroll: true })
        return
      }
    }
    if (event.key !== 'Escape') return
    if (
      ctx.hasEditing() ||
      ctx.hasEditingValue() ||
      (ctx.getCanWrite() && focusedBlockContent(event.target))
    ) {
      return
    }
    if (ctx.hasArrowBend()) {
      event.preventDefault()
      event.stopPropagation()
      ctx.closeArrowBend()
      surface?.focus({ preventScroll: true })
      return
    }
    if (ctx.hasMenu()) {
      event.preventDefault()
      event.stopPropagation()
      ctx.closeMenu()
      surface?.focus({ preventScroll: true })
      return
    }
    if (
      ctx.getCanWrite() &&
      isDrawingTool(ctx.getTool()) &&
      !ctx.getNextPanelCollapsed()
    ) {
      event.preventDefault()
      event.stopPropagation()
      ctx.setNextPanelCollapsed(true)
      surface?.focus({ preventScroll: true })
      return
    }
    if (ctx.getExpanded()) {
      event.preventDefault()
      event.stopPropagation()
      flushNudge()
      if (ctx.hasGesture()) {
        ctx.cancelActiveGesture()
      } else if (ctx.getCanWrite() && isDrawingTool(ctx.getTool())) {
        ctx.setTool(ctx.getPreferredTool())
      } else if (ctx.getSelection().length > 0) {
        ctx.setSelection([])
        restorePreferredTool()
      } else {
        void ctx.toggleExpanded()
      }
      return
    }
    if (ctx.getEntered()) {
      event.preventDefault()
      event.stopPropagation()
      flushNudge()
      if (ctx.hasGesture()) {
        ctx.cancelActiveGesture()
      } else if (ctx.getCanWrite() && isDrawingTool(ctx.getTool())) {
        ctx.setTool(ctx.getPreferredTool())
      } else if (ctx.getSelection().length > 0) {
        ctx.setSelection([])
        restorePreferredTool()
      } else {
        restorePreferredTool()
        ctx.setEntered(false)
      }
      surface?.focus({ preventScroll: true })
    }
  }

  function handleWindowKeydown(event: KeyboardEvent): void {
    if (
      ctx.isDestroyed() ||
      !ctx.getExpanded() ||
      event.key !== 'Escape' ||
      event.defaultPrevented
    ) {
      return
    }
    if (
      ctx.hasEditing() ||
      ctx.hasEditingValue() ||
      (ctx.getCanWrite() && focusedBlockContent(event.target))
    ) {
      return
    }
    if (document.querySelector('dialog:modal, [popover]:popover-open')) return
    event.preventDefault()
    event.stopPropagation()
    flushNudge()
    if (ctx.hasArrowBend()) ctx.closeArrowBend()
    else if (ctx.hasMenu()) ctx.closeMenu()
    else if (
      ctx.getCanWrite() &&
      isDrawingTool(ctx.getTool()) &&
      !ctx.getNextPanelCollapsed()
    ) {
      ctx.setNextPanelCollapsed(true)
    } else if (ctx.hasGesture()) ctx.cancelActiveGesture()
    else if (ctx.getCanWrite() && isDrawingTool(ctx.getTool()))
      ctx.setTool(ctx.getPreferredTool())
    else if (ctx.getSelection().length > 0) {
      ctx.setSelection([])
      restorePreferredTool()
    } else void ctx.toggleExpanded()
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (ctx.isDestroyed()) return
    const content = focusedBlockContent(event.target)
    if (content) {
      handleContentKeydown(event, content)
      return
    }
    if (event.target !== ctx.getSurface()) return
    const handled = () => {
      event.preventDefault()
      event.stopPropagation()
    }
    const command = event.ctrlKey || event.metaKey
    if (event.key === ' ') {
      ctx.setEntered(true)
      ctx.setSpaceHeld(true)
      handled()
      return
    }
    const canWrite = ctx.getCanWrite()
    const selected = ctx.getSelected()
    if (
      (event.key === 'ContextMenu' ||
        (event.key === 'F10' && event.shiftKey)) &&
      (canWrite || ctx.canOpenMenu?.()) &&
      selected[0]
    ) {
      const first = selected[0]
      const at =
        first.shape === 'arrow'
          ? (ctx.getRoutes().get(first.id)?.path[0] ?? { x: 0, y: 0 })
          : { x: first.x + first.width / 2, y: first.y + first.height / 2 }
      const viewport = ctx.getViewport()
      ctx.openMenu({
        x: at.x * viewport.zoom + viewport.x,
        y: at.y * viewport.zoom + viewport.y,
      })
      handled()
      return
    }
    if (event.key === 'Escape') {
      ctx.bumpCreateGeneration()
      flushNudge()
      if (ctx.hasArrowBend()) ctx.closeArrowBend()
      else if (ctx.hasMenu()) ctx.closeMenu()
      else if (
        ctx.getCanWrite() &&
        isDrawingTool(ctx.getTool()) &&
        !ctx.getNextPanelCollapsed()
      ) {
        ctx.setNextPanelCollapsed(true)
      } else if (ctx.hasGesture()) ctx.cancelActiveGesture()
      else if (ctx.getCanWrite() && isDrawingTool(ctx.getTool()))
        ctx.setTool(ctx.getPreferredTool())
      else if (ctx.getSelection().length > 0) {
        ctx.setSelection([])
        restorePreferredTool()
      } else if (ctx.getExpanded()) void ctx.toggleExpanded()
      else if (ctx.getEntered()) {
        restorePreferredTool()
        ctx.setEntered(false)
      } else return
      handled()
      return
    }
    if (event.key.startsWith('Arrow')) {
      if (
        event.key !== 'ArrowLeft' &&
        event.key !== 'ArrowRight' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'ArrowDown'
      ) {
        return
      }
      if (command || event.altKey) return
      const active = ctx.getEntered() || ctx.getExpanded()
      if (selected.length > 0 && canWrite) {
        if (!active) ctx.setEntered(true)
        const step = event.shiftKey ? 10 : 1
        if (event.key === 'ArrowLeft') nudge(-step, 0)
        else if (event.key === 'ArrowRight') nudge(step, 0)
        else if (event.key === 'ArrowUp') nudge(0, -step)
        else nudge(0, step)
        handled()
        return
      }
      if (active) {
        const step = event.shiftKey
          ? CANVAS_KEY_PAN_SHIFT_STEP
          : CANVAS_KEY_PAN_STEP
        if (event.key === 'ArrowLeft') ctx.panBy(step, 0)
        else if (event.key === 'ArrowRight') ctx.panBy(-step, 0)
        else if (event.key === 'ArrowUp') ctx.panBy(0, step)
        else ctx.panBy(0, -step)
        handled()
        return
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        if (event.key === 'ArrowRight') ctx.getOnBlockEnd()?.()
        else ctx.getOnExit()?.(-1, true)
        handled()
        return
      }
      if (
        ctx.getOnExit()?.(event.key === 'ArrowUp' ? -1 : 1) === false &&
        (event.key === 'ArrowUp' || ctx.getOnBlockEnd()?.() !== true)
      ) {
        return
      }
      handled()
      return
    }
    if (command) {
      const key = event.key.toLowerCase()
      if (key === 'a') {
        ctx.setEntered(true)
        ctx.setTool('select')
        ctx.setSelection(ctx.getObjects().map((object) => object.id))
        handled()
      } else if (key === 'g' && canWrite) {
        if (event.shiftKey) ctx.ungroupSelected()
        else ctx.groupSelected()
        handled()
      } else if (key === 'd' && canWrite) {
        void ctx.duplicateSelected()
        handled()
      }
      return
    }
    if (event.altKey) return
    if ((event.key === 'Delete' || event.key === 'Backspace') && canWrite) {
      if (selected.length === 0) return
      ctx.removeSelected()
      handled()
      return
    }
    const single = ctx.getSingle()
    if (event.key === 'Enter' && single && single.shape !== 'arrow') {
      ctx.setEntered(true)
      ctx.startEditing(single)
      handled()
      return
    }
    if (
      event.key === 'Enter' &&
      !event.shiftKey &&
      selected.length === 0 &&
      !ctx.getExpanded()
    ) {
      if (!ctx.getEntered()) ctx.setEntered(true)
      handled()
      return
    }
    const key = event.key.toLowerCase()
    if (key === 'f') {
      ctx.fitToContent()
      handled()
      return
    }
    if (key === 'm' && ctx.toggleMapLayers) {
      ctx.setEntered(true)
      ctx.toggleMapLayers()
      handled()
      return
    }
    if (ctx.hasArrowBend() && canWrite) {
      const bend = CANVAS_ARROW_STYLES.find((entry) => entry.key === key)
      if (bend) {
        ctx.chooseArrowStyle(bend.value)
        handled()
        return
      }
    }
    const pinMode = Boolean(ctx.hasPin?.())
    const addKey = getAddPageKey(pinMode)
    const insKey = getInsertKey(pinMode)
    if (key === addKey && canWrite) {
      ctx.setEntered(true)
      ctx.addFromPage()
      handled()
      return
    }
    if (key === insKey && canWrite && ctx.canInsert()) {
      ctx.setEntered(true)
      ctx.openInsertMenu(true)
      handled()
      return
    }
    const match = getTools(pinMode).find(
      (entry) => entry.key === key || entry.digit === key,
    )
    if (match) {
      ctx.chooseTool(match.tool)
      handled()
    }
  }

  function handleKeyup(event: KeyboardEvent): void {
    if (event.key === ' ') ctx.setSpaceHeld(false)
  }

  function handleEditorKeydown(event: KeyboardEvent): void {
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      ctx.commitEditing(true)
      return
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault()
      ctx.commitEditing(true)
    }
  }

  function handleTitleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      event.stopPropagation()
      ctx.commitEditing(true)
      return
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      ctx.cancelEditing()
      ctx.getSurface()?.focus({ preventScroll: true })
      return
    }
    handleEditorKeydown(event)
  }

  function handleValueEditorKeydown(event: KeyboardEvent): void {
    event.stopPropagation()
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      ctx.closeValueEditor()
    }
  }

  return {
    flushNudge,
    handleKeydownCapture,
    handleRootKeydown,
    handleWindowKeydown,
    handleKeydown,
    handleKeyup,
    handleEditorKeydown,
    handleTitleKeydown,
    handleValueEditorKeydown,
  }
}
