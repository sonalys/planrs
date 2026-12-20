import { describe, expect, it } from 'vitest'
import {
  type AutomationHandle,
  type PageVariable,
  variableDescription,
  variableKey,
} from './automations'
import {
  buildDataPillsReferenceModel,
  buildVariablesReferenceModel,
  buildWritableValuesReferenceModel,
} from './automationReferencePicker'
import type { ExpressionValues } from './expressionValues'
import { availableDataPills } from './flowDataPills'
import { createEmptyFlowGraph } from './flowGraph'

const DOC = '11111111-1111-4111-8111-111111111111'
const PROP_STATUS = '22222222-2222-4222-8222-222222222222'
const PROP_AMOUNT = '22222222-2222-4222-8222-222222222223'
const TABLE_EXPENSES = '33333333-3333-4333-8333-333333333333'
const COL_ITEM = '44444444-4444-4444-8444-444444444441'
const COL_COST = '44444444-4444-4444-8444-444444444442'
const ROW_1 = '55555555-5555-4555-8555-555555555551'
const ROW_2 = '55555555-5555-4555-8555-555555555552'
const CHECKLIST_ID = '66666666-6666-4666-8666-666666666661'
const ENTRY_1 = '66666666-6666-4666-8666-666666666662'
const POLL_ID = '77777777-7777-4777-8777-777777777771'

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

