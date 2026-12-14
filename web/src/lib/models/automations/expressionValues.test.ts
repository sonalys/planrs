import { describe, expect, it } from 'vitest'
import type { PageVariable } from './automations'
import {
  type ExpressionValue,
  expressionValues,
  forEachListBlock,
  matchingValues,
} from './expressionValues'

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const TASKS = '0190a000-0000-7000-8000-00000000b001'
const ROW = '0190a000-0000-7000-8000-00000000b002'
const DONE = '0190a000-0000-7000-8000-00000000c001'
const TODO = '0190a000-0000-7000-8000-00000000b101'
const ENTRY = '0190a000-0000-7000-8000-00000000b102'

function variable(
  key: string,
  name: string,
  rest: Partial<PageVariable> & Pick<PageVariable, 'handle'>,
): PageVariable {
  return { key, label: name, description: '', path: [], name, ...rest }
}

const VARIABLES: PageVariable[] = [
  variable('title', 'Title', {
    path: ['Properties'],
    handle: { kind: 'property', name: 'title', type: 'string' },
  }),
  variable('status', 'status-key', {
    path: ['Properties'],
    handle: { kind: 'property', name: 'status-key', type: 'string' },
  }),
  variable('owner.email', 'email', {
    path: ['Properties', 'owner'],
    handle: {
      kind: 'property',
      name: 'status-key',
      type: 'string',
      path: ['email'],
    },
  }),
  variable('tasks', 'Table: Tasks', {
    place: { block: TASKS },
    handle: {
      kind: 'list',
      block: TASKS,
      in_page: true,
      fields: { done: { name: DONE, type: 'boolean', typed: true } },
      source: {
        kind: 'table',
        label: 'Tasks',
        block: TASKS,
        fields: { done: 'Done' },
        columns: { done: DONE },
      },
    },
  }),
  variable('row', 'Row 1', {
    path: ['Table: Tasks'],
    place: { block: TASKS, row: ROW },
    handle: {
      kind: 'object',
      fields: {},
      source: { kind: 'row', label: 'Tasks › Row 1' },
    },
  }),
  variable('cell', 'Done', {
    path: ['Table: Tasks', 'Row 1'],
    place: { block: TASKS, row: ROW, column: DONE },
    handle: {
      kind: 'property',
      name: DONE,
      block: ROW,
      type: 'boolean',
      typed: true,
    },
  }),
  variable('todo', 'Checklist: To do', {
    place: { block: TODO },
    handle: {
      kind: 'list',
      block: TODO,
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
      source: {
        kind: 'checklist',
        label: 'To do',
        fields: { checked: 'Done', label: 'Label' },
      },
    },
  }),
  variable('entry.checked', 'Done', {
    path: ['Checklist: To do', 'Entry 1'],
    place: { block: TODO, entry: ENTRY, field: 'checked' },
    handle: {
      kind: 'property',
      name: 'checked',
      block: ENTRY,
      type: 'boolean',
    },
  }),
]

const source = (forEach: string | null = null) => ({
  variables: VARIABLES,
  doc: DOC,
  property: (key: string) =>
    key === 'status-key'
      ? { id: STATUS, name: 'Status' }
      : { id: key, name: key },
  forEach,
})

