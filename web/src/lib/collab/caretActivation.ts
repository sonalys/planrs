export const CARET_ACTIVATED_EVENT = 'planrs-caret-activated'

const TAP_SLOP_PX = 8

interface SelectionSnapshot {
  anchorNode: Node | null
  anchorOffset: number
  focusNode: Node | null
  focusOffset: number
  collapsed: boolean
}

interface TouchGesture {
  pointerId: number
  startX: number
  startY: number
  moved: boolean
  selection: SelectionSnapshot
}

let publishingSuppressed = false
let gesture: TouchGesture | null = null
let suppressedSelection: SelectionSnapshot | null = null
let guardInstalled = false

function isTouchLike(pointerType: string): boolean {
  return pointerType === 'touch' || pointerType === 'pen'
}

function snapshotSelection(): SelectionSnapshot {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) {
    return {
      anchorNode: null,
      anchorOffset: 0,
      focusNode: null,
      focusOffset: 0,
      collapsed: true,
    }
  }
  return {
    anchorNode: selection.anchorNode,
    anchorOffset: selection.anchorOffset,
    focusNode: selection.focusNode,
    focusOffset: selection.focusOffset,
    collapsed: selection.isCollapsed,
  }
}

function sameSelection(
  left: SelectionSnapshot,
  right: SelectionSnapshot,
): boolean {
  return (
    left.anchorNode === right.anchorNode &&
    left.anchorOffset === right.anchorOffset &&
    left.focusNode === right.focusNode &&
    left.focusOffset === right.focusOffset &&
    left.collapsed === right.collapsed
  )
}

function expandedSelection(snapshot: SelectionSnapshot): boolean {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
    return false
  }
  return !sameSelection(snapshot, snapshotSelection())
}

function activateCaret(): void {
  if (!publishingSuppressed) return
  publishingSuppressed = false
  suppressedSelection = null
  document.dispatchEvent(new CustomEvent(CARET_ACTIVATED_EVENT))
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      'input, textarea, [contenteditable="true"], [contenteditable=""]',
    ) !== null
  )
}

export function caretPublishingAllowed(): boolean {
  return !publishingSuppressed
}

export function installCaretActivationGuard(): () => void {
  if (guardInstalled) return () => {}
  guardInstalled = true
  publishingSuppressed = false
  gesture = null
  suppressedSelection = null

  const onPointerDown = (event: PointerEvent): void => {
    if (event.pointerType === 'mouse') {
      publishingSuppressed = false
      gesture = null
      suppressedSelection = null
      return
    }
    if (!isTouchLike(event.pointerType)) return
    const selection = snapshotSelection()
    publishingSuppressed = true
    suppressedSelection = selection
    gesture = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moved: false,
      selection,
    }
  }

  const onPointerMove = (event: PointerEvent): void => {
    const current = gesture
    if (!current || event.pointerId !== current.pointerId) return
    const dx = event.clientX - current.startX
    const dy = event.clientY - current.startY
    if (dx * dx + dy * dy > TAP_SLOP_PX * TAP_SLOP_PX) current.moved = true
  }

  const onPointerUp = (event: PointerEvent): void => {
    const current = gesture
    if (!current || event.pointerId !== current.pointerId) return
    gesture = null
    if (!current.moved) activateCaret()
  }

  const onPointerCancel = (event: PointerEvent): void => {
    if (!gesture || event.pointerId !== gesture.pointerId) return
    suppressedSelection = gesture.selection
    gesture = null
  }

  const onSelectionChange = (): void => {
    if (!publishingSuppressed || !suppressedSelection) return
    if (expandedSelection(suppressedSelection)) activateCaret()
  }

  const onKeyDown = (event: KeyboardEvent): void => {
    if (
      event.key === 'Shift' ||
      event.key === 'Control' ||
      event.key === 'Alt' ||
      event.key === 'Meta'
    ) {
      return
    }
    if (
      !isTextEntryTarget(event.target) &&
      !isTextEntryTarget(document.activeElement)
    ) {
      return
    }
    activateCaret()
  }

  document.addEventListener('pointerdown', onPointerDown, true)
  document.addEventListener('pointermove', onPointerMove, true)
  document.addEventListener('pointerup', onPointerUp, true)
  document.addEventListener('pointercancel', onPointerCancel, true)
  document.addEventListener('selectionchange', onSelectionChange)
  document.addEventListener('keydown', onKeyDown, true)

  return () => {
    document.removeEventListener('pointerdown', onPointerDown, true)
    document.removeEventListener('pointermove', onPointerMove, true)
    document.removeEventListener('pointerup', onPointerUp, true)
    document.removeEventListener('pointercancel', onPointerCancel, true)
    document.removeEventListener('selectionchange', onSelectionChange)
    document.removeEventListener('keydown', onKeyDown, true)
    guardInstalled = false
    publishingSuppressed = false
    gesture = null
    suppressedSelection = null
  }
}