function makeRichFixtures(): {
  variables: PageVariable[]
  values: ExpressionValues
} {
  const statusVar = placed(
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
  const metaVar = placed(
    {
      kind: 'property',
      name: 'Meta',
      type: 'dict',
      source: { kind: 'property', label: 'Meta' },
    },
    ['Properties'],
    'Meta',
  )
  const stageVar = placed(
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
  const amountVar = placed(
    {
      kind: 'property',
      name: 'Budget',
      type: 'float',
      source: { kind: 'property', label: 'Budget' },
    },
    ['Properties'],
    'Budget',
    { value: '500' },
  )
  const tableVar = placed(
    {
      kind: 'list',
      block: TABLE_EXPENSES,
      in_page: true,
      fields: {
        item: { name: COL_ITEM, type: 'string', typed: true },
        cost: { name: COL_COST, type: 'float', typed: true },
      },
      source: {
        kind: 'table',
        label: 'Expenses',
        block: TABLE_EXPENSES,
        fields: { item: 'Item', cost: 'Cost' },
        columns: { item: COL_ITEM, cost: COL_COST },
      },
    },
    [],
    'Table: Expenses',
    { place: { block: TABLE_EXPENSES } },
  )
  const row1Var = placed(
    {
      kind: 'object',
      fields: {
        item: { name: COL_ITEM, block: ROW_1, type: 'string', typed: true },
        cost: { name: COL_COST, block: ROW_1, type: 'float', typed: true },
      },
      source: { kind: 'row', label: 'Expenses › Row 1', block: TABLE_EXPENSES },
    },
    ['Table: Expenses'],
    'Row 1',
    { preview: 'Flight', place: { block: TABLE_EXPENSES, row: ROW_1 } },
  )
  const r1Item = placed(
    {
      kind: 'property',
      name: COL_ITEM,
      block: ROW_1,
      type: 'string',
      typed: true,
      source: {
        kind: 'cell',
        label: 'Expenses › Row 1 › Item',
        block: TABLE_EXPENSES,
      },
    },
    ['Table: Expenses', 'Row 1'],
    'Item',
    {
      hints: ['', 'Flight'],
      value: 'Flight',
      place: { block: TABLE_EXPENSES, row: ROW_1, column: COL_ITEM },
    },
  )
  const r1Cost = placed(
    {
      kind: 'property',
      name: COL_COST,
      block: ROW_1,
      type: 'float',
      typed: true,
      source: {
        kind: 'cell',
        label: 'Expenses › Row 1 › Cost',
        block: TABLE_EXPENSES,
      },
    },
    ['Table: Expenses', 'Row 1'],
    'Cost',
    {
      hints: ['', 'Flight'],
      value: '420',
      place: { block: TABLE_EXPENSES, row: ROW_1, column: COL_COST },
    },
  )
  const row2Var = placed(
    {
      kind: 'object',
      fields: {
        item: { name: COL_ITEM, block: ROW_2, type: 'string', typed: true },
        cost: { name: COL_COST, block: ROW_2, type: 'float', typed: true },
      },
      source: { kind: 'row', label: 'Expenses › Row 2', block: TABLE_EXPENSES },
    },
    ['Table: Expenses'],
    'Row 2',
    { preview: 'Hotel', place: { block: TABLE_EXPENSES, row: ROW_2 } },
  )
  const r2Item = placed(
    {
      kind: 'property',
      name: COL_ITEM,
      block: ROW_2,
      type: 'string',
      typed: true,
      source: {
        kind: 'cell',
        label: 'Expenses › Row 2 › Item',
        block: TABLE_EXPENSES,
      },
    },
    ['Table: Expenses', 'Row 2'],
    'Item',
    {
      hints: ['', 'Hotel'],
      value: 'Hotel',
      place: { block: TABLE_EXPENSES, row: ROW_2, column: COL_ITEM },
    },
  )
  const r2Cost = placed(
    {
      kind: 'property',
      name: COL_COST,
      block: ROW_2,
      type: 'float',
      typed: true,
      source: {
        kind: 'cell',
        label: 'Expenses › Row 2 › Cost',
        block: TABLE_EXPENSES,
      },
    },
    ['Table: Expenses', 'Row 2'],
    'Cost',
    {
      hints: ['', 'Hotel'],
      value: '310',
      place: { block: TABLE_EXPENSES, row: ROW_2, column: COL_COST },
    },
  )
  const checklistVar = placed(
    {
      kind: 'list',
      block: CHECKLIST_ID,
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
      source: { kind: 'checklist', label: 'Tasks', block: CHECKLIST_ID },
    },
    [],
    'Checklist: Tasks',
    { place: { block: CHECKLIST_ID } },
  )
  const entryCheckedVar = placed(
    {
      kind: 'property',
      name: 'checked',
      block: ENTRY_1,
      type: 'boolean',
      source: {
        kind: 'entry',
        label: 'Tasks › Entry 1 › checked',
        block: CHECKLIST_ID,
      },
    },
    ['Checklist: Tasks', 'Entry 1'],
    'checked',
    {
      hints: ['', 'Ship'],
      value: 'false',
      place: { block: CHECKLIST_ID, entry: ENTRY_1, field: 'checked' },
    },
  )
  const pollClosedVar = placed(
    {
      kind: 'property',
      name: 'closed',
      block: POLL_ID,
      type: 'boolean',
      source: {
        kind: 'poll_field',
        label: 'Lunch › Closed',
        block: POLL_ID,
      },
    },
    ['Poll: Lunch'],
    'Closed',
    {
      value: 'false',
      place: { block: POLL_ID, field: 'closed' },
    },
  )

  const variables = [
    statusVar,
    metaVar,
    stageVar,
    amountVar,
    tableVar,
    row1Var,
    r1Item,
    r1Cost,
    row2Var,
    r2Item,
    r2Cost,
    checklistVar,
    entryCheckedVar,
    pollClosedVar,
  ]

  const values: ExpressionValues = {
    values: [
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_STATUS },
        name: 'Status',
        path: ['Properties'],
        type: 'string',
        key: statusVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, property: PROP_AMOUNT },
        name: 'Budget',
        path: ['Properties'],
        type: 'float',
        key: amountVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES },
        name: 'Table: Expenses',
        path: [],
        type: 'table',
        key: tableVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_1 },
        name: 'Row 1',
        path: ['Table: Expenses'],
        type: 'row',
        key: row1Var.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_1, column: COL_ITEM },
        name: 'Item',
        path: ['Table: Expenses', 'Row 1'],
        type: 'string',
        key: r1Item.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_1, column: COL_COST },
        name: 'Cost',
        path: ['Table: Expenses', 'Row 1'],
        type: 'float',
        key: r1Cost.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_2 },
        name: 'Row 2',
        path: ['Table: Expenses'],
        type: 'row',
        key: row2Var.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_2, column: COL_ITEM },
        name: 'Item',
        path: ['Table: Expenses', 'Row 2'],
        type: 'string',
        key: r2Item.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_2, column: COL_COST },
        name: 'Cost',
        path: ['Table: Expenses', 'Row 2'],
        type: 'float',
        key: r2Cost.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: CHECKLIST_ID },
        name: 'Checklist: Tasks',
        path: [],
        type: 'checklist',
        key: checklistVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: ENTRY_1, field: 'checked' },
        name: 'checked',
        path: ['Checklist: Tasks', 'Entry 1'],
        type: 'boolean',
        key: entryCheckedVar.key,
      },
      {
        node: 'value',
        attrs: { doc: DOC, block: POLL_ID, field: 'closed' },
        name: 'Closed',
        path: ['Poll: Lunch'],
        type: 'boolean',
        key: pollClosedVar.key,
      },
    ],
    columns: [
      {
        node: 'column',
        attrs: { id: COL_ITEM },
        name: 'Item',
        path: ['Table: Expenses'],
        type: 'string',
        table: TABLE_EXPENSES,
      },
      {
        node: 'column',
        attrs: { id: COL_COST },
        name: 'Cost',
        path: ['Table: Expenses'],
        type: 'float',
        table: TABLE_EXPENSES,
      },
    ],
    variables,
  }

  return { variables, values }
}

