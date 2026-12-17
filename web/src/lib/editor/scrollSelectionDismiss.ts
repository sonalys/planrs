import { hideAllRichTextBubbleMenus } from './richTextBubbleMenus'

interface VisibleViewportBounds {
  top: number
  bottom: number
  left: number
  right: number
}

const CLIPPING_OVERFLOW = new Set(['auto', 'scroll', 'hidden', 'clip'])

const TOOLBAR_IGNORE_SELECTOR =
  '.rich-text-toolbar, .rich-text-link-panel, .rich-text-colors, .rich-text-aligns'

function elementFromNode(node: Node | null): Element | null {
  if (!node) return null
  return node instanceof Element ? node : node.parentElement
}

function isTextInputElement(
  element: Element | null,
): element is HTMLInputElement | HTMLTextAreaElement {
  if (!element) return false
  if (element instanceof HTMLTextAreaElement) return true
  if (!(element instanceof HTMLInputElement)) return false
  return (
    element.type === 'text' ||
    element.type === 'search' ||
    element.type === 'url' ||
    element.type === 'email' ||
    element.type === 'tel' ||
    element.type === 'password'
  )
}

export function isScrollTargetIgnored(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(TOOLBAR_IGNORE_SELECTOR) !== null
  )
}

export function scrollTargetAffectsNode(
  target: EventTarget | null,
  node: Node | null,
): boolean {
  if (typeof window === 'undefined') return false
  if (isScrollTargetIgnored(target)) return false
  if (
    target === null ||
    target === window ||
    target === document ||
    target === document.documentElement ||
    target === document.body ||
    target === window.visualViewport
  ) {
    return true
  }
  if (!(target instanceof Element)) return false
  if (!node) return false
  return target === node || target.contains(node)
}

export function visibleScrollViewportBounds(
  anchor: Node | null,
): VisibleViewportBounds {
  if (typeof window === 'undefined') {
    return { top: 0, bottom: 0, left: 0, right: 0 }
  }
  const vv = window.visualViewport
  let left = vv ? vv.offsetLeft : 0
  let top = vv ? vv.offsetTop : 0
  let right =
    left +
    (vv
      ? vv.width
      : window.innerWidth || document.documentElement.clientWidth)
  let bottom =
    top +
    (vv
      ? vv.height
      : window.innerHeight || document.documentElement.clientHeight)

  const anchorElement = elementFromNode(anchor)
  let current = anchorElement
  while (
    current &&
    current !== document.body &&
    current !== document.documentElement
  ) {
    const style = getComputedStyle(current)
    if (style.display !== 'contents') {
      const clipY = CLIPPING_OVERFLOW.has(style.overflowY)
      const clipX = CLIPPING_OVERFLOW.has(style.overflowX)
      if (clipY || clipX) {
        const rect = current.getBoundingClientRect()
        if (rect.width > 0 || rect.height > 0) {
          if (clipY) {
            top = Math.max(top, rect.top)
            bottom = Math.min(bottom, rect.bottom)
          }
          if (clipX) {
            left = Math.max(left, rect.left)
            right = Math.min(right, rect.right)
          }
        }
      }
    }
    current = current.parentElement
  }

  if (anchorElement?.closest('.main')) {
    const topbar = anchorElement
      .closest('.app-shell')
      ?.querySelector<HTMLElement>(':scope > .topbar')
    if (topbar) {
      const topbarRect = topbar.getBoundingClientRect()
      if (
        topbarRect.width > 0 &&
        topbarRect.height > 0 &&
        topbarRect.bottom > top &&
        topbarRect.top < bottom
      ) {
        top = Math.max(top, topbarRect.bottom)
      }
    }
  }

  return { top, bottom, left, right }
}

export function isRectOutsideViewport(
  rect: DOMRect,
  bounds: VisibleViewportBounds,
): boolean {
  if (rect.width === 0 && rect.height === 0) return false
  if (bounds.right <= bounds.left || bounds.bottom <= bounds.top) return false
  return (
    rect.bottom <= bounds.top ||
    rect.top >= bounds.bottom ||
    rect.right <= bounds.left ||
    rect.left >= bounds.right
  )
}

export function dismissSelectionForViewportScroll(
  ownerDom?: HTMLElement | null,
): void {
  hideAllRichTextBubbleMenus()
  if (typeof document === 'undefined' || typeof window === 'undefined') return
  const active = document.activeElement
  const selection = window.getSelection()
  const selectionAnchor =
    selection && selection.rangeCount > 0
      ? selection.getRangeAt(0).commonAncestorContainer
      : null
  const toolbarOwnsActive =
    active instanceof Element &&
    active.closest(TOOLBAR_IGNORE_SELECTOR) !== null
  if (
    ownerDom &&
    active instanceof HTMLElement &&
    active !== document.body &&
    (active === ownerDom || ownerDom.contains(active) || toolbarOwnsActive)
  ) {
    active.blur()
  } else if (
    active instanceof HTMLElement &&
    active !== document.body &&
    (toolbarOwnsActive ||
      isTextInputElement(active) ||
      (selectionAnchor !== null && active.contains(selectionAnchor)))
  ) {
    active.blur()
  }
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
    selection.removeAllRanges()
  }
}

