import { describe, expect, it } from 'vitest'
import {
  type AutomationHandle,
  type PageVariable,
  variableDescription,
  variableKey,
} from './automations'
import {
  nodeLook,
  pathTo,
  ROOT_ID,
  searchTree,
  shownNodes,
  typeAhead,
  type ValueNode,
  valueTree,
} from './valueTree'

function placed(
  handle: AutomationHandle,
  path: string[],
  name: string,
  extra: Partial<PageVariable> = {},
): PageVariable {
  return {
    key: variableKey(handle),
    label: handle.source?.label ?? name,
    description: variableDescription(handle),
    path,
    name,
    handle,
    ...extra,
  }
}

const status = placed(
  {
    kind: 'property',
    name: 'Status',
    type: 'string',
    source: { kind: 'property', label: 'Status' },
  },
  ['Properties'],
  'Status',
  { value: 'Draft' },
)
const meta = placed(
  {
    kind: 'property',
    name: 'Meta',
    type: 'dict',
    source: { kind: 'property', label: 'Meta' },
  },
  ['Properties'],
  'Meta',
)
const stage = placed(
  {
    kind: 'property',
    name: 'Meta',
    type: 'string',
    path: ['stage'],
    source: { kind: 'property', label: 'Meta › stage' },
  },
  ['Properties', 'Meta'],
  'stage',
  { value: 'beta' },
)
const tasks = placed(
  {
    kind: 'list',
    block: 'b1',
    in_page: true,
    fields: {
      checked: { name: 'checked', type: 'boolean' },
      label: { name: 'label', type: 'string' },
    },
    source: { kind: 'checklist', label: 'Tasks', block: 'b1' },
  },
  [],
  'Checklist: Tasks',
)
const entry = placed(
  {
    kind: 'object',
    fields: {
      checked: { name: 'checked', block: 'e1', type: 'boolean' },
      label: { name: 'label', block: 'e1', type: 'string' },
    },
    source: { kind: 'entry', label: 'Tasks › Entry 1', block: 'b1' },
  },
  ['Checklist: Tasks'],
  'Entry 1',
  { preview: 'Write spec' },
)
const checked = placed(
  {
    kind: 'property',
    name: 'checked',
    block: 'e1',
    type: 'boolean',
    source: { kind: 'entry', label: 'Tasks › Entry 1 › checked', block: 'b1' },
  },
  ['Checklist: Tasks', 'Entry 1'],
  'checked',
  { hints: ['', 'Write spec'], value: 'true' },
)
const label = placed(
  {
    kind: 'property',
    name: 'label',
    block: 'e1',
    type: 'string',
    source: { kind: 'entry', label: 'Tasks › Entry 1 › label', block: 'b1' },
  },
  ['Checklist: Tasks', 'Entry 1'],
  'label',
  { hints: ['', 'Write spec'], value: 'Write spec' },
)
const cell = placed(
  {
    kind: 'property',
    name: 'Owner',
    document: 'r1',
    type: 'string',
    source: { kind: 'cell', label: 'Plan › Row 1 › Owner', block: 'b2' },
  },
  ['Table: Plan', 'Row 1'],
  'Owner',
  { hints: ['', 'Launch'], value: 'Ana' },
)

const all = [status, meta, stage, tasks, entry, checked, label, cell]

function outline(node: ValueNode): unknown {
  return node.children.map((child) =>
    child.children.length > 0 ? [child.label, outline(child)] : child.label,
  )
}

function find(root: ValueNode, label: string): ValueNode {
  const shown = shownNodes(root, new Set(allIds(root)))
  const found = shown.find((entry) => entry.node.label === label)?.node
  if (!found) throw new Error(`no node ${label}`)
  return found
}

function allIds(node: ValueNode): string[] {
  return [node.id, ...node.children.flatMap(allIds)]
}

