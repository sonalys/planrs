import { fireEvent, within } from '@testing-library/svelte'
import { afterEach, beforeAll, expect } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import { analyzeAutomation, createProperty, declarePage, initWasm, setPluginCatalog, WasmCrdtDocument } from '@/lib/api/wasm'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { presenceState, resetFlowAwarenessTimers } from '@/lib/app/page/presence'
import { type ExpressionValues, expressionValues } from '@/lib/models/automations/expressionValues'
import { type Automation, type AutomationHandle, type AutomationProblem, type AutomationReport, type DslType, handleType, type PageVariable } from '@/lib/models/automations/automations'
import type { FlowGraph, FlowNode } from '@/lib/models/automations/flowGraph'
import {
  automationFromRulesDraft,
  type RulesDraft,
  rulesDraftFromAutomation,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/automations/rulesDraft'


export const DOC = '0190a000-0000-7000-8000-000000000001'
export const OTHER_DOC = '0190a000-0000-7000-8000-000000000099'
export const PROP_REMOTE = '0190a000-0000-7000-8000-000000000091'

export const CHECKLIST_TASKS = '0190a000-0000-7000-8000-00000000b001'
export const TABLE_EXPENSES = '0190a000-0000-7000-8000-00000000b002'
export const COL_AMOUNT = '0190a000-0000-7000-8000-00000000c001'
const COL_CATEGORY = '0190a000-0000-7000-8000-00000000c002'
export const COL_APPROVED = '0190a000-0000-7000-8000-00000000c003'
const ROW_EXPENSE_1 = '0190a000-0000-7000-8000-00000000d001'
const ROW_EXPENSE_2 = '0190a000-0000-7000-8000-00000000d002'
const HEADING_EXPENSES = '0190a000-0000-7000-8000-00000000d010'

export let PROP_STATUS = ''
export let PROP_TITLE = ''
export let PROP_SUMMARY = ''
export let PROP_CONFIDENCE = ''
export let PROP_PROGRESS = ''
export let PROP_TOTAL = ''
export let PROP_DONE = ''
let PROP_DUE = ''
export let PROP_TAGS = ''

let crdtSeedUpdate: Uint8Array = new Uint8Array()
let PROP_META_BY_NAME: Record<string, { id: string; name: string }> = {}
let HANDLES: Record<string, AutomationHandle> = {}
let LABELS: Record<string, string> = {}

const vProp = (propId: string, docId = DOC): string =>
  `v_${docId.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`
export const vBlock = (blockId: string, docId = DOC): string =>
  `v_${docId.replaceAll('-', '_')}_blk_${blockId.replaceAll('-', '_')}`
const vCol = (colId: string): string => `v_col_${colId.replaceAll('-', '_')}`

const PAGE_VARIABLES: PageVariable[] = [
  {
    key: 'prop:status',
    label: 'Status',
    description: 'Page property · text',
    path: ['Properties'],
    name: 'Status',
    handle: {
      kind: 'property',
      name: 'Status',
      type: 'string',
      source: { kind: 'property', label: 'Status' },
    },
  },
  {
    key: 'prop:title',
    label: 'Title',
    description: 'Page property · text',
    path: ['Properties'],
    name: 'Title',
    handle: {
      kind: 'property',
      name: 'Title',
      type: 'string',
      source: { kind: 'property', label: 'Title' },
    },
  },
  {
    key: 'prop:summary',
    label: 'Summary',
    description: 'Page property · text',
    path: ['Properties'],
    name: 'Summary',
    handle: {
      kind: 'property',
      name: 'Summary',
      type: 'string',
      source: { kind: 'property', label: 'Summary' },
    },
  },
  {
    key: 'prop:confidence',
    label: 'Confidence',
    description: 'Page property · integer',
    path: ['Properties'],
    name: 'Confidence',
    handle: {
      kind: 'property',
      name: 'Confidence',
      type: 'integer',
      source: { kind: 'property', label: 'Confidence' },
    },
  },
  {
    key: 'prop:progress',
    label: 'Progress',
    description: 'Page property · integer',
    path: ['Properties'],
    name: 'Progress',
    handle: {
      kind: 'property',
      name: 'Progress',
      type: 'integer',
      source: { kind: 'property', label: 'Progress' },
    },
  },
  {
    key: 'prop:total',
    label: 'Total',
    description: 'Page property · number',
    path: ['Properties'],
    name: 'Total',
    handle: {
      kind: 'property',
      name: 'Total',
      type: 'float',
      source: { kind: 'property', label: 'Total' },
    },
  },
  {
    key: 'prop:done',
    label: 'Done',
    description: 'Page property · boolean',
    path: ['Properties'],
    name: 'Done',
    handle: {
      kind: 'property',
      name: 'Done',
      type: 'boolean',
      source: { kind: 'property', label: 'Done' },
    },
  },
  {
    key: 'prop:due',
    label: 'Due',
    description: 'Page property · date',
    path: ['Properties'],
    name: 'Due',
    handle: {
      kind: 'property',
      name: 'Due',
      type: 'date',
      source: { kind: 'property', label: 'Due' },
    },
  },
  {
    key: 'prop:tags',
    label: 'Tags',
    description: 'Page property · list of text',
    path: ['Properties'],
    name: 'Tags',
    handle: {
      kind: 'property',
      name: 'Tags',
      type: 'list',
      item_type: 'string',
      source: { kind: 'property', label: 'Tags' },
    },
  },
  {
    key: 'list:tasks',
    label: 'Tasks',
    description: 'Checklist · entries',
    path: [],
    name: 'Checklist: Tasks',
    place: { block: CHECKLIST_TASKS },
    handle: {
      kind: 'list',
      block: CHECKLIST_TASKS,
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
      source: {
        kind: 'checklist',
        label: 'Tasks',
        block: CHECKLIST_TASKS,
        fields: { checked: 'checked', label: 'label' },
      },
    },
  },
  {
    key: 'list:expenses',
    label: 'Expenses',
    description: 'Table · rows',
    path: [],
    name: 'Table: Expenses',
    place: { block: TABLE_EXPENSES },
    handle: {
      kind: 'list',
      block: TABLE_EXPENSES,
      in_page: true,
      fields: {
        [vCol(COL_AMOUNT)]: { name: 'Amount', type: 'float' },
        [vCol(COL_CATEGORY)]: { name: 'Category', type: 'string' },
        [vCol(COL_APPROVED)]: { name: 'Approved', type: 'boolean' },
      },
      source: {
        kind: 'table',
        label: 'Expenses',
        block: TABLE_EXPENSES,
        fields: {
          [vCol(COL_AMOUNT)]: 'Amount',
          [vCol(COL_CATEGORY)]: 'Category',
          [vCol(COL_APPROVED)]: 'Approved',
        },
        columns: {
          [vCol(COL_AMOUNT)]: COL_AMOUNT,
          [vCol(COL_CATEGORY)]: COL_CATEGORY,
          [vCol(COL_APPROVED)]: COL_APPROVED,
        },
      },
    },
  },
]

export function buildPageExpressionValues(forEach: string | null): ExpressionValues {
  return expressionValues({
    variables: PAGE_VARIABLES,
    doc: DOC,
    property: (name) => PROP_META_BY_NAME[name] ?? null,
    forEach,
  })
}

export const SLACK_ID = '0190f5c2-0000-7000-8000-000000000401'
export const WEATHER_ID = '0190f5c2-0000-7000-8000-000000000402'

export const TEST_PLUGIN_CATALOG: PluginCatalog = {
  plugins: [
    {
      id: SLACK_ID,
      name: 'Slack',
      functions: [
        {
          name: 'post',
          wit_name: 'post',
          kind: 'command',
          about: 'Post a channel message',
          params: [
            { name: 'channel', type: { type: 'string' } },
            { name: 'message', type: { type: 'string' } },
          ],
          returns: {
            type: 'record',
            fields: {
              ok: { type: 'boolean' },
              ts: { type: 'string' },
            },
          },
        },
      ],
      triggers: [],
    },
  ],
}

import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'

export function newSeededCrdt(): WasmCrdtDocument {
  const crdt = new WasmCrdtDocument()
  declarePage(crdt, DOC)
  crdt.applyUpdate(crdtSeedUpdate)
  return crdt
}

export function analyzeDraft(
  draft: RulesDraft,
  opts?: { includeConflicts?: boolean },
): AutomationReport {
  const auto = automationFromRulesDraft(withTargetsOnly(draft))
  const report = JSON.parse(
    analyzeAutomation(
      JSON.stringify(auto),
      DOC,
      JSON.stringify(HANDLES),
      JSON.stringify(LABELS),
      JSON.stringify([]),
    ),
  ) as AutomationReport
  const missing: AutomationProblem[] = untargeted(draft).map(
    ({ rule, index }) => ({
      part: 'action' as const,
      index,
      rule,
      message: 'pick what it writes to',
    }),
  )
  let conflicts: AutomationProblem[] = []
  if (opts?.includeConflicts) {
    const crdt = newSeededCrdt()
    try {
      conflicts = JSON.parse(
        crdt.automationConflicts(draft.id, JSON.stringify(auto)),
      ) as AutomationProblem[]
    } finally {
      crdt.free()
    }
  }
  return { ...report, problems: [...missing, ...report.problems, ...conflicts] }
}

export function contextFor(): {
  env: Record<string, DslType>
  labels: Record<string, string>
} {
  const env: Record<string, DslType> = {}
  for (const [key, handle] of Object.entries(HANDLES)) {
    env[key] = handleType(handle)
  }
  return { env, labels: LABELS }
}

export function roundTripThroughCrdt(draft: RulesDraft): RulesDraft {
  const crdt = newSeededCrdt()
  try {
    const stored = automationFromRulesDraft(draft)
    crdt.setAutomation(draft.id, JSON.stringify(stored))
    const all = JSON.parse(crdt.automations()) as Record<string, Automation>
    const loaded = all[draft.id]
    expect(
      loaded,
      'automation should persist in WasmCrdtDocument',
    ).toBeDefined()
    return rulesDraftFromAutomation(draft.id, loaded)
  } finally {
    crdt.free()
  }
}

export async function pickValueInTreeDialog(
  dialog: HTMLElement,
  valueName: string,
): Promise<void> {
  const search = within(dialog).getByRole('searchbox', {
    name: "Search the page's values",
  })
  await fireEvent.input(search, { target: { value: valueName } })
  const item = within(dialog).getByRole('treeitem', {
    name: new RegExp(`^${valueName}\\b`, 'i'),
  })
  await fireEvent.click(item)
  const pickBtn = within(dialog).getByRole('button', {
    name: new RegExp(`^Pick\\s+${valueName}`, 'i'),
  })
  await fireEvent.click(pickBtn)
}

export function setupAutomationFlowUsabilityHooks(): void {
  beforeAll(async () => {
    await initWasm()
    const seed = new WasmCrdtDocument()
    declarePage(seed, DOC)
    const now = 1_700_000_000_000
    PROP_STATUS = createProperty(
      seed,
      DOC,
      'Status',
      { type: 'string', value: 'Open' },
      now,
    ).id
    PROP_TITLE = createProperty(
      seed,
      DOC,
      'Title',
      { type: 'string', value: '' },
      now,
    ).id
    PROP_SUMMARY = createProperty(
      seed,
      DOC,
      'Summary',
      { type: 'string', value: '' },
      now,
    ).id
    PROP_CONFIDENCE = createProperty(
      seed,
      DOC,
      'Confidence',
      { type: 'integer', value: 75 },
      now,
    ).id
    PROP_PROGRESS = createProperty(
      seed,
      DOC,
      'Progress',
      { type: 'integer', value: 0 },
      now,
    ).id
    PROP_TOTAL = createProperty(
      seed,
      DOC,
      'Total',
      { type: 'float', value: 0 },
      now,
    ).id
    PROP_DONE = createProperty(
      seed,
      DOC,
      'Done',
      { type: 'boolean', value: false },
      now,
    ).id
    PROP_DUE = createProperty(
      seed,
      DOC,
      'Due',
      { type: 'date', value: '2026-12-31' },
      now,
    ).id
    PROP_TAGS = createProperty(
      seed,
      DOC,
      'Tags',
      { type: 'list', itemType: 'string', value: [] },
      now,
    ).id
    seed.setPageBlocks(
      JSON.stringify([
        { id: CHECKLIST_TASKS, type: 'checklist' },
        {
          id: HEADING_EXPENSES,
          type: 'heading',
          level: 2,
          value: '<p>Expenses</p>',
        },
        { id: TABLE_EXPENSES, type: 'table' },
      ]),
    )
    seed.addBlocks(
      JSON.stringify([
        {
          block: {
            id: '0190a000-0000-7000-8000-00000000e001',
            type: 'entry',
            label: 'Ship flow canvas',
            checked: false,
            indent: 0,
          },
          parent: CHECKLIST_TASKS,
        },
        {
          block: {
            id: COL_AMOUNT,
            type: 'column',
            name: 'Amount',
            columnType: 'float',
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: COL_CATEGORY,
            type: 'column',
            name: 'Category',
            columnType: 'string',
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: COL_APPROVED,
            type: 'column',
            name: 'Approved',
            columnType: 'boolean',
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: ROW_EXPENSE_1,
            type: 'row',
            [COL_AMOUNT]: { type: 'float', value: 42.5 },
            [COL_CATEGORY]: { type: 'string', value: 'Travel' },
            [COL_APPROVED]: { type: 'boolean', value: true },
          },
          parent: TABLE_EXPENSES,
        },
        {
          block: {
            id: ROW_EXPENSE_2,
            type: 'row',
            [COL_AMOUNT]: { type: 'float', value: 17.5 },
            [COL_CATEGORY]: { type: 'string', value: 'Meals' },
            [COL_APPROVED]: { type: 'boolean', value: false },
          },
          parent: TABLE_EXPENSES,
        },
      ]),
    )
    crdtSeedUpdate = seed.encodeState()
    seed.free()

    PROP_META_BY_NAME = {
      Status: { id: PROP_STATUS, name: 'Status' },
      Title: { id: PROP_TITLE, name: 'Title' },
      Summary: { id: PROP_SUMMARY, name: 'Summary' },
      Confidence: { id: PROP_CONFIDENCE, name: 'Confidence' },
      Progress: { id: PROP_PROGRESS, name: 'Progress' },
      Total: { id: PROP_TOTAL, name: 'Total' },
      Done: { id: PROP_DONE, name: 'Done' },
      Due: { id: PROP_DUE, name: 'Due' },
      Tags: { id: PROP_TAGS, name: 'Tags' },
    }

    HANDLES = {
      [vProp(PROP_STATUS)]: { kind: 'property', name: 'Status', type: 'string' },
      [vProp(PROP_TITLE)]: { kind: 'property', name: 'Title', type: 'string' },
      [vProp(PROP_SUMMARY)]: {
        kind: 'property',
        name: 'Summary',
        type: 'string',
      },
      [vProp(PROP_CONFIDENCE)]: {
        kind: 'property',
        name: 'Confidence',
        type: 'integer',
      },
      [vProp(PROP_PROGRESS)]: {
        kind: 'property',
        name: 'Progress',
        type: 'integer',
      },
      [vProp(PROP_TOTAL)]: { kind: 'property', name: 'Total', type: 'float' },
      [vProp(PROP_DONE)]: { kind: 'property', name: 'Done', type: 'boolean' },
      [vProp(PROP_DUE)]: { kind: 'property', name: 'Due', type: 'date' },
      [vProp(PROP_TAGS)]: {
        kind: 'property',
        name: 'Tags',
        type: 'list',
        item_type: 'string',
      },
      [vProp(PROP_REMOTE, OTHER_DOC)]: {
        kind: 'property',
        document: OTHER_DOC,
        name: 'RemoteStatus',
        type: 'string',
      },
      [vBlock(CHECKLIST_TASKS)]: {
        kind: 'list',
        block: CHECKLIST_TASKS,
        in_page: true,
        fields: {
          checked: { name: 'checked', type: 'boolean' },
          label: { name: 'label', type: 'string' },
        },
      },
      [vBlock(TABLE_EXPENSES)]: {
        kind: 'list',
        block: TABLE_EXPENSES,
        in_page: true,
        fields: {
          [vCol(COL_AMOUNT)]: { name: 'Amount', type: 'float' },
          [vCol(COL_CATEGORY)]: { name: 'Category', type: 'string' },
          [vCol(COL_APPROVED)]: { name: 'Approved', type: 'boolean' },
        },
      },
    }

    LABELS = {
      [vProp(PROP_STATUS)]: 'Status',
      [vProp(PROP_TITLE)]: 'Title',
      [vProp(PROP_SUMMARY)]: 'Summary',
      [vProp(PROP_CONFIDENCE)]: 'Confidence',
      [vProp(PROP_PROGRESS)]: 'Progress',
      [vProp(PROP_TOTAL)]: 'Total',
      [vProp(PROP_DONE)]: 'Done',
      [vProp(PROP_DUE)]: 'Due',
      [vProp(PROP_TAGS)]: 'Tags',
      [vProp(PROP_REMOTE, OTHER_DOC)]: 'RemoteStatus',
      [vBlock(CHECKLIST_TASKS)]: 'Tasks',
      [vBlock(TABLE_EXPENSES)]: 'Expenses',
      [vCol(COL_AMOUNT)]: 'Amount',
      [vCol(COL_CATEGORY)]: 'Category',
      [vCol(COL_APPROVED)]: 'Approved',
    }
  })

  afterEach(() => {
    pluginCatalogState.catalog = null
    setPluginCatalog(JSON.stringify({ plugins: [] }))
    resetFlowAwarenessTimers()
    presenceState.flowPointers = {}
    presenceState.flowSelections = {}
    presenceState.flowViews = {}
    pageDocumentState.collabAwareness = null
  })
}

export function nodesOfKind<K extends FlowNode['kind']>(
  graph: FlowGraph,
  kind: K,
): Extract<FlowNode, { kind: K }>[] {
  return Object.values(graph.nodes).filter(
    (n): n is Extract<FlowNode, { kind: K }> => n.kind === kind,
  )
}

export function firstTriggerId(graph: FlowGraph): string {
  const trig = nodesOfKind(graph, 'trigger')[0]
  if (!trig) throw new Error('expected trigger node in graph')
  return trig.id
}

export function firstNodeEl(container: HTMLElement, selector: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(selector)
  if (!el) throw new Error(`expected element matching ${selector}`)
  return el
}

export function nodeIdOf(el: HTMLElement): string {
  const id = el.dataset.nodeId
  if (!id) throw new Error('expected data-node-id on flow card')
  return id
}

export async function clickPort(
  container: HTMLElement,
  nodeId: string,
  side: 'in' | 'out',
  portId: string,
): Promise<void> {
  const btn = container.querySelector<HTMLButtonElement>(
    `[data-port-node-id="${CSS.escape(nodeId)}"][data-port-side="${side}"][data-port-id="${CSS.escape(portId)}"]`,
  )
  if (!btn) {
    throw new Error(`expected port ${nodeId}:${side}:${portId}`)
  }
  await fireEvent.click(btn)
}