const activeNonTouchPointers = new Set<number>()
let shiftKeyDown = false
let gestureTrackingRefs = 0

function onGesturePointerDown(event: PointerEvent): void {
  if (event.pointerType === 'touch') return
  if (event.button > 0) return
  activeNonTouchPointers.add(event.pointerId)
}

function onGesturePointerEnd(event: PointerEvent): void {
  activeNonTouchPointers.delete(event.pointerId)
}

function onGestureKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Shift') shiftKeyDown = true
}

function onGestureKeyUp(event: KeyboardEvent): void {
  if (event.key === 'Shift' || !event.shiftKey) shiftKeyDown = false
}

function onGestureWindowBlur(): void {
  activeNonTouchPointers.clear()
  shiftKeyDown = false
}

export function trackSelectionGesture(): () => void {
  if (typeof window === 'undefined') return () => {}
  if (gestureTrackingRefs === 0) {
    window.addEventListener('pointerdown', onGesturePointerDown, true)
    window.addEventListener('pointerup', onGesturePointerEnd, true)
    window.addEventListener('pointercancel', onGesturePointerEnd, true)
    window.addEventListener('keydown', onGestureKeyDown, true)
    window.addEventListener('keyup', onGestureKeyUp, true)
    window.addEventListener('blur', onGestureWindowBlur)
  }
  gestureTrackingRefs += 1
  let active = true
  return () => {
    if (!active) return
    active = false
    gestureTrackingRefs = Math.max(0, gestureTrackingRefs - 1)
    if (gestureTrackingRefs === 0) {
      activeNonTouchPointers.clear()
      shiftKeyDown = false
      window.removeEventListener('pointerdown', onGesturePointerDown, true)
      window.removeEventListener('pointerup', onGesturePointerEnd, true)
      window.removeEventListener('pointercancel', onGesturePointerEnd, true)
      window.removeEventListener('keydown', onGestureKeyDown, true)
      window.removeEventListener('keyup', onGestureKeyUp, true)
      window.removeEventListener('blur', onGestureWindowBlur)
    }
  }
}

export function isSelectionGestureActive(): boolean {
  return activeNonTouchPointers.size > 0 || shiftKeyDown
}

export function installScrollSelectionDismiss(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {}
  }

  const releaseGestureTracking = trackSelectionGesture()
  let rafId = 0
  const pendingTargets = new Set<EventTarget>()

  const anyTargetAffectsNode = (
    targets: Set<EventTarget>,
    node: Node | null,
  ): boolean => {
    for (const target of targets) {
      if (scrollTargetAffectsNode(target, node)) return true
    }
    return false
  }

  const checkScrolledSelection = (targets: Set<EventTarget>) => {
    if (isSelectionGestureActive()) return

    const selection = window.getSelection()
    if (selection && selection.rangeCount > 0 && !selection.isCollapsed) {
      const range = selection.getRangeAt(0)
      const anchor = range.commonAncestorContainer
      if (!anyTargetAffectsNode(targets, anchor)) return
      const rect = range.getBoundingClientRect()
      const bounds = visibleScrollViewportBounds(anchor)
      if (isRectOutsideViewport(rect, bounds)) {
        dismissSelectionForViewportScroll()
      }
      return
    }

    const active = document.activeElement
    if (
      isTextInputElement(active) &&
      active.selectionStart !== null &&
      active.selectionEnd !== null &&
      active.selectionStart !== active.selectionEnd &&
      !targets.has(active) &&
      anyTargetAffectsNode(targets, active)
    ) {
      const rect = active.getBoundingClientRect()
      const bounds = visibleScrollViewportBounds(active.parentElement)
      if (isRectOutsideViewport(rect, bounds)) {
        dismissSelectionForViewportScroll(active)
      }
    }
  }

  const scheduleCheck = (target: EventTarget) => {
    if (isScrollTargetIgnored(target)) return
    pendingTargets.add(target)
    if (rafId !== 0) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      const targets = new Set(pendingTargets)
      pendingTargets.clear()
      checkScrolledSelection(targets)
    })
  }

  const onScroll = (event: Event) => {
    scheduleCheck(event.target ?? window)
  }

  const onVisualViewportScroll = () => {
    if (window.visualViewport) scheduleCheck(window.visualViewport)
  }

  window.addEventListener('scroll', onScroll, true)
  window.visualViewport?.addEventListener('scroll', onVisualViewportScroll)

  return () => {
    if (rafId !== 0) cancelAnimationFrame(rafId)
    window.removeEventListener('scroll', onScroll, true)
    window.visualViewport?.removeEventListener('scroll', onVisualViewportScroll)
    releaseGestureTracking()
  }
}
