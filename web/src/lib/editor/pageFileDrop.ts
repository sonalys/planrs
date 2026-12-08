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

/**
 * Page-level image file drag/drop preview and browser navigation guard
 * (FR-IMAGE-003, FR-IMAGE-004, FR-IMAGE-050–FR-IMAGE-058).
 */
export function createPageFileDrop(deps: PageFileDropDeps) {
  /** File drags over the page that reached the page (FR-IMAGE-053). */
  const fileDragsSeen = new WeakSet<DragEvent>()
  let fileDropPreviewClear: ReturnType<typeof setTimeout> | null = null

  /**
   * FR-IMAGE-003: whether a drag is over the page's blocks, or over the page
   * body below the last one, where image files may be dropped.
   */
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

  /**
   * FR-IMAGE-053: a block that takes dropped files itself, such as a canvas,
   * keeps the drag from the page. Once the browser has handed the drag to
   * everyone, a drag the page did not see hides the preview, before the next
   * frame shows it.
   */
  function noteFileDragOver(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    requestAnimationFrame(() => {
      if (!fileDragsSeen.has(event)) hideFileDropPreview()
    })
  }

  /**
   * FR-IMAGE-056: a drop anywhere ends the drag, also one that a block which
   * takes dropped files itself keeps from the page. The page editor takes
   * the preview's place first, while the drop is handed around.
   */
  function noteFileDrop(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    requestAnimationFrame(hideFileDropPreview)
  }

  /**
   * FR-IMAGE-056: the drag left what it was over. A drag that moves on is
   * over something else at once, which keeps the preview; one that left the
   * window or was cancelled is over nothing, and the preview goes.
   */
  function leaveFileDrag(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    if (fileDropPreviewClear !== null) clearTimeout(fileDropPreviewClear)
    fileDropPreviewClear = setTimeout(hideFileDropPreview, 60)
  }

  /**
   * FR-IMAGE-050–FR-IMAGE-054, FR-IMAGE-058: show where a drop at the
   * pointer would add the dragged image files, or hide the preview when it
   * would add none.
   */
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
    // Between blocks and in the page's own margin the pointer is beside
    // them, not on any text.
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

  /**
   * FR-IMAGE-004: a file dragged over the app outside the page may not be
   * dropped there, so the browser never leaves the app to open it. The page
   * editor takes image files dropped onto its text itself; the page takes
   * them over its blocks and below them (FR-IMAGE-003).
   */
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

  /**
   * FR-IMAGE-003: image files dropped onto a block (whose frame keeps the
   * drop from the page editor) go right after that block, and dropped below
   * the last block they go at the end. A drop the page editor took on its
   * text is already handled. A drop on the text inside a block, such as a
   * checklist entry, which that text refuses, goes where the preview stands
   * (FR-IMAGE-055).
   */
  function guardFileDrop(event: DragEvent): void {
    if (!carriesFiles(event.dataTransfer)) return
    const handle = pageEditorHandle(deps.getFlowSelectionHandles())
    // Only the text inside a block of the page refuses files it then leaves
    // to the page; anything else that took the drop keeps it.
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
    // FR-IMAGE-056: whatever took the drop, the drag is over.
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
