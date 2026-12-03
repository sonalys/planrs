/**
 * FR-ACCESS-012: the "not available offline" text stands in for a value the
 * device holds no copy of. It is never copied: copied content keeps what it
 * points at (a reference's `data-doc-ref`), so it resolves once pasted
 * online, and leaves the placeholder text out.
 */
export const OFFLINE_PLACEHOLDER_ATTRIBUTE = 'data-offline-placeholder'

const SELECTOR = `[${OFFLINE_PLACEHOLDER_ATTRIBUTE}]`

/**
 * Remove every placeholder element from copied content. A reference keeps
 * its element and attributes; only its placeholder label goes.
 */
export function stripOfflinePlaceholders(root: ParentNode): void {
  for (const element of root.querySelectorAll(SELECTOR)) element.remove()
}

/** The text of `node` without any placeholder text. */
export function textWithoutOfflinePlaceholders(node: Node): string {
  if (!(node instanceof Element) || !node.querySelector(SELECTOR)) {
    return node.textContent ?? ''
  }
  const copy = node.cloneNode(true) as Element
  stripOfflinePlaceholders(copy)
  return copy.textContent ?? ''
}

/** The placeholder elements a range touches, for hiding them during a copy. */
export function offlinePlaceholdersIn(
  root: ParentNode | null | undefined,
  range: Range | null,
): HTMLElement[] {
  if (!root || !range) return []
  return [...root.querySelectorAll<HTMLElement>(SELECTOR)].filter((element) =>
    range.intersectsNode(element),
  )
}
