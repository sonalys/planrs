import { positionFloatingPanel } from './floatingPanel'

/** Focus an input as soon as Svelte inserts it. */
export function focusOnMount(node: HTMLElement): void {
  node.focus()
}

/**
 * Floats a popup under an element selected by `anchorSelector`. Positions
 * synchronously on mount so nested controls (such as auto-opened SearchPicker
 * dropdowns, FR-CANVAS-254) measure direction against the anchored coordinates,
 * and supports `update` so a panel follows anchor changes.
 */
export function floatAnchoredPanel(node: HTMLElement, anchorSelector: string) {
  let selector = anchorSelector
  const panel = positionFloatingPanel(
    node,
    () => document.querySelector<HTMLElement>(selector),
    { sync: true },
  )
  return {
    update(next: string) {
      selector = next
      panel.refresh()
    },
    destroy() {
      panel.destroy()
    },
  }
}
