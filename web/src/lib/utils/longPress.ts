/**
 * Press and hold on a touch screen (FR-LINK-050, FR-LINK-051, FR-LINK-055).
 *
 * A finger that rests on an accepted element for `LONG_PRESS_MS` without
 * moving more than `LONG_PRESS_SLOP` pixels holds it. iOS Safari fires no
 * `contextmenu` for that, so the hold is timed from pointer events; where a
 * browser does fire `contextmenu` for it (Android), that counts as the hold
 * too and the browser's own menu is called off. After a hold, the click the
 * release makes and the text selection the browser would start are called
 * off, so a held link does not open. A mouse never holds: it has its own
 * menus and hover.
 */
export const LONG_PRESS_MS = 500
const LONG_PRESS_SLOP = 10

export interface LongPressOptions<T> {
  /** What a press on `target` would hold, or null when it holds nothing. */
  accept: (target: Element) => T | null
  /** The finger held `held`. */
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

/** Watch presses inside `root`; returns the function that stops watching. */
export function watchLongPress<T>(
  root: HTMLElement,
  options: LongPressOptions<T>,
): () => void {
  let press: Press<T> | null = null
  // The hold happened: the release's click and selection are called off.
  let held = false

  function cancel(): void {
    if (press) clearTimeout(press.timer)
    press = null
  }

  function hold(): void {
    if (!press) return
    const target = press.held
    cancel()
    held = true
    // A browser that already selected the word under the finger lets it go.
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
    cancel()
    if (event.pointerType === 'mouse' || !event.isPrimary) return
    if (!(event.target instanceof Element)) return
    const target = options.accept(event.target)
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
    const distance = Math.hypot(event.clientX - press.x, event.clientY - press.y)
    if (distance > LONG_PRESS_SLOP) cancel()
  }

  function up(event: PointerEvent): void {
    if (press && event.pointerId === press.id) cancel()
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
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  function selectstart(event: Event): void {
    // The browser starts its own long-press selection about when the hold
    // happens.
    const late = press !== null && performance.now() - press.started > LONG_PRESS_MS - 150
    if ((held || late) && event.target instanceof Node && root.contains(event.target)) {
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
  // Scrolling is a moving finger, wherever the page scrolls.
  window.addEventListener('scroll', cancel, capture)
  return () => {
    cancel()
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