describe("the picker's tree of the page's values", () => {
  it("holds the page's values under This page, each step above what it holds", () => {
    const root = valueTree(all)
    expect(root).toMatchObject({ id: ROOT_ID, label: 'This page' })
    expect(outline(root)).toEqual([
      ['Properties', ['Status', ['Meta', ['stage']]]],
      ['Checklist: Tasks', [['Entry 1', ['checked', 'label']]]],
      ['Table: Plan', [['Row 1', ['Owner']]]],
    ])
    expect(find(root, 'Checklist: Tasks').variable).toBe(tasks)
    expect(find(root, 'Meta').variable).toBe(meta)
    expect(find(root, 'Entry 1').variable).toBe(entry)
    expect(find(root, 'Properties').variable).toBeUndefined()
    expect(find(root, 'Table: Plan').variable).toBeUndefined()
    const ids = allIds(root)
    expect(new Set(ids).size).toBe(ids.length)
  })
  it('gives each node its type in words and what it holds now', () => {
    const root = valueTree(all)
    expect(find(root, 'Checklist: Tasks').type).toBe(
      '[]{ checked: boolean, label: text }',
    )
    expect(find(root, 'Status')).toMatchObject({ type: 'text', value: 'Draft' })
    expect(find(root, 'checked')).toMatchObject({
      type: 'boolean',
      value: 'true',
    })
    expect(find(root, 'Entry 1').hint).toBe('Write spec')
    expect(find(root, 'Entry 1').value).toBeUndefined()
    expect(find(root, 'Row 1').hint).toBe('Launch')
    expect(nodeLook(find(root, 'Entry 1'))).toBe('Write spec')
    expect(nodeLook(find(root, 'Status'))).toBe('Draft')
    expect(nodeLook(find(root, 'Properties'))).toBe('2 values')
    expect(nodeLook(find(root, 'Meta'))).toBe('1 value')
  })

  it('keeps two values of one name apart', () => {
    const twin = placed(
      {
        kind: 'property',
        name: 'Owner',
        document: 'r9',
        type: 'string',
        source: { kind: 'cell', label: 'Plan › Row 1 › Owner' },
      },
      ['Table: Plan', 'Row 1'],
      'Owner',
    )
    const row = find(valueTree([cell, twin]), 'Row 1')
    expect(row.children.map((child) => child.variable)).toEqual([cell, twin])
    expect(row.children[0].id).not.toBe(row.children[1].id)
  })
  it('shows only what the page offers', () => {
    const root = valueTree([status])
    expect(outline(root)).toEqual([['Properties', ['Status']]])
    expect(valueTree([]).children).toEqual([])
  })
  it('lists the nodes shown, each with its place among those beside it', () => {
    const root = valueTree(all)
    const properties = find(root, 'Properties').id
    const shown = shownNodes(root, new Set([ROOT_ID, properties]))
    expect(
      shown.map(({ node, level, posinset, setsize }) => [
        node.label,
        level,
        posinset,
        setsize,
      ]),
    ).toEqual([
      ['This page', 1, 1, 1],
      ['Properties', 2, 1, 3],
      ['Status', 3, 1, 2],
      ['Meta', 3, 2, 2],
      ['Checklist: Tasks', 2, 2, 3],
      ['Table: Plan', 2, 3, 3],
    ])
    expect(shown[2].parent).toBe(properties)
    expect(shown[0].parent).toBeNull()
    expect(
      shownNodes(root, new Set()).map((entry) => entry.node.label),
    ).toEqual(['This page'])
    expect(typeAhead(shown, 0, 'm')).toBe(3)
    expect(typeAhead(shown, 3, 'm')).toBe(3)
    expect(typeAhead(shown, 3, 's')).toBe(2)
    expect(typeAhead(shown, 2, 'st')).toBe(2)
    expect(typeAhead(shown, 0, 'z')).toBeNull()
    expect(typeAhead([], 0, 'a')).toBeNull()
    expect(typeAhead([], 0, 'ab')).toBeNull()
  })
  it('searches the whole tree, keeping each match where it lies', () => {
    const root = valueTree(all)
    const found = searchTree(root, 'write')
    expect(outline(found.root)).toEqual([
      ['Checklist: Tasks', [['Entry 1', ['checked', 'label']]]],
    ])
    expect(found.first).toBe(find(root, 'Entry 1').id)
    expect([...found.expanded].sort()).toEqual(
      [ROOT_ID, find(root, 'Checklist: Tasks').id].sort(),
    )
    const stageFound = searchTree(root, 'stage')
    expect(outline(stageFound.root)).toEqual([
      ['Properties', [['Meta', ['stage']]]],
    ])
    expect(stageFound.expanded.has(find(root, 'Meta').id)).toBe(true)
    expect(searchTree(root, 'table cell').first).toBe(find(root, 'Owner').id)
    expect(searchTree(root, 'nothing like it')).toMatchObject({
      first: null,
      root: { children: [] },
    })
    expect(outline(root)).toEqual(outline(valueTree(all)))
  })
  it("finds the path to a variable's node", () => {
    const root = valueTree(all)
    const byKey = (key: string) => (node: ValueNode) =>
      node.variable?.key === key
    expect(pathTo(root, byKey(checked.key))?.map((node) => node.label)).toEqual(
      ['This page', 'Checklist: Tasks', 'Entry 1', 'checked'],
    )
    expect(pathTo(root, byKey(tasks.key))?.map((node) => node.label)).toEqual([
      'This page',
      'Checklist: Tasks',
    ])
    expect(pathTo(root, byKey('no such value'))).toBeNull()
    const properties = find(root, 'Properties')
    expect(pathTo(root, (node) => node.id === properties.id)?.at(-1)).toBe(
      properties,
    )
  })
})
