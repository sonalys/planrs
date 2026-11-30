type MovableParent = Element & {
  moveBefore?: (node: Node, child: Node | null) => void
}

/**
 * Makes `children` the element children of `parent`, in order, touching only
 * the nodes that are missing or out of place.
 *
 * `replaceChildren()` removes and re-inserts every node, which blurs a focused
 * editor inside a row that did not move. Rows that do move use `moveBefore()`
 * where the browser has it, so they keep focus and selection as well.
 */
export function reconcileChildren(
  parent: Element,
  children: readonly Element[],
): void {
  const wanted = new Set<Element>(children)
  for (const child of [...parent.children]) {
    if (!wanted.has(child)) child.remove()
  }
  const movable = parent as MovableParent
  children.forEach((child, index) => {
    const current = parent.children[index] ?? null
    if (current === child) return
    if (child.parentNode === parent && typeof movable.moveBefore === 'function') {
      movable.moveBefore(child, current)
    } else {
      parent.insertBefore(child, current)
    }
  })
}
