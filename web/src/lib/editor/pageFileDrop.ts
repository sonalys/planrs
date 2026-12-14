import {
  carriesFiles,
  draggedImageCount,
  transferImageFiles,
} from './imageFiles'
import { pageEditorHandle } from './pageSelectionBridge'
import type { RichTextSelectionHandle } from './richTextSelection'

interface PageFileDropDeps {
  getBridgeElement: () => HTMLDivElement | null
  isPageCanWrite: () => boolean
  getFlowSelectionHandles: () => ReadonlyMap<string, RichTextSelectionHandle>
}

export function createPageFileDrop(deps: PageFileDropDeps) {
  const fileDragsSeen = new WeakSet<DragEvent>()
  let fileDropPreviewClear: ReturnType<typeof setTimeout> | null = null

  function overPageBody(event: DragEvent): boolean {
    const element = deps.getBridgeElement()
    if (!deps.isPageCanWrite() || !element) return false
    if (event.target instanceof Node && element.contains(event.target)) {
      return true
    }
    const box = element.getBoundingClientRect()
    return (
      box.width > 0 &&
      event.clientY >= box.bottom &&
      event.clientX >= box.left &&
      event.clientX <= box.right
    )
  }

  function hideFileDropPreview(): void {
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = null
    pageEditorHandle(deps.getFlowSelectionHandles())?.previewFileDrop?.(null)
  }

  function noteFileDragOver(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    requestAnimationFrame(() => {
      if (!fileDragsSeen.has(event)) hideFileDropPreview()
    })
  }

  function noteFileDrop(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    requestAnimationFrame(hideFileDropPreview)
  }

  function leaveFileDrag(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = setTimeout(hideFileDropPreview, 60)
  }

  function previewFileDrop(
    event: DragEvent,
    handle: RichTextSelectionHandle | null,
    onPage: boolean,
  ): void {
    fileDragsSeen.add(event)
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = null
    if (!handle?.previewFileDrop) return
    const count = draggedImageCount(event.dataTransfer)
    if (count === 0 || !onPage) {
      handle.previewFileDrop(null)
      return
    }
    const target = event.target instanceof Element ? event.target : null
    const text = target?.closest('.flow-section')
    handle.previewFileDrop({
      count,
      x: event.clientX,
      y: event.clientY,
      over: target?.closest('[data-image-drop-preview]')
        ? 'preview'
        : text &&
            handle.dom.contains(text) &&
            !target?.closest('[data-section-widget-frame]')
          ? 'text'
          : 'block',
    })
  }

  function guardFileDragOver(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    const handle = pageEditorHandle(deps.getFlowSelectionHandles())
    const onPage = overPageBody(event)
    previewFileDrop(event, handle, onPage)
    if (event.defaultPrevented) return
    event.preventDefault()
    const target = event.target instanceof Element ? event.target : null
    const editable = target?.closest('[contenteditable="true"]')
    const accepted =
      editable?.closest('[data-flow-editor]') || (onPage && handle !== null)
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = accepted ? 'copy' : 'none'
    }
  }

  function guardFileDrop(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    const handle = pageEditorHandle(deps.getFlowSelectionHandles())
    const target = event.target instanceof Element ? event.target : null
    const refusedInBlock =
      !!handle?.showsFileDropPreview?.() &&
      !!target?.closest('[data-section-widget-frame]') &&
      handle.dom.contains(target)
    if (event.defaultPrevented && !refusedInBlock) {
      hideFileDropPreview()
      return
    }
    event.preventDefault()
    const files = transferImageFiles(event.dataTransfer)
    if (files.length > 0 && overPageBody(event)) {
      handle?.dropFiles?.(files, event.clientY)
    }
    hideFileDropPreview()
  }

  function dispose(): void {
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = null
  }

  return {
    noteFileDragOver,
    guardFileDragOver,
    leaveFileDrag,
    hideFileDropPreview,
    guardFileDrop,
    noteFileDrop,
    dispose,
  }
}
