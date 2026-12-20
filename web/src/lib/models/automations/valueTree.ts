import { handleType, type PageVariable, typeLabel } from './automations'

export interface ValueNode {
  id: string

  label: string

  hint?: string

  variable?: PageVariable

  type?: string

  value?: string

  children: ValueNode[]
}

export const ROOT_ID = 'page'

export function valueTree(variables: readonly PageVariable[]): ValueNode {
  return {
    id: ROOT_ID,
    label: 'This page',
    children: level(variables, [], new Set([ROOT_ID])),
  }
}

function level(
  variables: readonly PageVariable[],
  trail: readonly string[],
  used: Set<string>,
): ValueNode[] {
  const nodes: ValueNode[] = []
  const below = new Map<ValueNode, PageVariable[]>()
  const steps = new Map<string, ValueNode>()
  const step = (label: string): ValueNode => {
    let node = steps.get(label)
    if (!node) {
      node = { id: '', label, children: [] }
      steps.set(label, node)
      below.set(node, [])
      nodes.push(node)
    }
    return node
  }
  for (const variable of variables) {
    if (variable.path.length > trail.length) {
      const node = step(variable.path[trail.length])
      below.get(node)?.push(variable)
      node.hint ??= variable.hints?.[trail.length] || undefined
      continue
    }
    const named = step(variable.name)
    const node = named.variable
      ? { id: '', label: variable.name, children: [] }
      : named
    if (node !== named) nodes.push(node)
    node.variable = variable
    node.type = typeLabel(handleType(variable.handle))
    if (variable.value !== undefined) node.value = variable.value
    if (variable.preview) node.hint = variable.preview
  }
  for (const node of nodes) {
    const place = [...trail, node.label]
    node.id = unique(
      node.variable
        ? `value:${node.variable.key}`
        : `step:${JSON.stringify(place)}`,
      used,
    )
    node.children = level(below.get(node) ?? [], place, used)
  }
  return nodes
}

function unique(id: string, used: Set<string>): string {
  let candidate = id
  for (let n = 2; used.has(candidate); n += 1) candidate = `${id}#${n}`
  used.add(candidate)
  return candidate
}

export interface ShownNode {
  node: ValueNode

  level: number

  setsize: number
  posinset: number

  parent: string | null
}

export function shownNodes(
  root: ValueNode,
  expanded: ReadonlySet<string>,
): ShownNode[] {
  const shown: ShownNode[] = []
  const walk = (
    nodes: readonly ValueNode[],
    depth: number,
    parent: string | null,
  ): void => {
    for (const [index, node] of nodes.entries()) {
      shown.push({
        node,
        level: depth,
        setsize: nodes.length,
        posinset: index + 1,
        parent,
      })
      if (node.children.length > 0 && expanded.has(node.id))
        walk(node.children, depth + 1, node.id)
    }
  }
  walk([root], 1, null)
  return shown
}

export interface TreeSearch {
  root: ValueNode

  expanded: Set<string>

  first: string | null
}

export function searchTree(root: ValueNode, query: string): TreeSearch {
  const needle = query.trim().toLowerCase()
  const expanded = new Set<string>([root.id])
  let first: string | null = null
  const keep = (node: ValueNode): ValueNode | null => {
    const matches =
      needle !== '' &&
      `${node.label} ${node.hint ?? ''} ${node.variable?.description ?? ''}`
        .toLowerCase()
        .includes(needle)
    if (matches) first ??= node.id
    const children = node.children
      .map(keep)
      .filter((child): child is ValueNode => child !== null)
    if (children.length > 0) {
      expanded.add(node.id)
      return matches ? node : { ...node, children }
    }
    return matches ? node : null
  }
  const children = root.children
    .map(keep)
    .filter((child): child is ValueNode => child !== null)
  return { root: { ...root, children }, expanded, first }
}

export function pathTo(
  root: ValueNode,
  matches: (node: ValueNode) => boolean,
): ValueNode[] | null {
  if (matches(root)) return [root]
  for (const child of root.children) {
    const path = pathTo(child, matches)
    if (path) return [root, ...path]
  }
  return null
}

export function typeAhead(
  shown: readonly ShownNode[],
  from: number,
  text: string,
): number | null {
  if (shown.length === 0) return null
  const prefix = text.toLowerCase()
  for (let step = text.length > 1 ? 0 : 1; step <= shown.length; step += 1) {
    const index = (from + step) % shown.length
    if (shown[index].node.label.toLowerCase().startsWith(prefix)) return index
  }
  return null
}

export function nodeLook(node: ValueNode): string {
  if (node.value !== undefined) return node.value
  if (node.hint) return node.hint
  const count = node.children.length
  return count === 1 ? '1 value' : `${count} values`
}
