/**
 * The picker's tree of the page's values (FR-AUTO-051, FR-AUTO-080,
 * FR-AUTO-093–FR-AUTO-096): under "This page", the page's properties, its
 * checklists, and its tables, each holding what lies in it, built from the
 * variables `pageVariables` gives, which say where a picker finds each
 * (`PageVariable.path`). A node that holds more (a checklist, a row, a
 * dictionary) may also be a value of its own, picked itself or expanded.
 * Views are never among the page's values (FR-AUTO-090), so never here.
 */

import { handleType, type PageVariable, typeLabel } from './automations'

export interface ValueNode {
  /** Unique in the tree. */
  id: string
  /** What it is called where it lies: `Status`, `Row 3`, `Checklist: Tasks`. */
  label: string
  /** A short look to tell it apart: a row's first cell, an entry's label. */
  hint?: string
  /** What picking it gives; none for a node that only holds values. */
  variable?: PageVariable
  /** Its type in words (`[]{ checked: boolean, label: text }`; FR-AUTO-100). */
  type?: string
  /**
   * What it holds now, as a look of at most 40 characters (FR-AUTO-054);
   * none for a node that holds more.
   */
  value?: string
  /** What lies in it, in the page's order. */
  children: ValueNode[]
}

/** The id of the tree's root, "This page". */
export const ROOT_ID = 'page'

/** The tree of `variables`, under "This page" (FR-AUTO-051). */
export function valueTree(variables: readonly PageVariable[]): ValueNode {
  return { id: ROOT_ID, label: 'This page', children: level(variables, [], new Set([ROOT_ID])) }
}

/**
 * The nodes that lie at `trail`, in the page's order: each value there and
 * each step below it, one node where a value holds more (FR-AUTO-080).
 */
function level(variables: readonly PageVariable[], trail: readonly string[], used: Set<string>): ValueNode[] {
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
    // Two values of one name: each a node of its own.
    const node = named.variable ? { id: '', label: variable.name, children: [] } : named
    if (node !== named) nodes.push(node)
    node.variable = variable
    node.type = typeLabel(handleType(variable.handle))
    if (variable.value !== undefined) node.value = variable.value
    if (variable.preview) node.hint = variable.preview
  }
  for (const node of nodes) {
    const place = [...trail, node.label]
    node.id = unique(node.variable ? `value:${node.variable.key}` : `step:${JSON.stringify(place)}`, used)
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

/** A node as the tree shows it: where it is among the nodes shown. */
export interface ShownNode {
  node: ValueNode
  /** 1 for "This page". */
  level: number
  /** How many nodes lie beside it, itself included, and its place among them. */
  setsize: number
  posinset: number
  /** The node holding it; none for "This page". */
  parent: string | null
}

/** The nodes shown, top to bottom, with `expanded` showing what lies in them. */
export function shownNodes(root: ValueNode, expanded: ReadonlySet<string>): ShownNode[] {
  const shown: ShownNode[] = []
  const walk = (nodes: readonly ValueNode[], depth: number, parent: string | null): void => {
    for (const [index, node] of nodes.entries()) {
      shown.push({ node, level: depth, setsize: nodes.length, posinset: index + 1, parent })
      if (node.children.length > 0 && expanded.has(node.id)) walk(node.children, depth + 1, node.id)
    }
  }
  walk([root], 1, null)
  return shown
}

/** What a search finds: the tree pruned to it, and the nodes to expand. */
export interface TreeSearch {
  root: ValueNode
  /** Every node holding a match, so where it lies stays visible. */
  expanded: Set<string>
  /** The first match from the top; none when nothing matches. */
  first: string | null
}

/**
 * The nodes whose name, look, or description matches `query`, each with
 * every node holding it (FR-AUTO-095). A match keeps what lies in it, to
 * be expanded; a node kept only for a match inside it shows only that.
 */
export function searchTree(root: ValueNode, query: string): TreeSearch {
  const needle = query.trim().toLowerCase()
  const expanded = new Set<string>([root.id])
  let first: string | null = null
  const keep = (node: ValueNode): ValueNode | null => {
    const matches =
      needle !== '' &&
      `${node.label} ${node.hint ?? ''} ${node.variable?.description ?? ''}`.toLowerCase().includes(needle)
    if (matches) first ??= node.id
    const children = node.children.map(keep).filter((child): child is ValueNode => child !== null)
    if (children.length > 0) {
      expanded.add(node.id)
      // A match shows everything in it; a holder only what matches.
      return matches ? node : { ...node, children }
    }
    return matches ? node : null
  }
  const children = root.children.map(keep).filter((child): child is ValueNode => child !== null)
  return { root: { ...root, children }, expanded, first }
}

/**
 * The nodes from "This page" to the first node that `matches` (a value's
 * node by its key, FR-AUTO-096, or a node by its id); none when no node does.
 */
export function pathTo(root: ValueNode, matches: (node: ValueNode) => boolean): ValueNode[] | null {
  if (matches(root)) return [root]
  for (const child of root.children) {
    const path = pathTo(child, matches)
    if (path) return [root, ...path]
  }
  return null
}

/**
 * The next node shown after `from` whose name starts with `text`, from the
 * top again after the last (FR-AUTO-094); none when no node's does. Text
 * typed on (`st` after `s`) may stay on `from` when its name goes on so.
 */
export function typeAhead(shown: readonly ShownNode[], from: number, text: string): number | null {
  const prefix = text.toLowerCase()
  for (let step = text.length > 1 ? 0 : 1; step <= shown.length; step += 1) {
    const index = (from + step) % shown.length
    if (shown[index].node.label.toLowerCase().startsWith(prefix)) return index
  }
  return null
}

/**
 * What a node holds, in a few words (FR-AUTO-093): its value, a look at
 * it, or how many nodes lie in it.
 */
export function nodeLook(node: ValueNode): string {
  if (node.value !== undefined) return node.value
  if (node.hint) return node.hint
  const count = node.children.length
  return count === 1 ? '1 value' : `${count} values`
}
