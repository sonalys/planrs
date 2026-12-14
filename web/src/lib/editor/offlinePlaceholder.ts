export const OFFLINE_PLACEHOLDER_ATTRIBUTE = 'data-offline-placeholder'

const SELECTOR = `[${OFFLINE_PLACEHOLDER_ATTRIBUTE}]`

export function stripOfflinePlaceholders(root: ParentNode): void {
  for (const element of root.querySelectorAll(SELECTOR)) element.remove()
}

export function textWithoutOfflinePlaceholders(node: Node): string {
  if (!(node instanceof Element) || !node.querySelector(SELECTOR)) {
    return node.textContent ?? ''
  }
  const copy = node.cloneNode(true) as Element
  stripOfflinePlaceholders(copy)
  return copy.textContent ?? ''
}

export function offlinePlaceholdersIn(
  root: ParentNode | null | undefined,
  range: Range | null,
): HTMLElement[] {
  if (!root || !range) return []
  return [...root.querySelectorAll<HTMLElement>(SELECTOR)].filter((element) =>
    range.intersectsNode(element),
  )
}
