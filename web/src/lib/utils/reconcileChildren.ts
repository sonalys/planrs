type MovableParent = Element & {
  moveBefore?: (node: Node, child: Node | null) => void
}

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
    if (
      child.parentNode === parent &&
      typeof movable.moveBefore === 'function'
    ) {
      movable.moveBefore(child, current)
    } else {
      parent.insertBefore(child, current)
    }
  })
}
