import {
  type ImageLayout,
  MIN_IMAGE_DISPLAY_WIDTH,
} from '@/lib/models/page/image'

/** FR-IMAGE-046: the choices of the layout panel, as the canvas has them. */
export const IMAGE_ALIGNMENTS = [
  { value: 'left', label: 'Align left' },
  { value: 'center', label: 'Align centre' },
  { value: 'right', label: 'Align right' },
] as const

type ImageAlignmentChoice = (typeof IMAGE_ALIGNMENTS)[number]['value']

/** FR-IMAGE-047: the width slider, in percent of the page column. */
const MIN_WIDTH_PERCENT = 10
export const MAX_WIDTH_PERCENT = 100

/**
 * FR-IMAGE-043: the widest the image may be, the content width of the box
 * that holds its block (the page column).
 */
export function measureImageColumnWidth(figure: HTMLElement | null): number {
  const block = figure?.closest<HTMLElement>('[data-page-section]') ?? figure
  const holder = block?.parentElement
  if (!holder) return figure?.getBoundingClientRect().width ?? 0
  const style = getComputedStyle(holder)
  const padding =
    (Number.parseFloat(style.paddingInlineStart) || 0) +
    (Number.parseFloat(style.paddingInlineEnd) || 0)
  return Math.max(MIN_IMAGE_DISPLAY_WIDTH, holder.clientWidth - padding)
}

/** The width the image is shown at now, in pixels. */
function measureCurrentImageWidth(
  figure: HTMLElement | null,
  fallback: number | undefined,
): number {
  const shown = figure?.querySelector<HTMLElement>('.image-block-focus')
  return shown?.getBoundingClientRect().width ?? fallback ?? 0
}

function clampImageWidth(value: number, column: number): number {
  return Math.round(
    Math.min(
      Math.max(value, MIN_IMAGE_DISPLAY_WIDTH),
      Math.max(column, MIN_IMAGE_DISPLAY_WIDTH),
    ),
  )
}

/**
 * FR-IMAGE-047: the slider starts at 10 percent, or at the smallest width
 * an image takes (48 pixels) on a narrow column.
 */
export function computeMinWidthPercent(sliderColumn: number): number {
  return sliderColumn
    ? Math.min(
        MAX_WIDTH_PERCENT,
        Math.max(
          MIN_WIDTH_PERCENT,
          Math.ceil((MIN_IMAGE_DISPLAY_WIDTH / sliderColumn) * 100),
        ),
      )
    : MIN_WIDTH_PERCENT
}

export function computeWidthPercent(
  sliderColumn: number,
  shownWidth: number | undefined,
  minPercent: number,
): number {
  if (!sliderColumn || !shownWidth) return MAX_WIDTH_PERCENT
  return Math.min(
    MAX_WIDTH_PERCENT,
    Math.max(
      minPercent,
      Math.round((Math.min(shownWidth, sliderColumn) / sliderColumn) * 100),
    ),
  )
}

interface ActiveResize {
  pointerId: number
  startX: number
  startWidth: number
  column: number
  /** How the width follows the pointer: both sides of a centred image. */
  factor: number
  /** The pointer moved; a press that did not move resizes nothing. */
  moved: boolean
}

interface ImageResizeCallbacks {
  isEditable: () => boolean
  getAlign: () => ImageAlignmentChoice
  getFigure: () => HTMLElement | null
  getFallbackWidth: () => number | undefined
  getDraftWidth: () => number | null
  setDraftWidth: (width: number | null) => void
  onLayout: () => ((layout: ImageLayout) => unknown) | undefined
}

interface ImageResizeController {
  startResize: (event: PointerEvent) => void
  moveResize: (event: PointerEvent) => void
  endResize: (event: PointerEvent) => void
  cancelResize: () => void
  slideWidth: (percent: number, column: number) => void
  commitSlider: () => void
  resetSize: () => void
  chooseAlign: (value: ImageAlignmentChoice) => void
}

export function createImageResizeController(
  callbacks: ImageResizeCallbacks,
): ImageResizeController {
  /**
   * Counts the resize gestures, so a store that settles late leaves the
   * draft of a gesture that started after it alone.
   */
  let gesture = 0
  /** A resize under way with the handle (FR-IMAGE-043). */
  let resizing: ActiveResize | null = null

  /**
   * FR-IMAGE-044: store a layout once, then show what is stored; the draft
   * width stays on screen until then, so the image does not jump back.
   */
  async function storeLayout(layout: ImageLayout): Promise<void> {
    const mine = gesture
    try {
      await callbacks.onLayout()?.(layout)
    } finally {
      if (mine === gesture && !resizing) callbacks.setDraftWidth(null)
    }
  }

  function startResize(event: PointerEvent): void {
    if (!callbacks.isEditable() || event.button !== 0 || !event.isPrimary) return
    // No text selection, no block selection, and no drag of the block.
    event.preventDefault()
    event.stopPropagation()
    const handle = event.currentTarget as HTMLElement
    const align = callbacks.getAlign()
    gesture += 1
    resizing = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: measureCurrentImageWidth(
        callbacks.getFigure(),
        callbacks.getFallbackWidth(),
      ),
      column: measureImageColumnWidth(callbacks.getFigure()),
      factor: align === 'center' ? 2 : align === 'right' ? -1 : 1,
      moved: false,
    }
    handle.setPointerCapture(event.pointerId)
  }

  function moveResize(event: PointerEvent): void {
    const current = resizing
    if (!current || event.pointerId !== current.pointerId) return
    event.preventDefault()
    const dx = event.clientX - current.startX
    if (!current.moved && Math.abs(dx) < 2) return
    current.moved = true
    callbacks.setDraftWidth(
      clampImageWidth(current.startWidth + dx * current.factor, current.column),
    )
  }

  function endResize(event: PointerEvent): void {
    const current = resizing
    if (!current || event.pointerId !== current.pointerId) return
    resizing = null
    const next = callbacks.getDraftWidth()
    // FR-IMAGE-044: one write, when the handle is let go; a press that did
    // not move, or came back where it started, changes nothing.
    if (
      !current.moved ||
      next === null ||
      next === Math.round(current.startWidth)
    ) {
      callbacks.setDraftWidth(null)
      return
    }
    void storeLayout({ displayWidth: next })
  }

  /** A gesture the browser took away (a cancel) changes nothing. */
  function cancelResize(): void {
    if (!resizing) return
    resizing = null
    callbacks.setDraftWidth(null)
  }

  function slideWidth(percent: number, column: number): void {
    gesture += 1
    callbacks.setDraftWidth(clampImageWidth((percent / 100) * column, column))
  }

  function commitSlider(): void {
    const next = callbacks.getDraftWidth()
    if (next === null) return
    void storeLayout({ displayWidth: next })
  }

  /**
   * FR-IMAGE-047: the natural size again. The button goes away with the
   * stored width, so focus moves to the image first and the panel stays
   * (FR-IMAGE-045).
   */
  function resetSize(): void {
    callbacks.setDraftWidth(null)
    callbacks
      .getFigure()
      ?.querySelector<HTMLElement>('.image-block-focus')
      ?.focus({ preventScroll: true })
    void storeLayout({ displayWidth: null })
  }

  /** FR-IMAGE-046 */
  function chooseAlign(value: ImageAlignmentChoice): void {
    if (value === callbacks.getAlign()) return
    void storeLayout({ align: value })
  }

  return {
    startResize,
    moveResize,
    endResize,
    cancelResize,
    slideWidth,
    commitSlider,
    resetSize,
    chooseAlign,
  }
}
