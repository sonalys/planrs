import { type PageHeading, pageHeadings } from '@/lib/navigation/pageHeadings'

export type TocHeading = PageHeading

interface TocScannerCallbacks {
  getHeadings: () => readonly TocHeading[]
  setHeadings: (next: TocHeading[]) => void
  getActiveIndex: () => number
  setActiveIndex: (next: number) => void
  setScrollbarWidth: (next: number) => void
  setOverlayScrollbar?: (next: boolean) => void
}

const OVERLAY_SCROLLBAR_CLEARANCE = 14

interface TocScanner {
  scan: () => void
  markCurrent: () => void
  captureCaretPlaceInView: () => void
  goTo: (
    index: number,
    onopen?: (blockId: string, element: HTMLElement) => void,
  ) => boolean
  observePage: (waitReady: () => Promise<void>) => () => void
  observeSelection: () => () => void
  observeScrollAndResize: () => () => void
}

function selectionPlace(selection: Selection | null): Node | null {
  const node = selection?.focusNode ?? null
  const page = document.querySelector<HTMLElement>('.page')
  if (!selection || !node || !page?.contains(node)) return null
  return node.nodeType === Node.ELEMENT_NODE
    ? (node.childNodes[selection.focusOffset] ?? node.lastChild ?? node)
    : node
}

function caretPlaceInView(): Node | null {
  const caret = selectionPlace(document.getSelection())
  const host = document.querySelector<HTMLElement>('.main')
  if (!caret || !host) return null
  const element =
    caret instanceof Element ? caret : (caret.parentElement ?? null)
  if (!element) return null
  const rect = element.getBoundingClientRect()
  const view = host.getBoundingClientRect()
  return rect.bottom > view.top + 44 && rect.top < view.bottom ? caret : null
}

function headingsEqual(
  previous: readonly TocHeading[],
  next: readonly TocHeading[],
): boolean {
  return (
    previous.length === next.length &&
    next.every(
      (heading, index) =>
        previous[index]?.element === heading.element &&
        previous[index]?.text === heading.text &&
        previous[index]?.level === heading.level &&
        previous[index]?.blockId === heading.blockId,
    )
  )
}

function activeHeadingIndexForNode(
  headings: readonly TocHeading[],
  target: Node | null,
): number {
  if (!target) return -1
  let next = -1
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]
    if (!heading?.element.isConnected) continue
    if (
      heading.element === target ||
      target.compareDocumentPosition(heading.element) &
        Node.DOCUMENT_POSITION_PRECEDING
    ) {
      next = index
    } else {
      break
    }
  }
  return next
}

function activeHeadingIndexForScroll(
  headings: readonly TocHeading[],
  host: HTMLElement,
): number {
  if (headings.length === 0) return -1
  const threshold = host.getBoundingClientRect().top + 90
  const atBottom = host.scrollTop + host.clientHeight >= host.scrollHeight - 2
  let next = -1
  for (let index = 0; index < headings.length; index += 1) {
    const heading = headings[index]
    if (!heading?.element.isConnected) continue
    if (heading.element.getBoundingClientRect().top <= threshold) {
      next = index
    } else {
      break
    }
  }
  if (next === -1) next = 0
  if (atBottom) next = headings.length - 1
  return next
}

