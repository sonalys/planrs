export const LONG_PRESS_MS = 500
const LONG_PRESS_SLOP = 10

export interface LongPressOptions<T> {
  accept: (target: Element, event: PointerEvent) => T | null

  onLongPress: (held: T) => void
}

interface Press<T> {
  id: number
  x: number
  y: number
  started: number
  held: T
  timer: ReturnType<typeof setTimeout>
}

export function watchLongPress<T>(
  root: HTMLElement,
  options: LongPressOptions<T>,
): () => void {
  let press: Press<T> | null = null
  let held = false
  let heldClearTimer: ReturnType<typeof setTimeout> | null = null

  function clearHeldTimer(): void {
    if (heldClearTimer !== null) {
      clearTimeout(heldClearTimer)
      heldClearTimer = null
    }
  }

  function cancel(): void {
    if (press) clearTimeout(press.timer)
    press = null
  }

  function hold(): void {
    if (!press) return
    const target = press.held
    cancel()
    clearHeldTimer()
    held = true
    const selection = window.getSelection()
    if (
      selection &&
      !selection.isCollapsed &&
      selection.anchorNode &&
      root.contains(selection.anchorNode)
    ) {
      selection.collapseToEnd()
    }
    options.onLongPress(target)
  }

  function down(event: PointerEvent): void {
    held = false
    clearHeldTimer()
    cancel()
    if (event.pointerType === 'mouse' || !event.isPrimary) return
    if (!(event.target instanceof Element)) return
    const target = options.accept(event.target, event)
    if (target === null) return
    press = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      started: performance.now(),
      held: target,
      timer: setTimeout(hold, LONG_PRESS_MS),
    }
  }

  function move(event: PointerEvent): void {
    if (!press || event.pointerId !== press.id) return
    const distance = Math.hypot(
      event.clientX - press.x,
      event.clientY - press.y,
    )
    if (distance > LONG_PRESS_SLOP) cancel()
  }

  function up(event: PointerEvent): void {
    if (press && event.pointerId === press.id) cancel()
    if (held) {
      clearHeldTimer()
      heldClearTimer = setTimeout(() => {
        held = false
        heldClearTimer = null
      }, 400)
    }
  }

  function contextmenu(event: Event): void {
    if (press) {
      event.preventDefault()
      hold()
    } else if (held) {
      event.preventDefault()
    }
  }

  function click(event: MouseEvent): void {
    if (!held) return
    held = false
    clearHeldTimer()
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  function selectstart(event: Event): void {
    const late =
      press !== null && performance.now() - press.started > LONG_PRESS_MS - 150
    if (
      (held || late) &&
      event.target instanceof Node &&
      root.contains(event.target)
    ) {
      event.preventDefault()
    }
  }

  const capture = { capture: true }
  root.addEventListener('pointerdown', down, capture)
  root.addEventListener('pointermove', move, capture)
  root.addEventListener('pointerup', up, capture)
  root.addEventListener('pointercancel', up, capture)
  root.addEventListener('contextmenu', contextmenu, capture)
  root.addEventListener('click', click, capture)
  document.addEventListener('selectstart', selectstart, capture)
  window.addEventListener('scroll', cancel, capture)
  return () => {
    cancel()
    clearHeldTimer()
    root.removeEventListener('pointerdown', down, capture)
    root.removeEventListener('pointermove', move, capture)
    root.removeEventListener('pointerup', up, capture)
    root.removeEventListener('pointercancel', up, capture)
    root.removeEventListener('contextmenu', contextmenu, capture)
    root.removeEventListener('click', click, capture)
    document.removeEventListener('selectstart', selectstart, capture)
    window.removeEventListener('scroll', cancel, capture)
  }
}
