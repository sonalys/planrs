import { htmlIsLoneLink } from '@/lib/editor/clipboardHtml'
import { transferImageFiles } from '@/lib/editor/imageFiles'
import {
  type ArrowRoute,
  CANVAS_ARROW_STYLES,
  type CanvasArrowStyle,
  type CanvasObject,
  type Point,
  toCanvasPoint,
  type Viewport,
  withGroups,
} from '@/lib/models/canvas/canvas'
import type { CanvasObjectId } from '@/lib/models/ids'
import { loneLink } from '@/lib/models/page/link'
import { type Draft, isLocked, type Tool } from './canvasGestures'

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

export const ADD_PAGE_KEY = '7'

export const INSERT_KEY = '8'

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
  setTool: (next: Tool) => void
  getShapeTool: () => boolean
  getNextPanelCollapsed: () => boolean
  setNextPanelCollapsed: (next: boolean) => void
  setSpaceHeld: (held: boolean) => void
  getViewport: () => Viewport
  viewCenter: () => Point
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
  isRecentMiddleClick: () => boolean
  openMenu: (screen: Point) => void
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
  getOnPasteFiles: () => ((files: File[], at: Point) => void) | undefined
  getOnPasteLink: () => ((href: string, at: Point) => void) | undefined
}

export function createCanvasKeyboardController(ctx: CanvasKeyboardContext) {
  let nudgeTimer: ReturnType<typeof setTimeout> | null = null
  const prosemirrorPlainEscapes = new WeakSet<KeyboardEvent>()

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
    const next = { ...ctx.getDrafts() }
    for (const object of ctx.getSelected()) {
      if (object.shape === 'arrow') {
        if (object.points.length === 0) continue
        next[object.id] = {
          points: object.points.map((entry) => ({
            x: entry.x + dx,
            y: entry.y + dy,
          })),
        }
        continue
      }
      if (isLocked(object, 'x') && isLocked(object, 'y')) continue
      next[object.id] = { x: object.x + dx, y: object.y + dy }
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
    return (
      target.closest('input, textarea, select, [contenteditable="true"]') !==
      null
    )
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
    if (event.target === surface) return
    if (
      ctx.hasEditing() ||
      ctx.hasEditingValue() ||
      focusedBlockContent(event.target)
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
      (ctx.getShapeTool() || ctx.getTool() === 'arrow') &&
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
      } else if (ctx.getTool() !== 'select') {
        ctx.setTool('select')
      } else if (ctx.getSelection().length > 0) {
        ctx.setSelection([])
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
      } else if (ctx.getTool() !== 'select') {
        ctx.setTool('select')
      } else if (ctx.getSelection().length > 0) {
        ctx.setSelection([])
      } else {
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
    if (event.target instanceof Node && ctx.getRoot()?.contains(event.target)) {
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
      (ctx.getShapeTool() || ctx.getTool() === 'arrow') &&
      !ctx.getNextPanelCollapsed()
    ) {
      ctx.setNextPanelCollapsed(true)
    } else if (ctx.hasGesture()) ctx.cancelActiveGesture()
    else if (ctx.getTool() !== 'select') ctx.setTool('select')
    else if (ctx.getSelection().length > 0) ctx.setSelection([])
    else void ctx.toggleExpanded()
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
      canWrite &&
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
        (ctx.getShapeTool() || ctx.getTool() === 'arrow') &&
        !ctx.getNextPanelCollapsed()
      ) {
        ctx.setNextPanelCollapsed(true)
      } else if (ctx.hasGesture()) ctx.cancelActiveGesture()
      else if (ctx.getTool() !== 'select') ctx.setTool('select')
      else if (ctx.getSelection().length > 0) ctx.setSelection([])
      else if (ctx.getExpanded()) void ctx.toggleExpanded()
      else if (ctx.getEntered()) ctx.setEntered(false)
      else return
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
    if (ctx.hasArrowBend() && canWrite) {
      const bend = CANVAS_ARROW_STYLES.find((entry) => entry.key === key)
      if (bend) {
        ctx.chooseArrowStyle(bend.value)
        handled()
        return
      }
    }
    if (key === ADD_PAGE_KEY && canWrite) {
      ctx.setEntered(true)
      ctx.addFromPage()
      handled()
      return
    }
    if (key === INSERT_KEY && canWrite && ctx.canInsert()) {
      ctx.setEntered(true)
      ctx.openInsertMenu(true)
      handled()
      return
    }
    const match = TOOLS.find(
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
  function handlePaste(event: ClipboardEvent): void {
    if (
      event.target !== ctx.getSurface() ||
      ctx.hasEditing() ||
      !ctx.getCanWrite()
    ) {
      return
    }
    if (ctx.isRecentMiddleClick()) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    const data = event.clipboardData
    const at = toCanvasPoint(ctx.getViewport(), ctx.viewCenter())
    const files = transferImageFiles(data)
    if (files.length > 0) {
      const onpastefiles = ctx.getOnPasteFiles()
      if (!onpastefiles) return
      event.preventDefault()
      event.stopPropagation()
      onpastefiles(files, at)
      return
    }
    const href = loneLink(data?.getData('text/plain') ?? '')
    const onpastelink = ctx.getOnPasteLink()
    if (!href || !onpastelink) return
    const html = data?.getData('text/html') ?? ''
    if (html && !htmlIsLoneLink(html, href)) return
    event.preventDefault()
    event.stopPropagation()
    onpastelink(href, at)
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
    handlePaste,
  }
}