export function createTocScanner(callbacks: TocScannerCallbacks): TocScanner {
  let observer: MutationObserver | null = null
  let focusTarget: HTMLElement | null = null
  let focusHandler: ((event: FocusEvent) => void) | null = null
  let scanTimer: ReturnType<typeof setTimeout> | null = null
  let frame = 0
  let lastScrollbarWidth = 0
  let lastOverlayScrollbar = false
  let place: Node | null = null
  let choosing = false
  let choosingTimer: ReturnType<typeof setTimeout> | null = null

  function endChoosing(): void {
    choosing = false
    if (choosingTimer !== null) clearTimeout(choosingTimer)
    choosingTimer = null
  }

  function measureScrollbar(): void {
    const host = document.querySelector<HTMLElement>('.main')
    if (!host) return
    const layoutScrollbar = Math.max(0, host.offsetWidth - host.clientWidth)
    const hasVerticalScroll =
      host.scrollHeight > host.clientHeight &&
      /auto|scroll/.test(getComputedStyle(host).overflowY)
    const desktop =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      !window.matchMedia('(max-width: 860px)').matches
    const overlay = layoutScrollbar === 0 && hasVerticalScroll && desktop
    const next = overlay ? OVERLAY_SCROLLBAR_CLEARANCE : layoutScrollbar
    if (next !== lastScrollbarWidth) {
      lastScrollbarWidth = next
      callbacks.setScrollbarWidth(next)
    }
    if (overlay !== lastOverlayScrollbar) {
      lastOverlayScrollbar = overlay
      callbacks.setOverlayScrollbar?.(overlay)
    }
  }

  function updateActiveFromNode(target: Node | null): void {
    const next = activeHeadingIndexForNode(callbacks.getHeadings(), target)
    if (next !== -1 && next !== callbacks.getActiveIndex()) {
      callbacks.setActiveIndex(next)
    }
  }

  function markCurrent(): void {
    if (place?.isConnected) {
      updateActiveFromNode(place)
      return
    }
    const host = document.querySelector<HTMLElement>('.main')
    if (!host) return
    const list = callbacks.getHeadings()
    if (list.length === 0) {
      callbacks.setActiveIndex(-1)
      return
    }
    const next = activeHeadingIndexForScroll(list, host)
    if (next !== callbacks.getActiveIndex()) callbacks.setActiveIndex(next)
  }

  function updateActive(): void {
    if (frame !== 0) return
    frame = requestAnimationFrame(() => {
      frame = 0
      markCurrent()
    })
  }

  function scan(): void {
    measureScrollbar()
    const page = document.querySelector<HTMLElement>('.page')
    if (!page) {
      callbacks.setHeadings([])
      callbacks.setActiveIndex(-1)
      return
    }
    const next = pageHeadings(page)
    if (!headingsEqual(callbacks.getHeadings(), next)) {
      callbacks.setHeadings(next)
    }
    if (next.length === 0) {
      callbacks.setActiveIndex(-1)
    } else if (place?.isConnected) {
      updateActiveFromNode(place)
    } else {
      requestAnimationFrame(updateActive)
    }
  }

  function scheduleScan(): void {
    if (scanTimer !== null) return
    scanTimer = setTimeout(() => {
      scanTimer = null
      scan()
    }, 120)
  }

  function captureCaretPlaceInView(): void {
    const caret = caretPlaceInView()
    if (caret) place = caret
  }

  function goTo(
    index: number,
    onopen?: (blockId: string, element: HTMLElement) => void,
  ): boolean {
    const heading = callbacks.getHeadings()[index]
    if (!heading) return false
    place = heading.element
    choosing = true
    if (choosingTimer !== null) clearTimeout(choosingTimer)
    choosingTimer = setTimeout(endChoosing, 1000)
    if (onopen && heading.blockId !== '') {
      onopen(heading.blockId, heading.element)
      callbacks.setActiveIndex(index)
      return true
    }
    const host = document.querySelector<HTMLElement>('.main')
    if (!host) return false
    const top =
      heading.element.getBoundingClientRect().top -
      host.getBoundingClientRect().top +
      host.scrollTop -
      72
    host.scrollTo({ top: Math.max(0, top), behavior: 'smooth' })
    callbacks.setActiveIndex(index)
    return true
  }

  function observePage(waitReady: () => Promise<void>): () => void {
    let disposed = false
    void waitReady().then(() => {
      if (disposed) return
      scan()
      const page = document.querySelector<HTMLElement>('.page')
      observer?.disconnect()
      observer = null
      if (!page) return
      observer = new MutationObserver(scheduleScan)
      observer.observe(page, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['data-heading-level'],
      })
      const onFocusIn = (event: FocusEvent) => {
        if (!(event.target instanceof Node)) return
        place = event.target
        updateActiveFromNode(place)
      }
      page.addEventListener('focusin', onFocusIn)
      focusTarget = page
      focusHandler = onFocusIn
    })
    return () => {
      disposed = true
      if (focusTarget && focusHandler) {
        focusTarget.removeEventListener('focusin', focusHandler)
      }
      focusTarget = null
      focusHandler = null
      observer?.disconnect()
      observer = null
      if (scanTimer !== null) {
        clearTimeout(scanTimer)
        scanTimer = null
      }
      if (frame !== 0) {
        cancelAnimationFrame(frame)
        frame = 0
      }
    }
  }

  function observeSelection(): () => void {
    const onSelectionChange = () => {
      const caret = selectionPlace(document.getSelection())
      if (!caret) return
      place = caret
      updateActiveFromNode(place)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () =>
      document.removeEventListener('selectionchange', onSelectionChange)
  }

  function observeScrollAndResize(): () => void {
    const host = document.querySelector<HTMLElement>('.main')
    const onScroll = () => {
      if (choosing) {
        if (choosingTimer !== null) clearTimeout(choosingTimer)
        choosingTimer = setTimeout(endChoosing, 250)
        return
      }
      place = null
      updateActive()
    }
    const onUserScroll = () => {
      if (choosing) endChoosing()
    }
    const onResize = () => measureScrollbar()
    measureScrollbar()
    host?.addEventListener('scroll', onScroll, { passive: true })
    host?.addEventListener('scrollend', endChoosing)
    host?.addEventListener('wheel', onUserScroll, { passive: true })
    host?.addEventListener('touchstart', onUserScroll, { passive: true })
    window.addEventListener('resize', onResize)
    let resizeFrame = 0
    const scheduleMeasure = () => {
      if (resizeFrame !== 0) return
      if (typeof requestAnimationFrame === 'function') {
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = 0
          measureScrollbar()
        })
      } else {
        measureScrollbar()
      }
    }
    const resize =
      typeof ResizeObserver === 'function' && host
        ? new ResizeObserver(scheduleMeasure)
        : null
    if (host) {
      resize?.observe(host)
      const content =
        host.querySelector<HTMLElement>('.page') ?? host.firstElementChild
      if (content) resize?.observe(content)
    }
    return () => {
      host?.removeEventListener('scroll', onScroll)
      host?.removeEventListener('scrollend', endChoosing)
      host?.removeEventListener('wheel', onUserScroll)
      host?.removeEventListener('touchstart', onUserScroll)
      window.removeEventListener('resize', onResize)
      if (resizeFrame !== 0 && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(resizeFrame)
      }
      resize?.disconnect()
      endChoosing()
    }
  }

  return {
    scan,
    markCurrent,
    captureCaretPlaceInView,
    goTo,
    observePage,
    observeSelection,
    observeScrollAndResize,
  }
}
