import type { ResolvedFolder } from './folders'
import { normalizeFolderIcon } from './pageModel'

export interface IndexNode {
  name: string
  icon?: string
  filter: Record<string, string>
  children?: IndexNode[]
}

export interface IndexTree {
  nodes: IndexNode[]
}

export const DEFAULT_INDEX_TREE: IndexTree = {
  nodes: [
    {
      name: 'Workspace',
      icon: '🏠',
      filter: { folder: 'workspace' },
      children: [
        {
          name: 'Projects',
          icon: '🚀',
          filter: { folder: 'workspace/projects' },
          children: [],
        },
        {
          name: 'Resources',
          icon: '🌐',
          filter: { folder: 'workspace/resources' },
          children: [],
        },
      ],
    },
  ],
}

export const DEFAULT_INDEX_TREE_TEXT = JSON.stringify(
  DEFAULT_INDEX_TREE,
  null,
  2,
)

export function cloneTree(tree: IndexTree): IndexTree {
  return JSON.parse(JSON.stringify(tree)) as IndexTree
}

export function treeStructureKey(nodes: IndexNode[]): string {
  return JSON.stringify(
    nodes.map((node) => ({
      filter: node.filter,
      children: treeStructureKey(node.children ?? []),
    })),
  )
}

export function renameResolvedFolders(
  nodes: IndexNode[],
  folders: ResolvedFolder[],
): ResolvedFolder[] {
  return folders.map((folder, index) => {
    const node = nodes[index]
    if (!node) return folder
    return {
      ...folder,
      name: node.name,
      icon: normalizeFolderIcon(node.icon),
      children: renameResolvedFolders(node.children ?? [], folder.children),
    }
  })
}

export function findParentNode(
  nodes: IndexNode[],
  path: string,
): { parentArray: IndexNode[]; index: number; node: IndexNode } | null {
  const parts = path.split('.').map(Number)
  const [head, ...rest] = parts
  if (!Number.isInteger(head) || head < 0 || head >= nodes.length) {
    return null
  }
  if (rest.length === 0) {
    return { parentArray: nodes, index: head, node: nodes[head] }
  }
  return findParentNode(nodes[head].children ?? [], rest.join('.'))
}

export function findNodeAtPath(
  nodes: IndexNode[],
  path: string,
): IndexNode | null {
  return findParentNode(nodes, path)?.node ?? null
}

export function removeNodeAtPath(
  nodes: IndexNode[],
  path: string,
): IndexNode | null {
  const found = findParentNode(nodes, path)
  if (!found) return null
  return found.parentArray.splice(found.index, 1)[0] ?? null
}

export function collectFolderKeys(nodes: IndexNode[]): string[] {
  const keys: string[] = []
  for (const node of nodes) {
    const key = node.filter.folder
    if (typeof key === 'string' && key !== '') keys.push(key)
    keys.push(...collectFolderKeys(node.children ?? []))
  }
  return keys
}

export function slugifyFolderName(name: string): string {
  return (
    name
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'folder'
  )
}

export function nextFolderKey(
  parentFilter: Record<string, string>,
  name: string,
  tree: IndexTree,
): string {
  const parentKey =
    typeof parentFilter.folder === 'string' ? parentFilter.folder.trim() : ''
  const base = parentKey
    ? `${parentKey}/${slugifyFolderName(name)}`
    : slugifyFolderName(name)
  const used = new Set(collectFolderKeys(tree.nodes))
  let key = base
  let suffix = 2
  while (used.has(key)) {
    key = `${base}-${suffix}`
    suffix += 1
  }
  return key
}

export function parseIndexNode(value: unknown, path: string): IndexNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} must be an object`)
  }
  const node = value as Record<string, unknown>
  const name = typeof node.name === 'string' ? node.name.trim() : ''
  if (name === '') throw new Error(`${path}.name must not be empty`)
  const rawFilter = node.filter
  if (!rawFilter || typeof rawFilter !== 'object' || Array.isArray(rawFilter)) {
    throw new Error(`${path}.filter must be an object`)
  }
  const filter: Record<string, string> = {}
  for (const [key, filterValue] of Object.entries(rawFilter)) {
    if (key.trim() === '') throw new Error(`${path}.filter has an empty name`)
    if (key === 'content_type') {
      throw new Error(
        `${path}.filter may not set content_type; pages are queried as content_type=page`,
      )
    }
    if (['limit', 'before', 'trash'].includes(key)) {
      throw new Error(`${path}.filter.${key} uses a reserved query parameter`)
    }
    if (typeof filterValue !== 'string') {
      throw new Error(`${path}.filter.${key} must be a string`)
    }
    filter[key] = filterValue
  }
  if (Object.keys(filter).length === 0) {
    throw new Error(`${path}.filter must have at least one property`)
  }
  let children: IndexNode[] = []
  if (node.children !== undefined) {
    if (!Array.isArray(node.children)) {
      throw new Error(`${path}.children must be an array`)
    }
    children = node.children.map((child, index) =>
      parseIndexNode(child, `${path}.children[${index}]`),
    )
  }
  const icon = normalizeFolderIcon(node.icon)
  return { name, icon, filter, children }
}

export function parseIndexTree(raw: string): IndexTree {
  const value = JSON.parse(raw) as unknown
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Index tree must be a JSON object')
  }
  const nodesValue = (value as Record<string, unknown>).nodes
  if (!Array.isArray(nodesValue)) {
    throw new Error('Index tree must have a nodes array')
  }
  const nodes = nodesValue.map((node, index) =>
    parseIndexNode(node, `nodes[${index}]`),
  )
  if (nodes.length === 0) {
    throw new Error('Index tree must have at least one folder')
  }
  return { nodes }
}