describe('automationReferencePicker', () => {
  it('builds section rows, nested property indentation, and a 2D table grid with whole-table/row/cell lookups from PageVariable[]', () => {
    const { variables } = makeRichFixtures()
    const costCell = variables.find(
      (v) => v.handle.source?.label === 'Expenses › Row 2 › Cost',
    )
    const model = buildVariablesReferenceModel(variables, costCell?.key ?? null)

    expect(model.tables).toHaveLength(1)
    const table = model.tables[0]
    expect(table.name).toBe('Expenses')
    expect(table.wholeTableSelectable).toBe(true)
    expect(table.columns.map((c) => c.name)).toEqual(['Item', 'Cost'])
    expect(table.rows).toHaveLength(2)
    expect(table.rows[0]?.selectable).toBe(true)
    expect(table.rows[0]?.cells.map((c) => c.value)).toEqual(['Flight', '420'])
    expect(table.rows[1]?.cells.map((c) => c.value)).toEqual(['Hotel', '310'])

    expect(model.initialMatch).toEqual({
      kind: 'cell',
      tableId: TABLE_EXPENSES,
      rowIndex: 1,
      colIndex: 1,
    })

    const metaRow = model.rows.find((row) => row.name === 'Meta')
    const stageRow = model.rows.find((row) => row.name === 'stage')
    expect(stageRow?.depth).toBe(1)
    expect(stageRow?.parentKey).toBe(metaRow?.key)
    expect(stageRow?.fullName).toBe('Meta › stage')
    const tableRow = model.rows.find((row) => row.tableId === TABLE_EXPENSES)
    expect(tableRow).toMatchObject({
      type: 'table',
      name: 'Expenses',
      value: '2 rows',
    })
    expect(model.wholeTableValues.get(TABLE_EXPENSES)?.name).toBe(
      'Table: Expenses',
    )
    expect(model.rowHeaderValues.get(`${TABLE_EXPENSES}:${ROW_1}`)?.name).toBe(
      'Row 1',
    )
    expect(
      model.cellValues.get(`${TABLE_EXPENSES}:${ROW_2}:${COL_COST}`)?.value,
    ).toBe('310')
  })

  it('maps compatible DataPills into 2D table whole-table, column headers, row headers, and cells while disabling incompatible ones', () => {
    const { values } = makeRichFixtures()
    const graph = createEmptyFlowGraph('auto-1', 'rules')
    const allPills = availableDataPills(graph, 'n1', values, null)
    const pagePills = allPills.filter((p) => p.group === 'page')

    const fullModel = buildDataPillsReferenceModel(values, pagePills)
    expect(fullModel.tables).toHaveLength(1)
    const fullTable = fullModel.tables[0]
    expect(fullTable.wholeTableSelectable).toBe(true)
    expect(fullTable.columns.every((c) => c.selectable && !c.disabled)).toBe(
      true,
    )
    expect(fullTable.rows.every((r) => r.selectable && !r.disabled)).toBe(true)
    expect(
      fullModel.columnValues.get(`${TABLE_EXPENSES}:${COL_COST}`)?.label,
    ).toBe('#Table: Expenses.#Cost')

    const floatListOnly = pagePills.filter(
      (p) => p.type.type === 'list' && p.type.item?.type === 'float',
    )
    const colOnlyModel = buildDataPillsReferenceModel(values, floatListOnly)
    expect(colOnlyModel.tables).toHaveLength(1)
    const colTable = colOnlyModel.tables[0]
    expect(colTable.wholeTableSelectable).toBe(false)
    expect(colTable.columns[0]).toMatchObject({
      name: 'Item',
      selectable: true,
      disabled: true,
    })
    expect(colTable.columns[1]).toMatchObject({
      name: 'Cost',
      selectable: true,
      disabled: undefined,
    })
    expect(
      colTable.rows.every((r) => r.cells.every((c) => c.disabled)),
    ).toBe(true)
  })

  it('builds writable page targets with 2D table cells and excludes read-only rows and columns', () => {
    const { values } = makeRichFixtures()
    const model = buildWritableValuesReferenceModel(values, 'rules')

    expect(model.tables).toHaveLength(1)
    const table = model.tables[0]
    expect(table.wholeTableSelectable).toBe(true)
    expect(table.columns.every((c) => !c.selectable)).toBe(true)
    expect(table.rows.every((r) => !r.selectable)).toBe(true)
    expect(
      table.rows.every((r) => r.cells.every((c) => c.selectable && !c.disabled)),
    ).toBe(true)
    expect(model.wholeTableValues.get(TABLE_EXPENSES)).toMatchObject({
      canSet: true,
      canAppend: false,
    })
    const checklistRow = model.rows.find(
      (r) => r.type === 'checklist' && r.name === 'Tasks',
    )
    expect(checklistRow).toBeDefined()
    expect(model.rowValues.get(checklistRow?.key ?? '')).toMatchObject({
      canSet: true,
      canAppend: true,
    })
    expect(
      model.cellValues.get(`${TABLE_EXPENSES}:${ROW_1}:${COL_COST}`),
    ).toMatchObject({
      canSet: true,
      ref: {
        kind: 'page_value',
        attrs: { doc: DOC, block: TABLE_EXPENSES, row: ROW_1, column: COL_COST },
      },
    })
    const pollClosedRow = model.rows.find(
      (r) => r.name === 'Poll: Lunch › Closed',
    )
    expect(pollClosedRow).toBeDefined()
  })
})
