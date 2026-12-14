import {
  type ImageLayout,
  MIN_IMAGE_DISPLAY_WIDTH,
} from '@/lib/models/page/image'

export const IMAGE_ALIGNMENTS = [
  { value: 'left', label: 'Align left' },
  { value: 'center', label: 'Align centre' },
  { value: 'right', label: 'Align right' },
] as const

type ImageAlignmentChoice = (typeof IMAGE_ALIGNMENTS)[number]['value']

const MIN_WIDTH_PERCENT = 10
export const MAX_WIDTH_PERCENT = 100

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

  factor: number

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
  let gesture = 0

  let resizing: ActiveResize | null = null

  async function storeLayout(layout: ImageLayout): Promise<void> {
    const mine = gesture
    try {
      await callbacks.onLayout()?.(layout)
    } finally {
      if (mine === gesture && !resizing) callbacks.setDraftWidth(null)
    }
  }

  function startResize(event: PointerEvent): void {
    if (!callbacks.isEditable() || event.button !== 0 || !event.isPrimary)
      return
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

  function resetSize(): void {
    callbacks.setDraftWidth(null)
    callbacks
      .getFigure()
      ?.querySelector<HTMLElement>('.image-block-focus')
      ?.focus({ preventScroll: true })
    void storeLayout({ displayWidth: null })
  }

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