describe('expressionValues (FR-AUTO-116)', () => {
  it('writes each value of the tree as a node of ids, by its current name and type', () => {
    const { values, variables } = expressionValues(source())
    expect(
      values.map(({ node, attrs, name, type }) => ({
        node,
        attrs,
        name,
        type,
      })),
    ).toEqual([
      {
        node: 'value',
        attrs: { doc: DOC, property: STATUS },
        name: 'Status',
        type: 'string',
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TASKS },
        name: 'Table: Tasks',
        type: 'table',
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TASKS, row: ROW },
        name: 'Row 1',
        type: 'row',
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TASKS, row: ROW, column: DONE },
        name: 'Done',
        type: 'boolean',
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TODO },
        name: 'Checklist: To do',
        type: 'checklist',
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: ENTRY, field: 'checked' },
        name: 'Done',
        type: 'boolean',
      },
    ])
    expect(variables.map((entry) => entry.key)).toEqual([
      'status',
      'tasks',
      'row',
      'cell',
      'todo',
      'entry.checked',
    ])
  })

  it('lists a For each’s item fields first, and a table’s columns for after a `.`', () => {
    const table = expressionValues(source(TASKS))
    expect(table.values[0]).toMatchObject({
      node: 'item',
      attrs: { column: DONE },
      name: 'Done',
    })
    const checklist = expressionValues(source(TODO))
    expect(
      checklist.values.slice(0, 2).map(({ node, attrs }) => ({ node, attrs })),
    ).toEqual([
      { node: 'item', attrs: { field: 'checked' } },
      { node: 'item', attrs: { field: 'label' } },
    ])
    expect(table.columns).toEqual([
      {
        node: 'column',
        attrs: { id: DONE },
        name: 'Done',
        path: ['Table: Tasks'],
        type: 'boolean',
        table: TASKS,
      },
    ])
  })

  it('lists nothing for a page with no id', () => {
    expect(expressionValues({ ...source(), doc: '' })).toEqual({
      values: [],
      columns: [],
      variables: [],
    })
  })
})

describe('matchingValues (FR-AUTO-116)', () => {
  const many: ExpressionValue[] = Array.from({ length: 12 }, (_, index) => ({
    node: 'value',
    attrs: { doc: DOC, property: STATUS },
    name: `Value ${index}`,
    path: [index % 2 === 0 ? 'Properties' : 'Table: Tasks'],
    type: 'string',
  }))

  it('keeps the first 8, in order, whose name or path holds every word typed', () => {
    expect(matchingValues(many, '')).toHaveLength(8)
    expect(
      matchingValues(many, 'TASKS val').map((value) => value.name),
    ).toEqual([
      'Value 1',
      'Value 3',
      'Value 5',
      'Value 7',
      'Value 9',
      'Value 11',
    ])
    expect(matchingValues(many, 'value 1').map((value) => value.name)).toEqual([
      'Value 1',
      'Value 10',
      'Value 11',
    ])
    expect(matchingValues(many, 'nothing')).toEqual([])
  })
})

describe('forEachListBlock (FR-AUTO-227)', () => {
  const xml = (inner: string) => `<expression v="1">${inner}</expression>`
  const table = `<value doc="${DOC}" block="${TASKS}"/>`
  const added = `<value doc="${DOC}" block="${TASKS}" of="added"/>`
  const col = `<column id="${DONE}"/>`

  it('returns the block id for lists of rows/entries and filtered chains', () => {
    expect(forEachListBlock(xml(table))).toBe(TASKS)
    expect(forEachListBlock(xml(added))).toBe(TASKS)
    expect(forEachListBlock(xml(`${table}.filter(|r| r.${col})`))).toBe(TASKS)
    expect(forEachListBlock(xml(`filter(${table}, |r| r.${col})`))).toBe(TASKS)
    expect(
      forEachListBlock(xml(`${table}.filter(|r| r.${col}).reverse()`)),
    ).toBe(TASKS)
  })

  it('returns null for column/field projections, map(), and single-row values', () => {
    expect(forEachListBlock(xml(`${table}.${col}`))).toBeNull()
    expect(
      forEachListBlock(xml(`${table}.filter(|r| r.${col}).${col}`)),
    ).toBeNull()
    expect(
      forEachListBlock(xml(`filter(${table}, |r| r.${col}).${col}`)),
    ).toBeNull()
    expect(forEachListBlock(xml(`${table}.${col}.unique()`))).toBeNull()
    expect(forEachListBlock(xml(`${table}.checked`))).toBeNull()
    expect(forEachListBlock(xml(`${table}.map(|r| r.${col})`))).toBeNull()
    expect(
      forEachListBlock(
        xml(`<value doc="${DOC}" block="${TASKS}" row="${ROW}"/>`),
      ),
    ).toBeNull()
  })
})
