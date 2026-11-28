import { positionFloatingPanel } from '@/lib/utils/floatingPanel'

/** Focus an input as soon as Svelte inserts it. */
export function focusOnMount(node: HTMLElement): void {
  node.focus()
}

/**
 * Floats a popup under an element selected by `anchorSelector`. The returned
 * action supports `update` so a panel can follow its anchor when it moves.
 */
export function floatAnchoredPanel(node: HTMLElement, anchorSelector: string) {
  let selector = anchorSelector
  const panel = positionFloatingPanel(node, () =>
    document.querySelector<HTMLElement>(selector),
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
