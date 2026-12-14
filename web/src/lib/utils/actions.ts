import { positionFloatingPanel } from './floatingPanel'

export function focusOnMount(node: HTMLElement): void {
  node.focus()
}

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
