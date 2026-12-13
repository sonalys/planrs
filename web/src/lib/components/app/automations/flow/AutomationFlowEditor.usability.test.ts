import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import {
  analyzeAutomation,
  checkExpressionDoc,
  completeExpressionDoc,
  createProperty,
  declarePage,
  expressionPmFromXml,
  expressionXmlFromPm,
  importExpressionText,
  initWasm,
  setPluginCatalog,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import {
  presenceState,
  resetFlowAwarenessTimers,
} from '@/lib/app/page/presence'
import {
  type AwarenessFlowPointer,
  type AwarenessFlowSelection,
  type AwarenessFlowView,
  collectAwarenessPresence,
  FLOW_POINTER_FIELD,
  FLOW_SELECTION_FIELD,
  FLOW_VIEW_FIELD,
  MAX_FLOW_SELECTION,
} from '@/lib/collab/awareness'
import {
  type ExpressionValues,
  expressionValues,
} from '@/lib/models/automations/expressionValues'
import {
  type Automation,
  type AutomationHandle,
  type AutomationProblem,
  type AutomationReport,
  conditionExprXmlValues,
  type DslType,
  flattenConditionExprToXml,
  handleType,
  type PageVariable,
} from '@/lib/models/automations/automations'
import { compileFlowToRules } from '@/lib/models/automations/flowCompile'
import { hydrateFlowGraph } from '@/lib/models/automations/flowDecompile'
import {
  addNode,
  availableDataPills,
  connectPorts,
  createEmptyFlowGraph,
  type FlowGraph,
  type FlowNode,
  graphProblems,
  isReferenceWriteGate,
  MAX_EVENTS,
  MAX_FLOW_NODES,
  MAX_RULES,
  removeNode,
  setNodePosition,
  spawnValueForPort,
  updateNode,
} from '@/lib/models/automations/flowGraph'
import {
  automationFromRulesDraft,
  type RulesDraft,
  rulesDraftFromAutomation,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/automations/rulesDraft'

// ---------------------------------------------------------------------------
// Realistic multi-type page schema backed by a real WasmCrdtDocument
// ---------------------------------------------------------------------------

const DOC = '0190a000-0000-7000-8000-000000000001'
const OTHER_DOC = '0190a000-0000-7000-8000-000000000099'
const PROP_REMOTE = '0190a000-0000-7000-8000-000000000091'

const CHECKLIST_TASKS = '0190a000-0000-7000-8000-00000000b001'
const TABLE_EXPENSES = '0190a000-0000-7000-8000-00000000b002'
const COL_AMOUNT = '0190a000-0000-7000-8000-00000000c001'
const COL_CATEGORY = '0190a000-0000-7000-8000-00000000c002'
const COL_APPROVED = '0190a000-0000-7000-8000-00000000c003'
const ROW_EXPENSE_1 = '0190a000-0000-7000-8000-00000000d001'
const ROW_EXPENSE_2 = '0190a000-0000-7000-8000-00000000d002'
const HEADING_EXPENSES = '0190a000-0000-7000-8000-00000000d010'

let PROP_STATUS = ''
let PROP_TITLE = ''
let PROP_SUMMARY = ''
let PROP_CONFIDENCE = ''
let PROP_PROGRESS = ''
let PROP_TOTAL = ''
let PROP_DONE = ''
let PROP_DUE = ''
let PROP_TAGS = ''

let crdtSeedUpdate: Uint8Array = new Uint8Array()
let PROP_META_BY_NAME: Record<string, { id: string; name: string }> = {}
let HANDLES: Record<string, AutomationHandle> = {}
let LABELS: Record<string, string> = {}

const vProp = (propId: string, docId = DOC): string =>
  `v_${docId.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`
const vBlock = (blockId: string, docId = DOC): string =>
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

function buildPageExpressionValues(forEach: string | null): ExpressionValues {
  return expressionValues({
    variables: PAGE_VARIABLES,
    doc: DOC,
    property: (name) => PROP_META_BY_NAME[name] ?? null,
    forEach,
  })
}

const SLACK_ID = '0190f5c2-0000-7000-8000-000000000401'
const WEATHER_ID = '0190f5c2-0000-7000-8000-000000000402'

const TEST_PLUGIN_CATALOG: PluginCatalog = {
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

vi.mock('@/lib/app/plugins/pluginCatalog.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/plugins/pluginCatalog.svelte')>()
  return { ...actual, refreshPluginCatalog: vi.fn(async () => {}) }
})

vi.mock('@/lib/app/automations/automationValues', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/automations/automationValues')>()
  return {
    ...actual,
    pageExpressionValues: vi.fn((forEach: string | null) =>
      buildPageExpressionValues(forEach),
    ),
    pageBlock: vi.fn(() => null),
  }
})

import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'

function newSeededCrdt(): WasmCrdtDocument {
  const crdt = new WasmCrdtDocument()
  declarePage(crdt, DOC)
  crdt.applyUpdate(crdtSeedUpdate)
  return crdt
}

function analyzeDraft(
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

function contextFor(): {
  env: Record<string, DslType>
  labels: Record<string, string>
} {
  const env: Record<string, DslType> = {}
  for (const [key, handle] of Object.entries(HANDLES)) {
    env[key] = handleType(handle)
  }
  return { env, labels: LABELS }
}

function roundTripThroughCrdt(draft: RulesDraft): RulesDraft {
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

/** Real user flow inside `ValueTreePicker`: search/select the tree item and click Pick. */
async function pickValueInTreeDialog(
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

function nodesOfKind<K extends FlowNode['kind']>(
  graph: FlowGraph,
  kind: K,
): Extract<FlowNode, { kind: K }>[] {
  return Object.values(graph.nodes).filter(
    (n): n is Extract<FlowNode, { kind: K }> => n.kind === kind,
  )
}

function firstTriggerId(graph: FlowGraph): string {
  const trig = nodesOfKind(graph, 'trigger')[0]
  if (!trig) throw new Error('expected trigger node in graph')
  return trig.id
}

function firstNodeEl(container: HTMLElement, selector: string): HTMLElement {
  const el = container.querySelector<HTMLElement>(selector)
  if (!el) throw new Error(`expected element matching ${selector}`)
  return el
}

function nodeIdOf(el: HTMLElement): string {
  const id = el.dataset.nodeId
  if (!id) throw new Error('expected data-node-id on flow card')
  return id
}

async function clickPort(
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

// ---------------------------------------------------------------------------
// 1. ADVERSARIAL INVALID AUTOMATIONS
// ---------------------------------------------------------------------------

describe('Adversarial usability: invalid automations & guardrails', () => {
  it('1a-i. Type mismatches: filters operators & widgets, marks incompatible Data Pills accessibly, and does not mislabel bound incompatible pills', async () => {
    const initial: RulesDraft = {
      id: 'type-mismatch',
      name: 'Type checks',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/> &gt; 10</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: '<expression v="1">50</expression>',
            },
            {
              kind: 'append',
              target: { doc: DOC, property: PROP_TAGS },
              value: '<expression v="1">&quot;ok&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // 1. Condition comparing integer #Progress: string-only operators absent, right input numeric,
    //    NO Available Data drawer, and Connect a value popover marks incompatible #Status accessibly!
    const condCell = firstNodeEl(container, '[data-category="condition"]')
    await fireEvent.click(condCell)
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    expect(within(condInspector).queryByText('Available Data')).toBeNull()
    const opSelect = within(condInspector).getByLabelText(
      'Operator',
    ) as HTMLSelectElement
    const opValues = [...opSelect.options].map((o) => o.value)
    expect(opValues).toContain('gt')
    expect(opValues).not.toContain('contains')
    expect(opValues).not.toContain('starts_with')
    expect(opValues).not.toContain('ends_with')

    // FR-AUTO-295: Compare-to connects via visible canvas block (no hidden inline textbox)
    expect(within(condInspector).queryByLabelText('Compare to')).toBeNull()

    // Open Connect a value for Compare to (expects integer) -> incompatible #Status (text) is omitted while compatible integer #Progress and New whole number value are offered (FR-AUTO-251)!
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Compare to/,
      }),
    )
    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(within(picker).queryByRole('button', { name: /#Status/ })).toBeNull()
    expect(within(picker).queryByRole('button', { name: /^today / })).toBeNull()
    expect(
      within(picker).getByRole('button', { name: /#Progress/ }),
    ).toBeInTheDocument()
    expect(
      within(picker).getByRole('button', { name: /New int value/ }),
    ).toBeInTheDocument()
  })

  it('1a-ii. Type mismatches: bound incompatible pill must not falsely claim compatible/target-type, and picking an integer target after typing text must update widget to number', async () => {
    const initial: RulesDraft = {
      id: 'type-mismatch-2',
      name: 'Type switch checks',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: '<expression v="1">50</expression>',
            },
            {
              kind: 'append',
              target: { doc: DOC, property: PROP_TAGS },
              value: '<expression v="1">&quot;ok&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // 1. Reference write gate `#Progress` omits Available Data and If/Else authoring; Connect a value marks incompatible string #Status disabled for integer #Progress!
    const setCell = firstNodeEl(container, '[data-category="action"]')
    await fireEvent.click(setCell)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    expect(
      within(setInspector).queryByRole('button', { name: /If \/ Else/i }),
    ).toBeNull()
    // Jump to the wired numeric constant block and verify it renders a numeric input
    await fireEvent.click(
      within(setInspector).getByRole('button', { name: /^50 / }),
    )
    const numValInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(within(numValInspector).getByLabelText('int value')).toHaveAttribute(
      'type',
      'number',
    )

    // Re-select Set #Progress, disconnect the Set wire, and open Connect a value
    await fireEvent.click(setCell)
    const setInspector2 = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    await fireEvent.click(
      within(setInspector2).getByRole('button', {
        name: /Disconnect .* from Set/,
      }),
    )
    await fireEvent.click(
      within(setInspector2).getByRole('button', {
        name: 'Connect a value to Set',
      }),
    )
    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    // FR-AUTO-251: incompatible string #Status is omitted for integer target #Progress
    expect(
      within(picker).queryByRole('button', { name: /^#Status / }),
    ).toBeNull()
    expect(
      within(picker).getByRole('button', { name: /New int value/ }),
    ).toBeInTheDocument()

    // Wire compatible #Progress first, then jump to the wired Value block and rebind to incompatible string #Status
    await fireEvent.click(
      within(picker).getByRole('button', { name: /#Progress/ }),
    )
    await fireEvent.click(setCell)
    const setInspectorWired = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    const wiredValueBtns = within(setInspectorWired).getAllByRole('button', {
      name: /^#Progress /,
    })
    await fireEvent.click(wiredValueBtns[wiredValueBtns.length - 1])
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Status')

    // Re-selecting Set #Progress must flag the wired string #Status chip as incompatible!
    await fireEvent.click(setCell)
    const setInspectorAfter = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    const wiredRow = setInspectorAfter.querySelector(
      '.flow-wired-pill-row.incompatible',
    )
    expect(wiredRow).not.toBeNull()
    expect(setCell).toHaveClass('has-error')

    // Real WASM must block saving when string is wired into integer target
    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('1a-iv. Switching Set target to integer/boolean/date after typing a text literal updates the input widget instead of staying stuck as text', async () => {
    const initial: RulesDraft = {
      id: 'target-switch-literal',
      name: 'Target switch literal',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Write #Progress/ },
      ),
    )
    const setCard = firstNodeEl(container, '[data-category="value_source"]')
    const newSetInspector = screen.getByRole('complementary', {
      name: /Inspector: #Progress/,
    })
    // Creating an inline Value block on integer #Progress picks integer input automatically!
    await fireEvent.click(
      within(newSetInspector).getByRole('button', { name: /Connect a value/ }),
    )
    const intPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    // `today` / `now` must NOT be suggested on integer assignment targets!
    expect(
      within(intPicker).queryByRole('button', { name: /^today / }),
    ).toBeNull()
    expect(
      within(intPicker).queryByRole('button', { name: /^now / }),
    ).toBeNull()
    await fireEvent.click(
      within(intPicker).getByRole('button', {
        name: /New int value/i,
      }),
    )
    const intValInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(within(intValInspector).getByLabelText('int value')).toHaveAttribute(
      'type',
      'number',
    )

    // Switch reference block to #Done (boolean) and create inline boolean Value block -> renders boolean checkbox!
    await fireEvent.click(setCard)
    const setInsBool = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    await fireEvent.click(
      within(setInsBool).getByRole('button', {
        name: /Disconnect .* from Set/,
      }),
    )
    await fireEvent.click(
      within(setInsBool).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Done')
    await fireEvent.click(
      within(
        screen.getByRole('complementary', { name: /Inspector: #Done/ }),
      ).getByRole('button', { name: /Connect a value/ }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New bool value/i },
      ),
    )
    const boolValInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(
      within(boolValInspector).getByLabelText('bool value'),
    ).toHaveAttribute('type', 'checkbox')
  })

  it('1a-v. Wire-first Connect a value marks expected-type incompatibility immediately on Set Value (without Available Data wall or focusing an input)', async () => {
    const initial: RulesDraft = {
      id: 'pill-default-type',
      name: 'Default slot type hint',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: '<expression v="1">50</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const setCell = firstNodeEl(container, '[data-category="action"]')
    await fireEvent.click(setCell)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    await fireEvent.click(
      within(setInspector).getByRole('button', {
        name: /Disconnect .* from Set/,
      }),
    )
    await fireEvent.click(
      within(setInspector).getByRole('button', {
        name: 'Connect a value to Set',
      }),
    )
    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    // FR-AUTO-251: incompatible text #Status is omitted immediately for typed integer Set Value target
    expect(
      within(picker).queryByRole('button', { name: /^#Status / }),
    ).toBeNull()
    expect(
      within(picker).getByRole('button', { name: /#Progress/ }),
    ).toBeInTheDocument()
    expect(
      within(picker).getByRole('button', { name: /New int value/ }),
    ).toBeInTheDocument()
  })

  it('1a-iii. Appending a number to a string list (#Tags) is rejected by WASM with node badge', async () => {
    const initial: RulesDraft = {
      id: 'append-type-mismatch',
      name: 'Append mismatch',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'append',
              target: { doc: DOC, property: PROP_TAGS },
              value: '<expression v="1">&quot;ok&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const appendCell = firstNodeEl(container, '[data-category="action"]')
    await fireEvent.click(appendCell)
    const appendInspector = screen.getByRole('complementary', {
      name: /Inspector: Add to #Tags/,
    })
    expect(within(appendInspector).queryByText('Available Data')).toBeNull()
    expect(
      within(appendInspector).queryByRole('button', { name: /If \/ Else/i }),
    ).toBeNull()
    await fireEvent.click(
      within(appendInspector).getByRole('button', {
        name: /Disconnect .* from Add item/,
      }),
    )
    await fireEvent.click(
      within(appendInspector).getByRole('button', {
        name: 'Connect a value to Add item',
      }),
    )
    const appendPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    // FR-AUTO-251: incompatible integer #Progress is omitted for string list #Tags
    expect(
      within(appendPicker).queryByRole('button', { name: /#Progress/ }),
    ).toBeNull()
    expect(
      within(appendPicker).getByRole('button', { name: /New string value/ }),
    ).toBeInTheDocument()

    // Wire compatible #Status first, then jump to that Value block and rebind to integer #Progress -> real WASM rejects Save!
    await fireEvent.click(
      within(appendPicker).getByRole('button', {
        name: /#Status string Triggered value/,
      }),
    )
    await fireEvent.click(appendCell)
    await fireEvent.click(
      within(
        screen.getByRole('complementary', { name: /Inspector: Add to #Tags/ }),
      ).getByRole('button', { name: /^#Status string/ }),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Progress')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(appendCell).toHaveClass('has-error')
  })

  it('1b. Incompatible upstream Transform output (join -> string) into integer Set target is flagged clearly and blocked by WASM', async () => {
    const draft: RulesDraft = {
      id: 'tx-type-mismatch',
      name: 'Join to Integer',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/>.map(|entry| entry.label).join(&quot;, &quot;)</expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const txNode = container.querySelector<HTMLElement>(
      '[data-category="transform"]',
    )
    expect(txNode).not.toBeNull()
    expect(txNode?.textContent ?? '').toMatch(/text|string/i)

    const setNode = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    expect(setNode).toHaveClass('has-error')

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('1c. Out-of-scope change functions (FR-AUTO-162..168): hides old() on multi-value trigger AND warns without losing work when scope invalidates', async () => {
    const singleScoped: RulesDraft = {
      id: 'scope-invalidation',
      name: 'Track status transition',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: `<expression v="1"><value doc="${DOC}" of="old" property="${PROP_STATUS}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: singleScoped,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const setNode = firstNodeEl(container, '[data-category="action"]')
    expect(setNode).not.toHaveClass('has-error')
    await clickPort(container, nodeIdOf(setNode), 'in', 'set')
    const pickerBefore = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(pickerBefore).getByRole('button', {
        name: /old\(#Status\)/,
      }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })

    // Add a 2nd Trigger block via `+ Trigger` watching #Progress and wire it into Set.gate -> invalidates scope!
    // FR-AUTO-294: inline Add converging trigger button is removed from the sidebar.
    const trigNode = firstNodeEl(container, '[data-category="trigger"]')
    const trig1Id = nodeIdOf(trigNode)
    await fireEvent.click(trigNode)
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    expect(
      within(trigInspector).queryByRole('button', {
        name: /Add converging trigger/,
      }),
    ).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Add Trigger' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Watch a value/i },
      ),
    )
    const trig2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trig2Inspector).getByRole('button', { name: /Watch a value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Progress')
    const allTriggers = [
      ...container.querySelectorAll<HTMLElement>('[data-category="trigger"]'),
    ]
    expect(allTriggers).toHaveLength(2)
    const trig2Node = allTriggers.find((el) => nodeIdOf(el) !== trig1Id)
    if (!trig2Node) throw new Error('expected 2nd trigger node')
    await clickPort(container, nodeIdOf(trig2Node), 'out', 'out')
    await clickPort(container, nodeIdOf(setNode), 'in', 'gate')

    // 1. Affected Set node shows error badge from live WASM without crashing or erasing `old(#Status)`!
    expect(setNode).toHaveClass('has-error')
    expect(container.textContent ?? '').toMatch(/old\(#Status\)/)

    // 2. Selecting Set node again: inspector shows issue AND Connect a value hides `old(#Status)`!
    await fireEvent.click(setNode)
    const setInspectorAfter = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(setInspectorAfter.textContent ?? '').toMatch(/issues? on this step/i)
    await clickPort(container, nodeIdOf(setNode), 'in', 'set')
    const pickerAfter = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(pickerAfter).queryByRole('button', {
        name: /old\(#Status\)/,
      }),
    ).toBeNull()
    await fireEvent.keyDown(document, { key: 'Escape' })

    // 3. Save must be blocked by WASM
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()

    // 4. Removing the 2nd Trigger block recovers cleanly to 0 problems & Save succeeds!
    await fireEvent.click(trig2Node)
    const trigInspector2 = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trigInspector2).getByRole('button', { name: 'Delete Trigger' }),
    )
    expect(setNode).not.toHaveClass('has-error')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()

    // 5. Direct WASM checkRuleExpressionDocument / completeRuleExpressionDocument parity check
    const oldPm = expressionPmFromXml(
      `<expression v="1"><value doc="${DOC}" of="old" property="${PROP_STATUS}"/></expression>`,
    )
    expect('doc' in oldPm).toBe(true)
    if ('doc' in oldPm) {
      const ctx = contextFor()
      const multiHeader = `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed, <value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`
      const checkedMulti = checkExpressionDoc(oldPm.doc, {
        env: ctx.env,
        expected: { type: 'string' },
        item: '',
        labels: ctx.labels,
        rule: { on: multiHeader, page: DOC, now: Date.now() },
      })
      expect('diagnostics' in checkedMulti).toBe(true)
      if ('diagnostics' in checkedMulti) {
        expect(checkedMulti.diagnostics.length).toBeGreaterThan(0)
      }
      const emptyPm = expressionPmFromXml('<expression v="1"/>')
      if ('doc' in emptyPm) {
        const compMulti = completeExpressionDoc(emptyPm.doc, 1, {
          env: ctx.env,
          expected: null,
          item: '',
          labels: ctx.labels,
          rule: { on: multiHeader, page: DOC, now: Date.now() },
        })
        expect('completions' in compMulti).toBe(true)
        if ('completions' in compMulti) {
          expect(
            compMulti.completions.some((i) => i.label.startsWith('old(')),
          ).toBe(false)
        }
      }
    }
  })

  it('1d. Read-only removed(#Tasks) loop (FR-AUTO-169) & switching source from #Tasks to removed(#Tasks)', async () => {
    const writableLoop: RulesDraft = {
      id: 'loop-readonly-switch',
      name: 'Check all tasks',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/>.removed</expression>`,
          if: [],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/></expression>`,
              item: 'entry',
              actions: [
                {
                  kind: 'set',
                  target: { item: { field: 'checked' } },
                  value: '<expression v="1">true</expression>',
                },
              ],
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: writableLoop,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // FR-AUTO-265: Legacy for_each hydrates to compact Map List -> Set Value
    const mapNode = firstNodeEl(container, '.flow-node-map-card')
    expect(mapNode).not.toHaveClass('has-error')
    expect(container.querySelector('.flow-loop-container')).toBeNull()

    await clickPort(container, nodeIdOf(mapNode), 'in', 'list')
    const listPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    const removedOpt = within(listPicker).getByRole('button', {
      name: /removed\(#Checklist: Tasks\)/,
    })
    await fireEvent.click(removedOpt)

    // Map List is pure data transform, so mapping removed(#Checklist: Tasks) remains valid!
    expect(mapNode).not.toHaveClass('has-error')
  })

  it('1e. Inside expanded Map List: nested Map List is allowed while side-effect Actions are disabled', async () => {
    const withLoop: RulesDraft = {
      id: 'map-inner-guards',
      name: 'Map scope guards',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/></expression>`,
              item: 'entry',
              actions: [
                {
                  kind: 'set',
                  target: { item: { field: 'checked' } },
                  value: '<expression v="1">true</expression>',
                },
              ],
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: withLoop,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const mapNode = firstNodeEl(container, '.flow-node-map-card')
    await fireEvent.click(within(mapNode).getByRole('button', { name: /Open/ }))
    expect(
      screen.getByRole('navigation', { name: 'Map scope' }),
    ).toBeInTheDocument()

    // Action button in bottom toolbar is disabled inside pure Map List scope
    expect(
      screen.getByRole('button', { name: 'Add Action' }),
    ).toHaveAttribute('aria-disabled', 'true')

    // Transform palette inside Map List allows nested Map List and If / Else
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Transform' }),
    )
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    const nestedMapBtn = within(palette).getByRole('button', {
      name: /^Map List/,
    })
    expect(nestedMapBtn).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(nestedMapBtn)
    expect(container.querySelectorAll('.flow-node-map-card')).toHaveLength(1)
  })

  it('1e-ii. Plugin Call inside Map List on a scheduled rule is refused by construction while Plugin Query is available', async () => {
    const queryAndCmdCatalog: PluginCatalog = {
      plugins: [
        ...TEST_PLUGIN_CATALOG.plugins,
        {
          id: WEATHER_ID,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: { type: 'string' },
            },
          ],
          triggers: [],
        },
      ],
    }
    pluginCatalogState.catalog = queryAndCmdCatalog
    setPluginCatalog(JSON.stringify(queryAndCmdCatalog))

    const schedWithLoop: RulesDraft = {
      id: 'no-call-in-map',
      name: 'Scheduled map',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">every(time.day)</expression>',
          if: [],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/></expression>`,
              item: 'entry',
              actions: [
                {
                  kind: 'set',
                  target: { item: { field: 'checked' } },
                  value: '<expression v="1">true</expression>',
                },
              ],
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: schedWithLoop,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_draft: RulesDraft) => true),
        oncancel: vi.fn(),
      },
    })

    const mapNode = firstNodeEl(container, '.flow-node-map-card')
    await fireEvent.click(within(mapNode).getByRole('button', { name: /Open/ }))

    // + Value inside Map scope exposes Plugin Queries (`weather.current`), while + Action is disabled (no imperative Plugin Call commands)
    expect(screen.getByRole('button', { name: 'Add Action' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(palette).queryByRole('button', { name: /Slack\.post/ }),
    ).toBeNull()
    expect(
      within(palette).getByRole('button', { name: /Weather\.current/ }),
    ).not.toHaveAttribute('aria-disabled', 'true')
  })

  it('1f. FR-AUTO-198 two lanes writing the same target blocks Save with badges; If/Else Value in one lane passes WASM', async () => {
    const duplicateWrite: RulesDraft = {
      id: 'dup-write',
      name: 'Conflicting lanes',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/> == 100</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_STATUS },
              value: '<expression v="1">&quot;Done&quot;</expression>',
            },
          ],
        },
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/> &lt; 100</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_STATUS },
              value: '<expression v="1">&quot;In progress&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: duplicateWrite,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const [set0, set1] = [
      ...container.querySelectorAll<HTMLElement>('[data-category="action"]'),
    ]
    expect(set0).toHaveClass('collision')
    expect(set1).toHaveClass('collision')
    expect(set0?.getAttribute('aria-label')).toMatch(/FR-AUTO-198|same target/i)
    expect(set1?.getAttribute('aria-label')).toMatch(/FR-AUTO-198|same target/i)

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    unmount()

    const singleLaneIfElse: RulesDraft = {
      id: 'single-ifelse',
      name: 'Single lane status',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_STATUS },
              value: `<expression v="1">if <value doc="${DOC}" property="${PROP_PROGRESS}"/> == 100 { &quot;Done&quot; } else { &quot;In progress&quot; }</expression>`,
            },
          ],
        },
      ],
    }
    const onsaveClean = vi.fn(() => true)
    render(AutomationFlowEditor, {
      props: {
        draft: singleLaneIfElse,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveClean,
        oncancel: vi.fn(),
      },
    })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveClean).toHaveBeenCalledOnce()
  })

  it('1g. Same-rule in-place update is allowed (FR-AUTO-248), while cross-rule watch/write cycle (FR-AUTO-175) surfaces diagnostics on Trigger AND blocks Save', async () => {
    // Part A (FR-AUTO-248): single rule modifying and saving back to its own watched input is allowed.
    const selfUpdate: RulesDraft = {
      id: 'self-update',
      name: 'Trim status in place',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_STATUS },
              value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.trim()</expression>`,
            },
          ],
        },
      ],
    }

    const onsaveAllowed = vi.fn(() => true)
    const { container: allowedContainer, unmount: unmountAllowed } = render(
      AutomationFlowEditor,
      {
        props: {
          draft: selfUpdate,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: (d) => analyzeDraft(d, { includeConflicts: true }),
          context: contextFor,
          onsave: onsaveAllowed,
          oncancel: vi.fn(),
        },
      },
    )

    expect(
      allowedContainer.querySelector('[data-category="trigger"]'),
    ).not.toHaveClass('has-error')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveAllowed).toHaveBeenCalledTimes(1)
    unmountAllowed()

    // Part B (FR-AUTO-175): cross-rule watch/write cycle between two rules is still refused!
    const crossRuleCycle: RulesDraft = {
      id: 'cross-rule-cycle',
      name: 'Cross-rule status progress cycle',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: '<expression v="1">1</expression>',
            },
          ],
        },
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_STATUS },
              value: '<expression v="1">&quot;Loop&quot;</expression>',
            },
          ],
        },
      ],
    }

    // With real `crdt.automationConflicts` wired (which `reportForRules` MUST include!), Trigger node gets error badge!
    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: crossRuleCycle,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: (d) => analyzeDraft(d, { includeConflicts: true }),
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    expect(container.querySelector('[data-category="trigger"]')).toHaveClass(
      'has-error',
    )

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('1h. Plugin Call rules (FR-AUTO-133): blocked under value trigger, allowed & saveable under schedule, and switching trigger is guarded', async () => {
    pluginCatalogState.catalog = TEST_PLUGIN_CATALOG
    setPluginCatalog(JSON.stringify(TEST_PLUGIN_CATALOG))

    // Part A: Value-change trigger refuses Plugin Call in palette
    const valueTriggered: RulesDraft = {
      id: 'plugin-val',
      name: 'Value trigger no plugin',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [],
        },
      ],
    }

    const { container: valContainer, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: valueTriggered,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const valSurface = firstNodeEl(valContainer, '.flow-canvas-surface')
    const valTrigId = nodeIdOf(
      firstNodeEl(valContainer, '[data-category="trigger"]'),
    )
    const valTrigOut = valContainer.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${valTrigId}"][data-port-side="out"][data-port-id="out"]`,
    )
    if (!valTrigOut) throw new Error('expected value trigger When output port')
    await fireEvent.pointerDown(valTrigOut, {
      button: 0,
      pointerId: 31,
      clientX: 300,
      clientY: 110,
    })
    await fireEvent.pointerMove(valSurface, {
      pointerId: 31,
      buttons: 1,
      pointerType: 'mouse',
      clientX: 520,
      clientY: 150,
    })
    await fireEvent.pointerUp(valSurface, {
      pointerId: 31,
      pointerType: 'mouse',
      clientX: 520,
      clientY: 150,
    })
    const pal = screen.getByRole('dialog', { name: 'Connect new block' })
    const callOpt = within(pal).getByRole('button', { name: /Slack\.post/ })
    expect(callOpt).toHaveAttribute('aria-disabled', 'true')
    expect(callOpt.textContent ?? '').toMatch(/FR-AUTO-133|scheduled/i)
    unmount()

    // Part B: Scheduled trigger allows Plugin Call and MUST pass real WASM analysis & Save!
    const scheduled: RulesDraft = {
      id: 'plugin-sched',
      name: 'Scheduled slack ping',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">every(time.day)</expression>',
          if: [],
          actions: [
            {
              kind: 'call',
              value: `<expression v="1"><plugin id="${SLACK_ID}"/>.post(&quot;#ops&quot;, &quot;Morning&quot;)</expression>`,
              as: 'msg',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: scheduled,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // BUG CHECK: Real WASM `analyzeAutomation` must accept a valid scheduled Plugin Call!
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(
      onsave,
      'Valid scheduled Plugin Call must pass real WASM analysis and Save!',
    ).toHaveBeenCalledOnce()

    // On Trigger inspector, FR-AUTO-133 explanation is shown and FR-AUTO-294 locks configured trigger type (no sidebar switcher).
    const trigNode = firstNodeEl(container, '[data-category="trigger"]')
    await fireEvent.click(trigNode)
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    expect(trigInspector.textContent ?? '').toMatch(/only scheduled triggers/i)
    expect(
      within(trigInspector).queryByRole('button', { name: /Watch a value/ }),
    ).toBeNull()
  })

  it('1i. Schedule + cross-page value (FR-AUTO-042) surfaces error clearly and blocks Save', async () => {
    const crossPageSched: RulesDraft = {
      id: 'sched-cross-page',
      name: 'Cross-page schedule',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">schedule(&quot;0 9 * * *&quot;)</expression>',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: OTHER_DOC, property: PROP_REMOTE },
              value: '<expression v="1">&quot;Synced&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: crossPageSched,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    expect(
      container.querySelectorAll('.flow-node.has-error').length,
    ).toBeGreaterThan(0)

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    // FR-AUTO-292: Rhai & Diagnostics tab is removed; Save routes directly to the affected step's inspector.
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
    const inspector = container.querySelector('.flow-inspector')
    expect(inspector?.textContent ?? '').toMatch(/a schedule can use only/i)
  })

  it('1j. Untargeted actions, empty triggers, incomplete conditions, and empty Plugin Call params block Save with jump-to-node focus', async () => {
    pluginCatalogState.catalog = TEST_PLUGIN_CATALOG
    setPluginCatalog(JSON.stringify(TEST_PLUGIN_CATALOG))

    // Part A: Untargeted Set + empty Trigger -> clickable Save error jumps to offending node!
    const emptyWithAction: RulesDraft = {
      id: 'incomplete-1',
      name: 'Incomplete rule',
      enabled: true,
      rules: [
        {
          on: '',
          if: [],
          actions: [{ kind: 'set', target: null, value: '' }],
        },
      ],
    }

    const onsaveA = vi.fn(() => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: emptyWithAction,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveA,
        oncancel: vi.fn(),
      },
    })

    const saveBtnA = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtnA)
    expect(onsaveA).not.toHaveBeenCalled()
    expect(saveBtnA).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
    // Clicking the untargeted Action block surfaces its contextual error directly in the inspector.
    const untargetedAction = firstNodeEl(container, '[data-category="action"]')
    await fireEvent.click(untargetedAction)
    expect(untargetedAction).toHaveAttribute('aria-selected', 'true')
    const actInspectorA = container.querySelector('.flow-inspector')
    expect(actInspectorA?.textContent ?? '').toMatch(/pick what it writes to/i)
    unmount()

    // Part B: Empty Condition node OR incomplete Condition operand (`#Status == <empty>`)
    // MUST NOT silently drop the condition and allow Save!
    const validBase: RulesDraft = {
      id: 'incomplete-cond',
      name: 'Guarded status',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Updated&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsaveB = vi.fn(() => true)
    const { container: cB } = render(AutomationFlowEditor, {
      props: {
        draft: validBase,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveB,
        oncancel: vi.fn(),
      },
    })

    // Add a Condition and wire it into Set Value's gate -> active incomplete Condition MUST block Save!
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const condB = firstNodeEl(cB, '[data-category="condition"]')
    const setB = firstNodeEl(cB, '[data-category="action"]')
    await clickPort(cB, nodeIdOf(condB), 'out', 'out')
    await clickPort(cB, nodeIdOf(setB), 'in', 'gate')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(
      onsaveB,
      'Save must NOT succeed and silently drop an empty Condition node!',
    ).not.toHaveBeenCalled()

    await fireEvent.click(condB)
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Input/i,
      }),
    )
    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker).getByRole('button', {
        name: /#Status string Triggered value/,
      }),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(
      onsaveB,
      'Save must NOT succeed and silently drop a Condition row with an empty right-hand operand!',
    ).not.toHaveBeenCalled()
  })

  it('1j-ii. Empty Plugin Call required params block Save with clear diagnostics', async () => {
    pluginCatalogState.catalog = TEST_PLUGIN_CATALOG
    setPluginCatalog(JSON.stringify(TEST_PLUGIN_CATALOG))

    const sched: RulesDraft = {
      id: 'empty-call-param',
      name: 'Empty call param',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">every(time.day)</expression>',
          if: [],
          actions: [],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container: callContainer } = render(AutomationFlowEditor, {
      props: {
        draft: sched,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Slack\.post/ },
      ),
    )
    const schedTrigId = nodeIdOf(
      firstNodeEl(callContainer, '[data-category="trigger"]'),
    )
    const callNodeId = nodeIdOf(
      firstNodeEl(callContainer, '[data-category="plugin"]'),
    )
    await clickPort(callContainer, schedTrigId, 'out', 'out')
    await clickPort(callContainer, callNodeId, 'in', 'gate')
    const callSaveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(callSaveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(callSaveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('1j-iii. Incomplete second atomic Condition or incomplete Filter Rows predicate must NOT be silently dropped on Save', async () => {
    // 1. Existing valid Condition (#Status == "Open"), then add a 2nd atomic Condition via Block Add Bar and leave it empty!
    const baseCond: RulesDraft = {
      id: 'partial-cond',
      name: 'Partial condition guard',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;Open&quot;</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Updated&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: baseCond,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // Splice an AND Logic Gate onto the existing bool wire, then add a 2nd atomic Condition wired into it and leave it empty!
    const boolPlus = container.querySelector<HTMLButtonElement>(
      '.flow-edge-insert-btn[data-edge-kind="bool"]',
    )
    if (!boolPlus)
      throw new Error('expected + button on Condition -> Set:gate wire')
    await fireEvent.click(boolPlus)
    await fireEvent.click(
      within(
        screen.getByRole('dialog', { name: 'Insert step on wire' }),
      ).getByRole('button', { name: /Match All \(AND\)/ }),
    )
    const gateCard = firstNodeEl(container, '[data-category="logic_gate"]')
    expect(gateCard).not.toBeNull()
    const cond1Id = nodeIdOf(
      firstNodeEl(container, '[data-category="condition"]'),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const cond2Node = [
      ...container.querySelectorAll<HTMLElement>('[data-category="condition"]'),
    ].find((el) => el.dataset.nodeId !== cond1Id)
    if (!cond2Node) throw new Error('expected 2nd Condition card')
    await clickPort(container, nodeIdOf(cond2Node), 'out', 'out')
    await clickPort(container, nodeIdOf(gateCard), 'in', 'in:1')

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(
      onsave,
      'Save must NOT succeed while Condition 2 is empty/incomplete and silently drop it!',
    ).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    // Failed Save / Fix N issues jumps selection straight to the offending Condition node
    expect(cond2Node).toHaveAttribute('aria-selected', 'true')
  })

  it('1k. Hostile & arbitrary Rhai expressions: syntax errors, XML-forbidden chars, >2048 chars, and lossless arbitrary Rhai round-trip', async () => {
    const hostileCases = [
      '<expression v="1">1 + * 2</expression>',
      '<expression v="1">&quot;hello</expression>',
      '<expression v="1">foo_bar</expression>',
      '<expression v="1">let x = 1; x + 2</expression>',
    ]
    for (const badXml of hostileCases) {
      const badDraft: RulesDraft = {
        id: 'hostile',
        name: 'Hostile expr',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_PROGRESS },
                value: badXml,
              },
            ],
          },
        ],
      }

      const onsave = vi.fn(() => true)
      const { container, unmount } = render(AutomationFlowEditor, {
        props: {
          draft: badDraft,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave,
          oncancel: vi.fn(),
        },
      })

      expect(container.querySelector('[data-category="action"]')).toHaveClass(
        'has-error',
      )
      expect(
        screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
      ).toBeNull()
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save automation' }),
      )
      expect(onsave).not.toHaveBeenCalled()
      unmount()
    }

    // XML-forbidden characters (`\u0000`, `\u0007`) refused on importExpressionText and stripped by compiler
    const refusedNul = importExpressionText('hello\u0000world', '', false)
    expect('error' in refusedNul && refusedNul.error === 'forbidden').toBe(true)
    const refusedBel = importExpressionText('bell\u0007char', '', false)
    expect('error' in refusedBel && refusedBel.error === 'forbidden').toBe(true)

    let nulGraph = createEmptyFlowGraph('nul-lit', 'rules')
    nulGraph.name = 'Clean literals'
    const nulTrigId = firstTriggerId(nulGraph)
    nulGraph = updateNode(nulGraph, nulTrigId, (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: DOC, property: PROP_STATUS },
                event: 'changed',
              },
            ],
          }
        : n,
    )
    const setRes = addNode(nulGraph, 'set', { afterNodeId: nulTrigId })
    if (!setRes) throw new Error('expected setRes')
    nulGraph = updateNode(setRes.graph, setRes.nodeId, (n) =>
      n.kind === 'set'
        ? {
            ...n,
            target: { doc: DOC, property: PROP_SUMMARY },
            value: {
              kind: 'literal',
              valueType: 'string',
              value: 'a\u0000b\u0007c',
            },
          }
        : n,
    )
    const compiledClean = compileFlowToRules(nulGraph)
    const cleanAct = compiledClean.rules[0].actions[0]
    if (cleanAct.kind === 'set') {
      expect(cleanAct.value).not.toContain('\u0000')
      expect(cleanAct.value).not.toContain('\u0007')
      const pm = expressionPmFromXml(cleanAct.value)
      expect('doc' in pm).toBe(true)
    }

    // Huge expression (>2048 chars): does not crash editor or WASM
    const hugeXml = `<expression v="1">&quot;${'a'.repeat(3000)}&quot;</expression>`
    const hugeDraft: RulesDraft = {
      id: 'huge-expr',
      name: 'Huge expression',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: hugeXml,
            },
          ],
        },
      ],
    }
    const { container: hugeContainer, unmount: unmountHuge } = render(
      AutomationFlowEditor,
      {
        props: {
          draft: hugeDraft,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          oncancel: vi.fn(),
        },
      },
    )
    const hugeSet = firstNodeEl(hugeContainer, '[data-category="action"]')
    await fireEvent.click(hugeSet)
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
    unmountHuge()

    // Arbitrary valid Rhai that doesn't match a visual builder (`choose(true, 1 + 2 * 3, 0)`)
    // survives UI open -> switch nodes -> save -> WasmCrdtDocument -> reload losslessly!
    const arbitraryXml =
      '<expression v="1">choose(true, 1 + 2 * 3, 0)</expression>'
    const arbitraryDraft: RulesDraft = {
      id: 'arb-rhai',
      name: 'Arbitrary Rhai',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: arbitraryXml,
            },
          ],
        },
      ],
    }
    const onsaveArb = vi.fn((_draft: RulesDraft) => true)
    const { container: arbContainer, unmount: unmountArb } = render(
      AutomationFlowEditor,
      {
        props: {
          draft: arbitraryDraft,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: onsaveArb,
          oncancel: vi.fn(),
        },
      },
    )
    const arbSet = firstNodeEl(arbContainer, '[data-category="action"]')
    await fireEvent.click(arbSet)
    const arbTrig = firstNodeEl(arbContainer, '[data-category="trigger"]')
    await fireEvent.click(arbTrig)
    await fireEvent.click(arbSet)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveArb).toHaveBeenCalledOnce()
    const savedArb = onsaveArb.mock.calls[0][0] as RulesDraft
    const reloadedArb = roundTripThroughCrdt(savedArb)
    expect(reloadedArb.rules[0].actions[0]).toMatchObject({
      kind: 'set',
      target: { doc: DOC, property: PROP_PROGRESS },
      value: arbitraryXml,
    })
    unmountArb()
  })

  it('1l. Limits (MAX_RULES = 16, MAX_EVENTS = 8, MAX_FLOW_NODES = 120): enforces limits cleanly with clear affordance and no crash', async () => {
    let g = createEmptyFlowGraph('limits-test', 'rules')
    g.name = 'Maxed out'
    const trig0Id = firstTriggerId(g)
    g = updateNode(g, trig0Id, (n) =>
      n.kind === 'trigger'
        ? {
            ...n,
            events: [
              {
                kind: 'value_change' as const,
                attrs: { doc: DOC, property: PROP_STATUS },
                event: 'changed' as const,
              },
            ],
          }
        : n,
    )
    // Build first branch with MAX_EVENTS = 8 converging 1-event Trigger blocks wired to `firstAct`
    const firstAct = addNode(g, 'set', { afterNodeId: trig0Id })
    if (!firstAct) throw new Error('expected firstAct')
    g = firstAct.graph
    for (let i = 1; i < MAX_EVENTS; i += 1) {
      const extraTrig = addNode(g, 'trigger', {
        events: [
          {
            kind: 'value_change' as const,
            attrs: { doc: DOC, property: PROP_STATUS },
            event: 'changed' as const,
          },
        ],
      })
      if (!extraTrig) throw new Error(`failed adding converging trigger ${i}`)
      g = connectPorts(
        extraTrig.graph,
        extraTrig.nodeId,
        'out',
        firstAct.nodeId,
        'gate',
      )
    }
    // Build 17 independent trigger -> set rules to verify MAX_RULES = 16 guardrail
    for (let i = 1; i < MAX_RULES + 1; i += 1) {
      const t = addNode(g, 'trigger')
      if (!t) throw new Error(`failed adding trigger ${i}`)
      const a = addNode(t.graph, 'set', { afterNodeId: t.nodeId })
      if (!a) throw new Error(`failed adding action ${i}`)
      g = a.graph
    }
    expect(
      graphProblems(g).some((p) => p.message.includes(`${MAX_RULES} rules`)),
    ).toBe(true)

    // Fill remaining capacity up to MAX_FLOW_NODES so + Trigger / + Value are aria-disabled cleanly
    while (Object.keys(g.nodes).length < MAX_FLOW_NODES) {
      const extra = addNode(g, 'value_source')
      if (!extra) break
      g = extra.graph
    }
    expect(Object.keys(g.nodes)).toHaveLength(MAX_FLOW_NODES)
    expect(addNode(g, 'trigger')).toBeNull()

    const draft = compileFlowToRules(g)
    const { container: maxContainer } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    await fireEvent.click(firstNodeEl(maxContainer, '[data-category="trigger"]'))
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    expect(trigInspector).toHaveTextContent(
      `Trigger (${MAX_EVENTS}/${MAX_EVENTS})`,
    )
    expect(
      within(trigInspector).queryByRole('button', {
        name: /Add converging trigger/,
      }),
    ).toBeNull()

    const addTriggerBtn = screen.queryByRole('button', { name: 'Add Trigger' })
    expect(
      addTriggerBtn,
      'At MAX_FLOW_NODES = 120, + Trigger button should remain visible and aria-disabled with clear limit affordance',
    ).not.toBeNull()
    if (addTriggerBtn) {
      expect(addTriggerBtn).toHaveAttribute('aria-disabled', 'true')
    }
    // Zero legacy "Add rule" chrome!
    expect(screen.queryByRole('button', { name: /Add rule/i })).toBeNull()
  })
})

// ---------------------------------------------------------------------------
// 2. COMPLEX VALID STRUCTURES & EDGE CASES
// ---------------------------------------------------------------------------

describe('Adversarial usability: complex valid workflows & edge cases', () => {
  it('2a. Multi-step pipeline: Trigger -> AND + OR Conditions -> Filter Rows -> Column Aggregate (count & join) -> TemplatePillInput Set -> WASM 0 problems -> WasmCrdtDocument round-trip', async () => {
    const vals = buildPageExpressionValues(null)
    let g = createEmptyFlowGraph('pipeline-1', 'rules')
    g.name = 'Checklist progress report'
    const trigId = firstTriggerId(g)
    g = updateNode(
      g,
      trigId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  field: 'checked',
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )

    const c1 = addNode(g, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'gte',
        right: { kind: 'literal', valueType: 'integer', value: 0 },
      },
      values: vals,
    })
    if (!c1) throw new Error('c1')
    const v1 = spawnValueForPort(
      c1.graph,
      c1.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: PROP_PROGRESS } },
      undefined,
      vals,
    )
    if (!v1) throw new Error('v1')

    const c2 = addNode(v1.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'is_false',
        right: { kind: 'empty' },
      },
      values: vals,
    })
    if (!c2) throw new Error('c2')
    const v2 = spawnValueForPort(
      c2.graph,
      c2.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: PROP_DONE } },
      undefined,
      vals,
    )
    if (!v2) throw new Error('v2')

    const c3 = addNode(v2.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'eq',
        right: {
          kind: 'literal',
          valueType: 'string',
          value: 'Active',
        },
      },
      values: vals,
    })
    if (!c3) throw new Error('c3')
    const v3 = spawnValueForPort(
      c3.graph,
      c3.nodeId,
      'left',
      { kind: 'page_value', attrs: { doc: DOC, property: PROP_STATUS } },
      undefined,
      vals,
    )
    if (!v3) throw new Error('v3')

    const c4 = addNode(v3.graph, 'condition', {
      row: {
        kind: 'compare',
        id: 'row-0',
        left: { kind: 'empty' },
        operator: 'eq',
        right: {
          kind: 'literal',
          valueType: 'string',
          value: 'Review',
        },
      },
      values: vals,
    })
    if (!c4) throw new Error('c4')
    g = connectPorts(c4.graph, v3.nodeId, 'out', c4.nodeId, 'left', vals)

    const orGate = addNode(g, 'logic_gate', { gateOp: 'or', values: vals })
    if (!orGate) throw new Error('orGate')
    g = connectPorts(
      orGate.graph,
      c3.nodeId,
      'out',
      orGate.nodeId,
      'in:0',
      vals,
    )
    g = connectPorts(g, c4.nodeId, 'out', orGate.nodeId, 'in:1', vals)

    const andGate = addNode(g, 'logic_gate', { gateOp: 'and', values: vals })
    if (!andGate) throw new Error('andGate')
    g = connectPorts(
      andGate.graph,
      c1.nodeId,
      'out',
      andGate.nodeId,
      'in:0',
      vals,
    )
    g = connectPorts(g, c2.nodeId, 'out', andGate.nodeId, 'in:1', vals)
    g = connectPorts(g, orGate.nodeId, 'out', andGate.nodeId, 'in:add', vals)

    const txFilter = addNode(g, 'filter_rows', { values: vals })
    if (!txFilter) throw new Error('txFilter')
    g = updateNode(
      txFilter.graph,
      txFilter.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'filter_rows',
                source: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                },
                itemName: 'entry',
                predicate: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'compare',
                      id: 'row-0',
                      left: {
                        kind: 'ref',
                        ref: {
                          kind: 'item_field',
                          item: 'entry',
                          field: 'checked',
                        },
                      },
                      operator: 'is_true',
                      right: { kind: 'empty' },
                    },
                  ],
                },
              },
            }
          : n,
      vals,
    )

    const txCount = addNode(g, 'column_aggregate', { values: vals })
    if (!txCount) throw new Error('txCount')
    g = updateNode(
      txCount.graph,
      txCount.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'column_aggregate',
                source: { kind: 'transform_output', nodeId: txFilter.nodeId },
                op: 'count',
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, txFilter.nodeId, 'out', txCount.nodeId, 'source', vals)

    const txJoin = addNode(g, 'column_aggregate', { values: vals })
    if (!txJoin) throw new Error('txJoin')
    g = updateNode(
      txJoin.graph,
      txJoin.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'column_aggregate',
                source: { kind: 'transform_output', nodeId: txFilter.nodeId },
                field: 'label',
                op: 'join',
                param: ', ',
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, txFilter.nodeId, 'out', txJoin.nodeId, 'source', vals)

    const setAct = addNode(g, 'set', { afterNodeId: trigId, values: vals })
    if (!setAct) throw new Error('setAct')
    g = connectPorts(
      setAct.graph,
      andGate.nodeId,
      'out',
      setAct.nodeId,
      'gate',
      vals,
    )
    g = updateNode(
      g,
      setAct.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_SUMMARY },
              value: {
                kind: 'template',
                segments: [
                  { kind: 'text', text: 'Done (' },
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: txCount.nodeId },
                  },
                  { kind: 'text', text: '): ' },
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: txJoin.nodeId },
                  },
                  { kind: 'text', text: ' [' },
                  {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: DOC, property: PROP_STATUS },
                    },
                  },
                  { kind: 'text', text: ']' },
                ],
              },
            }
          : n,
      vals,
    )

    const compiled = compileFlowToRules(g)
    const report = analyzeDraft(compiled)
    expect(report.problems).toEqual([])
    expect(report.analysis?.runs_offline).toBe(true)
    for (const cond of compiled.rules[0].if) {
      for (const xmlStr of conditionExprXmlValues(cond)) {
        const pm = expressionPmFromXml(xmlStr)
        expect('doc' in pm).toBe(true)
        if ('doc' in pm) {
          const xml = expressionXmlFromPm(pm.doc)
          expect('xml' in xml && xml.xml).toBe(xmlStr)
        }
      }
    }

    const fromCrdt = roundTripThroughCrdt(compiled)
    const restored = hydrateFlowGraph(fromCrdt, vals)
    // FR-AUTO-273: legacy `filter_rows` migrates losslessly to a `filter_list` sub-canvas
    // containing its inner predicate condition (4 root conditions + 1 inner filter condition = 5).
    expect(nodesOfKind(restored, 'condition')).toHaveLength(5)
    expect(nodesOfKind(restored, 'logic_gate')).toHaveLength(2)
    expect(nodesOfKind(restored, 'filter_list')).toHaveLength(1)
    expect(nodesOfKind(restored, 'transform')).toHaveLength(2)
    expect(
      Object.values(restored.nodes).filter((n) =>
        isReferenceWriteGate(restored, n, vals),
      ),
    ).toHaveLength(1)
    expect(
      restored.edges.filter((e) => e.kind === 'data').length,
    ).toBeGreaterThanOrEqual(4)
    expect(compileFlowToRules(restored).rules).toEqual(compiled.rules)

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: fromCrdt,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
  })

  it('2b. For-Each with old(entry.checked) + If/Else Value + Append to #Tags passes WASM, round-trips cleanly, AND edits conditional in UI', async () => {
    const vals = buildPageExpressionValues(CHECKLIST_TASKS)
    let g = createEmptyFlowGraph('foreach-old', 'rules')
    g.name = 'Log checked transitions'
    const trigId = firstTriggerId(g)
    g = updateNode(
      g,
      trigId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  field: 'checked',
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )
    const mapRes = addNode(g, 'map_list', { afterNodeId: trigId, values: vals })
    if (!mapRes) throw new Error('mapRes')
    g = updateNode(
      mapRes.graph,
      mapRes.nodeId,
      (n) =>
        n.kind === 'map_list'
          ? {
              ...n,
              itemName: 'entry',
              list: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  of: 'edited',
                },
              },
            }
          : n,
      vals,
    )
    const condTx = addNode(g, 'conditional', {
      parentLoopId: mapRes.nodeId,
      values: vals,
    })
    if (!condTx) throw new Error('condTx')

    const pills = availableDataPills(condTx.graph, condTx.nodeId, vals)
    expect(
      pills.some(
        (p) =>
          p.ref.kind === 'item_field' &&
          p.ref.field === 'checked' &&
          p.ref.old === true,
      ),
    ).toBe(true)

    const mapEnd = Object.values(condTx.graph.nodes).find(
      (n) => n.kind === 'loop_end' && n.parentLoopId === mapRes.nodeId,
    )
    if (!mapEnd) throw new Error('mapEnd')
    g = updateNode(
      condTx.graph,
      condTx.nodeId,
      (n) =>
        n.kind === 'transform' && n.config.kind === 'conditional'
          ? {
              ...n,
              config: {
                kind: 'conditional',
                condition: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'compare',
                      id: 'row-0',
                      left: {
                        kind: 'ref',
                        ref: {
                          kind: 'item_field',
                          item: 'entry',
                          field: 'checked',
                          old: true,
                        },
                      },
                      operator: 'is_false',
                      right: { kind: 'empty' },
                    },
                  ],
                },
                whenTrue: {
                  kind: 'ref',
                  ref: { kind: 'item_field', item: 'entry', field: 'label' },
                },
                whenFalse: {
                  kind: 'literal',
                  valueType: 'string',
                  value: 'unchecked',
                },
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, condTx.nodeId, 'out', mapEnd.id, 'result', vals)
    const setTags = addNode(g, 'set', { afterNodeId: mapRes.nodeId, values: vals })
    if (!setTags) throw new Error('setTags')
    g = updateNode(
      setTags.graph,
      setTags.nodeId,
      (n) =>
        n.kind === 'set'
          ? { ...n, target: { doc: DOC, property: PROP_TAGS } }
          : n,
      vals,
    )
    g = connectPorts(g, mapRes.nodeId, 'out', setTags.nodeId, 'value', vals)

    const compiled = compileFlowToRules(g, vals)
    const report = analyzeDraft(compiled)
    expect(report.problems).toEqual([])

    const fromCrdt = roundTripThroughCrdt(compiled)
    const restored = hydrateFlowGraph(fromCrdt, vals)
    expect(compileFlowToRules(restored, vals).rules).toEqual(compiled.rules)

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: fromCrdt,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    const mapCard = firstNodeEl(container, '.flow-node-map-card')
    await fireEvent.click(within(mapCard).getByRole('button', { name: /Open/ }))
    const condCard = firstNodeEl(container, `[data-node-id="${condTx.nodeId}"]`)
    await fireEvent.click(condCard)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: If \/ Else/,
    })
    expect(
      within(inspector).getByText('Then'),
    ).toBeInTheDocument()
    expect(
      within(inspector).getByText('Else'),
    ).toBeInTheDocument()
  })

  it('2c. Formula mode (on: None) updates auto-watched source card live and converts to Triggered Flow without losing actions (FR-AUTO-196)', async () => {
    const formulaDraft: RulesDraft = {
      id: 'formula-live',
      name: 'Live formula',
      enabled: true,
      rules: [
        {
          on: '',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: formulaDraft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const sourceCard = firstNodeEl(container, '[data-category="formula"]')
    expect(sourceCard).toHaveTextContent('Status')

    // Add a 2nd Set reference write gate (#Total) wired from Formula reading #Progress -> auto-watched card MUST update live!
    const existingActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Write #Total/ },
      ),
    )
    const set2Card = [
      ...container.querySelectorAll<HTMLElement>('[data-category="value_source"]'),
    ].find((el) => el.textContent?.includes('#Total'))
    if (!set2Card) throw new Error('expected 2nd Set #Total card')
    await clickPort(container, nodeIdOf(sourceCard), 'out', 'out')
    await clickPort(container, nodeIdOf(set2Card), 'in', 'gate')
    await fireEvent.click(set2Card)
    const set2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Total/,
    })
    await fireEvent.click(
      within(set2Inspector).getByRole('button', { name: 'Connect a value to Set' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /#Progress/ },
      ),
    )
    expect(existingActId).toBeTruthy()

    expect(
      sourceCard.textContent ?? '',
      'Formula auto-watched source card must update live when a new input (#Progress) is read!',
    ).toMatch(/Progress/)

    // Convert to Triggered Flow -> preserves both Set actions and removes Formula pill (FR-AUTO-244 omits `Flow` chip)!
    await fireEvent.click(
      screen.getAllByRole('button', { name: 'Convert to Triggered Flow' })[0],
    )
    expect(screen.queryByText('Flow')).toBeNull()
    expect(container.querySelectorAll('[data-category="action"]')).toHaveLength(
      2,
    )
  })

  it('2d. Node drag + extreme/negative ui coordinates + WasmCrdtDocument save/reload + Tidy reset', async () => {
    const initial: RulesDraft = {
      id: 'drag-ui',
      name: 'Draggable flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Dragged&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_draft: RulesDraft) => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const trigNode = firstNodeEl(container, '[data-category="trigger"]')
    const actNode = firstNodeEl(container, '[data-category="action"]')
    const trigId = nodeIdOf(trigNode)
    const actId = nodeIdOf(actNode)
    const trigHeader = trigNode.querySelector<HTMLElement>('.flow-node-header')
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    if (!trigHeader || !surface) {
      throw new Error('expected trigger node & canvas surface')
    }
    // Select Trigger first so its inspector is open before testing that dragging preserves it
    await fireEvent.click(trigNode)
    expect(
      screen.queryByRole('complementary', { name: /Inspector: Trigger/ }),
    ).not.toBeNull()

    await fireEvent.pointerDown(trigHeader, {
      button: 0,
      pointerId: 1,
      clientX: 200,
      clientY: 200,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 1,
      clientX: 40,
      clientY: 80,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 1,
      clientX: 40,
      clientY: 80,
    })
    // Real browsers fire a synthetic `click` on the surface right after `pointerup` when pointer ends on canvas!
    await fireEvent.click(surface)
    // Dragging a selected node should NOT accidentally close its inspector!
    expect(
      screen.queryByRole('complementary', { name: /Inspector: Trigger/ }),
      'Dragging a node should not close its inspector when the trailing click event fires on the canvas',
    ).not.toBeNull()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    const savedTrigPos = saved.flow?.nodes.find((n) => n.id === trigId)?.pos
    expect(savedTrigPos).toBeDefined()
    expect(savedTrigPos?.x).toBeLessThan(0)
    unmount()

    let extremeGraph = hydrateFlowGraph(saved)
    extremeGraph = setNodePosition(extremeGraph, actId, {
      x: 999_999,
      y: -999_999,
    })
    const extremeCompiled = compileFlowToRules(extremeGraph)
    expect(
      extremeCompiled.flow?.nodes.find((n) => n.id === actId)?.pos,
    ).toEqual({
      x: 100_000,
      y: -100_000,
    })
    const restoredFromCrdt = roundTripThroughCrdt(extremeCompiled)
    expect(
      restoredFromCrdt.flow?.nodes.find((n) => n.id === trigId)?.pos,
    ).toEqual(savedTrigPos)
    expect(
      restoredFromCrdt.flow?.nodes.find((n) => n.id === actId)?.pos,
    ).toEqual({
      x: 100_000,
      y: -100_000,
    })

    const onsaveAfterTidy = vi.fn((_draft: RulesDraft) => true)
    const { container: c2 } = render(AutomationFlowEditor, {
      props: {
        draft: restoredFromCrdt,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveAfterTidy,
        oncancel: vi.fn(),
      },
    })
    const restoredAct = firstNodeEl(c2, `[data-node-id="${actId}"]`)
    expect(restoredAct.style.left).toBe('100000px')
    expect(restoredAct.style.top).toBe('-100000px')

    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))
    expect(restoredAct.style.left).not.toBe('100000px')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveAfterTidy).toHaveBeenCalledOnce()
    expect(
      onsaveAfterTidy.mock.calls[0][0].flow?.nodes.find((n) => n.id === actId)
        ?.pos.x,
    ).toBeLessThan(10_000)
  })

  it('2e. Keyboard-only workflow + Narrow viewport (<640px) dialog inspector + Read-only (FR-AUTO-033) immutability', async () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes('639px'),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }))

    try {
      const twoLanes: RulesDraft = {
        id: 'kbd-narrow',
        name: 'Keyboard flow',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_SUMMARY },
                value: '<expression v="1">&quot;Initial&quot;</expression>',
              },
            ],
          },
          {
            on: `<expression v="1"><value doc="${DOC}" property="${PROP_PROGRESS}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_DONE },
                value: '<expression v="1">true</expression>',
              },
            ],
          },
        ],
      }

      const onchange = vi.fn((_d: RulesDraft | null) => {})
      const { container, unmount } = render(AutomationFlowEditor, {
        props: {
          draft: twoLanes,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange,
          oncancel: vi.fn(),
        },
      })

      await fireEvent.click(firstNodeEl(container, '[data-category="trigger"]'))
      const dialogInspector = screen.getByRole('dialog', {
        name: /Inspector: Trigger/,
      })
      expect(dialogInspector).toHaveAttribute('aria-modal', 'true')
      await fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('dialog', { name: /Inspector:/ })).toBeNull()

      const trig = firstNodeEl(container, '[data-category="trigger"]')
      const act0 = firstNodeEl(container, '[data-category="action"]')
      trig.focus()
      await fireEvent.keyDown(trig, { key: 'ArrowRight' })
      expect(act0).toHaveAttribute('tabindex', '0')
      await fireEvent.keyDown(act0, { key: 'Enter' })

      const actDialog = screen.getByRole('dialog', {
        name: /Inspector: Set #Summary/,
      })
      await fireEvent.click(
        within(actDialog).getByRole('button', {
          name: /Disconnect .* from Set/,
        }),
      )
      await fireEvent.click(
        within(actDialog).getByRole('button', {
          name: 'Connect a value to Set',
        }),
      )
      await fireEvent.click(
        within(
          screen.getByRole('dialog', { name: 'Connect a value' }),
        ).getByRole('button', {
          name: /#Status string Triggered value/,
        }),
      )
      // FR-AUTO-252: wired Set Value card displays its target (#Summary) cleanly without duplicating the wired value
      expect(act0).toHaveTextContent('#Summary')
      expect(container.textContent ?? '').toContain('#Status')
      expect(
        onchange.mock.calls.at(-1)?.[0]?.rules[0].actions[0],
      ).toMatchObject({
        kind: 'set',
      })
      unmount()

      const onChangeRo = vi.fn()
      const onSaveRo = vi.fn(() => true)
      const { container: roContainer } = render(AutomationFlowEditor, {
        props: {
          draft: twoLanes,
          page: DOC,
          pageTitle: 'QA',
          canEdit: false,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: onSaveRo,
          onchange: onChangeRo,
          oncancel: vi.fn(),
        },
      })

      expect(
        screen.queryByRole('button', { name: 'Save automation' }),
      ).toBeNull()
      expect(screen.queryByRole('button', { name: /Add step/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Add rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Move Rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Remove Rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Tidy/ })).toBeNull()
      expect(screen.queryByRole('toolbar', { name: 'Add blocks' })).toBeNull()
      expect(
        roContainer.querySelectorAll('.flow-edge-insert-btn'),
      ).toHaveLength(0)
      expect(
        roContainer.querySelectorAll('.flow-edge-disconnect-btn'),
      ).toHaveLength(0)

      const roAct = firstNodeEl(roContainer, '[data-category="action"]')
      const roActId = nodeIdOf(roAct)
      await fireEvent.click(roAct)
      const roInspector = screen.getByRole('dialog', {
        name: /Inspector: Set #Summary/,
      })
      expect(
        within(roInspector).queryByRole('button', { name: /Disconnect/ }),
      ).toBeNull()
      expect(
        within(roInspector).queryByRole('button', {
          name: /Connect a value/i,
        }),
      ).toBeNull()
      await fireEvent.keyDown(roAct, { key: 'Delete' })
      await fireEvent.keyDown(roAct, { key: '+' })
      expect(
        roContainer.querySelector(`[data-node-id="${roActId}"]`),
      ).not.toBeNull()
      expect(onChangeRo).not.toHaveBeenCalled()
      expect(onSaveRo).not.toHaveBeenCalled()
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  it('2f. Deleting an upstream Transform referenced by downstream Transform, Template, and Set degrades cleanly without silent corruption', async () => {
    const vals = buildPageExpressionValues(null)
    let g = createEmptyFlowGraph('del-tx', 'rules')
    g.name = 'Delete upstream transform'
    const trigId = firstTriggerId(g)
    g = updateNode(
      g,
      trigId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )

    const f = addNode(g, 'filter_rows', { values: vals })
    if (!f) throw new Error('f')
    g = updateNode(
      f.graph,
      f.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'filter_rows',
                source: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                },
                itemName: 'entry',
                predicate: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'compare',
                      id: 'row-0',
                      left: {
                        kind: 'ref',
                        ref: {
                          kind: 'item_field',
                          item: 'entry',
                          field: 'checked',
                        },
                      },
                      operator: 'is_true',
                      right: { kind: 'empty' },
                    },
                  ],
                },
              },
            }
          : n,
      vals,
    )
    const cnt = addNode(g, 'column_aggregate', { values: vals })
    if (!cnt) throw new Error('cnt')
    g = updateNode(
      cnt.graph,
      cnt.nodeId,
      (n) =>
        n.kind === 'transform'
          ? {
              ...n,
              config: {
                kind: 'column_aggregate',
                source: { kind: 'transform_output', nodeId: f.nodeId },
                op: 'count',
              },
            }
          : n,
      vals,
    )
    g = connectPorts(g, f.nodeId, 'out', cnt.nodeId, 'source', vals)

    const s1 = addNode(g, 'set', { afterNodeId: trigId, values: vals })
    if (!s1) throw new Error('s1')
    g = updateNode(
      s1.graph,
      s1.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_PROGRESS },
            }
          : n,
      vals,
    )
    g = connectPorts(g, cnt.nodeId, 'out', s1.nodeId, 'value', vals)

    const s2 = addNode(g, 'set', { afterNodeId: s1.nodeId, values: vals })
    if (!s2) throw new Error('s2')
    g = updateNode(
      s2.graph,
      s2.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_SUMMARY },
              value: {
                kind: 'template',
                segments: [
                  { kind: 'text', text: 'Count: ' },
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: cnt.nodeId },
                  },
                ],
              },
            }
          : n,
      vals,
    )

    const afterDelFilter = removeNode(g, f.nodeId)
    expect(nodesOfKind(afterDelFilter, 'transform')).toHaveLength(1)
    const reportAfterDelFilter = analyzeDraft(
      compileFlowToRules(afterDelFilter),
    )
    expect(reportAfterDelFilter.problems.length).toBeGreaterThan(0)

    const compiled = compileFlowToRules(g)
    const onsave = vi.fn(() => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: compiled,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // FR-AUTO-309: delete the transform via the top-right inspector header trash icon
    const tx1 = firstNodeEl(container, `[data-node-id="${cnt.nodeId}"]`)
    await fireEvent.click(tx1)
    const txInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(txInspector).getByRole('button', { name: /Delete/ }),
    )

    expect(
      container.querySelector(`[data-node-id="${s1.nodeId}"]`),
    ).toHaveClass('has-error')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 3. ADVERSARIAL FLOW AWARENESS (FR-AUTO-235)
// ---------------------------------------------------------------------------

describe('Adversarial usability: Flow Awareness (FR-AUTO-235)', () => {
  it('3a. Malformed/NaN/NUL/out-of-bounds/self remote awareness payloads are ignored safely without crashing the flow canvas', () => {
    const autoId = 'aware-hostile'
    const draft: RulesDraft = {
      id: autoId,
      name: 'Hostile awareness test',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Safe&quot;</expression>',
            },
          ],
        },
      ],
    }
    const decompiled = hydrateFlowGraph(draft, buildPageExpressionValues(null))
    const trigId = firstTriggerId(decompiled)
    const setId = nodesOfKind(decompiled, 'set')[0]?.id ?? 'n2'
    const validNodes = [
      setId,
      ...Array.from({ length: 79 }, (_, i) => `n${100 + i}`),
    ]
    const states = new Map<number, Record<string, unknown>>([
      // Self client must be skipped completely
      [
        1,
        {
          user: { name: 'Self', color: '#111111' },
          [FLOW_POINTER_FIELD]: { automation: autoId, x: 50, y: 60 },
          [FLOW_SELECTION_FIELD]: {
            automation: autoId,
            nodeIds: [trigId],
          },
          [FLOW_VIEW_FIELD]: { automation: autoId, x: 100, y: 100, zoom: 1 },
        },
      ],
      // NaN / Infinity / out-of-bounds coords & zoom
      [
        2,
        {
          user: { name: 'BadCoords', color: '#222222' },
          [FLOW_POINTER_FIELD]: { automation: autoId, x: Number.NaN, y: 10 },
          [FLOW_VIEW_FIELD]: {
            automation: autoId,
            x: 200_000,
            y: -200_000,
            zoom: 99,
          },
        },
      ],
      // NUL & control-char keys and bad zoom (0)
      [
        3,
        {
          user: { name: 'ControlChars', color: '#333333' },
          [FLOW_POINTER_FIELD]: {
            automation: `${autoId}\u0000evil`,
            x: 10,
            y: 20,
          },
          [FLOW_SELECTION_FIELD]: {
            automation: autoId,
            nodeIds: [`${trigId}\u0000`, '\u0007bad', '', 42, null],
          },
          [FLOW_VIEW_FIELD]: {
            automation: autoId,
            x: 10,
            y: 20,
            zoom: 0,
          },
        },
      ],
      // Oversized automation id (>128 chars)
      [
        4,
        {
          user: { name: 'LongKey', color: '#444444' },
          [FLOW_POINTER_FIELD]: {
            automation: 'a'.repeat(200),
            x: 10,
            y: 20,
          },
        },
      ],
      // Valid collaborator with >64 nodeIds (must cap cleanly to MAX_FLOW_SELECTION) + valid pointer/view
      [
        5,
        {
          user: { name: 'Ada', color: '#2563eb' },
          [FLOW_POINTER_FIELD]: { automation: autoId, x: 120, y: 80 },
          [FLOW_SELECTION_FIELD]: {
            automation: autoId,
            nodeIds: [`${trigId}\u0000`, ...validNodes],
          },
          [FLOW_VIEW_FIELD]: {
            automation: autoId,
            x: 240,
            y: 120,
            zoom: 1.25,
          },
        },
      ],
    ])

    const collected = collectAwarenessPresence(states, 1)
    expect(collected.flowPointers[autoId]).toHaveLength(1)
    expect(collected.flowPointers[autoId]?.[0]?.name).toBe('Ada')
    expect(collected.flowViews[autoId]).toHaveLength(1)
    expect(collected.flowViews[autoId]?.[0]?.name).toBe('Ada')
    expect(collected.flowSelections[autoId]).toHaveLength(1)
    const cleanIds = collected.flowSelections[autoId]?.[0]?.nodeIds ?? []
    expect(cleanIds.length).toBeGreaterThan(0)
    expect(cleanIds.length).toBeLessThanOrEqual(MAX_FLOW_SELECTION)
    expect(cleanIds).not.toContain(`${trigId}\u0000`)

    presenceState.flowPointers = collected.flowPointers
    presenceState.flowSelections = collected.flowSelections
    presenceState.flowViews = collected.flowViews

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel: vi.fn(),
      },
    })

    // Only Ada's cursor renders; zero hostile pointers or rings leak into DOM
    const pointers = container.querySelectorAll('.flow-remote-pointer')
    expect(pointers).toHaveLength(1)
    expect(pointers[0]).toHaveAttribute('data-flow-pointer', 'Ada')
    expect(
      container.querySelector(
        `[data-node-id="${setId}"] .flow-remote-selector-chip`,
      )?.textContent,
    ).toContain('Ada')
  })

  it('3b. Multiple collaborators selecting the same errored node and For-Each loop coexist cleanly alongside validation error badges', () => {
    const autoId = 'aware-multi-error'
    // First action has a live WASM type error (string assigned to integer #Progress) + second action is a For-Each loop!
    const draft: RulesDraft = {
      id: autoId,
      name: 'Multi selector + error',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/></expression>`,
            },
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/></expression>`,
              item: 'entry',
              actions: [],
            },
          ],
        },
      ],
    }
    const vals3b = buildPageExpressionValues(null)
    const decompiled = hydrateFlowGraph(draft, vals3b)
    const setId =
      Object.values(decompiled.nodes).find((n) =>
        isReferenceWriteGate(decompiled, n, vals3b),
      )?.id ?? ''
    const loopId = nodesOfKind(decompiled, 'map_list')[0]?.id ?? ''
    const adaSel: AwarenessFlowSelection = {
      clientId: 10,
      name: 'Ada',
      color: '#2563eb',
      nodeIds: [setId, loopId],
    }
    const bobSel: AwarenessFlowSelection = {
      clientId: 11,
      name: 'Bob',
      color: '#16a34a',
      nodeIds: [setId],
    }
    const adaPtr: AwarenessFlowPointer = {
      clientId: 10,
      name: 'Ada',
      color: '#2563eb',
      x: 320,
      y: 140,
    }
    presenceState.flowSelections = { [autoId]: [adaSel, bobSel] }
    presenceState.flowPointers = { [autoId]: [adaPtr] }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel: vi.fn(),
      },
    })

    const erroredSet = firstNodeEl(container, `[data-node-id="${setId}"]`)
    expect(erroredSet).toHaveClass('has-error')
    // FR-AUTO-295: errored cards omit the header `1 issue` chip and highlight the related gate/title in red.
    expect(erroredSet.querySelector('.flow-status-badge.error')).toBeNull()
    expect(
      erroredSet.querySelector('.flow-port-label.has-error, .flow-node-title.has-error'),
    ).not.toBeNull()
    expect(erroredSet.querySelectorAll('.flow-remote-ring')).toHaveLength(2)
    const chips = [
      ...erroredSet.querySelectorAll('.flow-remote-selector-chip'),
    ].map((el) => el.textContent?.trim() ?? '')
    expect(chips).toHaveLength(2)
    expect(chips[0]).toContain('Ada')
    expect(chips[1]).toContain('Bob')
    const label = erroredSet.getAttribute('aria-label') ?? ''
    expect(label).toMatch(/1 error/i)
    expect(label).toMatch(/Ada/)
    expect(label).toMatch(/Bob/)

    const loopNode = firstNodeEl(container, `[data-node-id="${loopId}"]`)
    expect(loopNode.querySelectorAll('.flow-remote-ring')).toHaveLength(1)
    expect(
      loopNode.querySelector('.flow-remote-selector-chip')?.textContent ?? '',
    ).toContain('Ada')
  })

  it('3c. Switching automations, cancelling, unmounting, and teammate departure clear local flow awareness and stop Following', async () => {
    const localState: Record<string, unknown> = {}
    const fakeAwareness = {
      getLocalState: () => localState,
      setLocalStateField: vi.fn((field: string, value: unknown) => {
        if (value === null) delete localState[field]
        else localState[field] = value
      }),
    }
    pageDocumentState.collabAwareness =
      fakeAwareness as unknown as typeof pageDocumentState.collabAwareness

    const adaViewA: AwarenessFlowView = {
      clientId: 20,
      name: 'Ada',
      color: '#2563eb',
      x: 400,
      y: 220,
      zoom: 1.2,
    }
    presenceState.flowViews = { 'flow-a': [adaViewA] }

    const makeDraft = (id: string): RulesDraft => ({
      id,
      name: `Flow ${id}`,
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Ok&quot;</expression>',
            },
          ],
        },
      ],
    })

    const oncancel = vi.fn()
    const { container, rerender, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: makeDraft('flow-a'),
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel,
      },
    })

    // Select Trigger on flow-a -> local flowSelection published for flow-a
    const trigAEl = firstNodeEl(container, '[data-category="trigger"]')
    const trigAId = nodeIdOf(trigAEl)
    await fireEvent.click(trigAEl)
    expect(localState[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'flow-a',
      nodeIds: [trigAId],
    })

    // Start following Ada on flow-a
    await fireEvent.click(screen.getByRole('button', { name: /Ada/ }))
    expect(screen.getByText('Following Ada')).toBeInTheDocument()

    // Move pointer over canvas -> publishes flowPointer for flow-a; pointerleave clears it
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    if (!surface) throw new Error('expected surface')
    await fireEvent.pointerMove(surface, { clientX: 150, clientY: 120 })
    expect(localState[FLOW_POINTER_FIELD]).toMatchObject({
      automation: 'flow-a',
    })
    await fireEvent.pointerLeave(surface)
    expect(localState[FLOW_POINTER_FIELD]).toBeUndefined()

    // Switch automation to flow-b -> clears flow-a awareness, publishes flow-b selection, stops Following!
    await rerender({ draft: makeDraft('flow-b') })
    expect(screen.queryByText('Following Ada')).toBeNull()
    const trigBId = nodeIdOf(
      firstNodeEl(container, '[data-category="trigger"]'),
    )
    expect(localState[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'flow-b',
      nodeIds: [trigBId],
    })

    // Follow Ada on flow-b, then Ada leaves -> Following stops automatically!
    presenceState.flowViews = {
      'flow-b': [{ ...adaViewA, x: 500 }],
    }
    const adaBtnB = await screen.findByRole('button', { name: /Follow Ada/ })
    await fireEvent.click(adaBtnB)
    expect(screen.getByText('Following Ada')).toBeInTheDocument()
    presenceState.flowViews = {}
    await vi.waitFor(() => {
      expect(screen.queryByText('Following Ada')).toBeNull()
    })

    // Clicking Cancel clears all local flow awareness fields cleanly
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(oncancel).toHaveBeenCalledOnce()
    expect(localState[FLOW_SELECTION_FIELD]).toBeUndefined()
    expect(localState[FLOW_POINTER_FIELD]).toBeUndefined()
    expect(localState[FLOW_VIEW_FIELD]).toBeUndefined()
    unmount()
  })

  it('3d. Following syncs viewport and cancels cleanly on Stop following, wheel, pointer pan, Zoom, Fit, and top-bar Tidy', async () => {
    const autoId = 'aware-follow'
    const adaView: AwarenessFlowView = {
      clientId: 30,
      name: 'Ada',
      color: '#2563eb',
      x: 500,
      y: 250,
      zoom: 1.5,
    }
    presenceState.flowViews = { [autoId]: [adaView] }

    const draft: RulesDraft = {
      id: autoId,
      name: 'Follow viewport flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Sync&quot;</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn((_d: RulesDraft) => true),
        oncancel: vi.fn(),
      },
    })

    const shell = container.querySelector<HTMLElement>('.flow-canvas-shell')
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    const world = container.querySelector<HTMLElement>('.flow-world')
    if (!shell || !surface || !world) throw new Error('expected canvas chrome')

    const startFollow = async () => {
      await fireEvent.click(screen.getByRole('button', { name: /Ada/ }))
      expect(screen.getByText('Following Ada')).toBeInTheDocument()
      expect(shell).toHaveClass('following')
    }

    // 1. Following tracks remote flowView updates and Stop following cancels cleanly
    await startFollow()
    const transform1 = world.style.transform
    presenceState.flowViews = {
      [autoId]: [{ ...adaView, x: 900, y: 400, zoom: 1.25 }],
    }
    await vi.waitFor(() => {
      expect(world.style.transform).not.toBe(transform1)
    })
    const followBanner = container.querySelector<HTMLElement>(
      '.flow-following-banner',
    )
    if (!followBanner) throw new Error('expected .flow-following-banner')
    await fireEvent.click(
      within(followBanner).getByRole('button', { name: 'Stop following Ada' }),
    )
    expect(screen.queryByText('Following Ada')).toBeNull()
    expect(shell).not.toHaveClass('following')

    // 2. Manual wheel cancels Follow
    await startFollow()
    await fireEvent.wheel(surface, { deltaX: 20, deltaY: 30 })
    expect(screen.queryByText('Following Ada')).toBeNull()

    // 3. Manual pointer drag pan cancels Follow
    await startFollow()
    await fireEvent.pointerDown(surface, {
      button: 0,
      pointerId: 5,
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 5,
      clientX: 160,
      clientY: 130,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 5,
      clientX: 160,
      clientY: 130,
    })
    expect(screen.queryByText('Following Ada')).toBeNull()

    // 4. Toolbar Zoom & Fit cancel Follow
    await startFollow()
    await fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }))
    expect(screen.queryByText('Following Ada')).toBeNull()

    await startFollow()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Fit flow to view' }),
    )
    expect(screen.queryByText('Following Ada')).toBeNull()

    // 5. Strictly ONE Tidy layout button (Canvas Controls island) cancels Follow cleanly!
    expect(screen.getAllByRole('button', { name: 'Tidy layout' })).toHaveLength(
      1,
    )
    await startFollow()
    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))
    expect(
      screen.queryByText('Following Ada'),
      'Clicking the canvas toolbar Tidy button while Following must cancel Follow!',
    ).toBeNull()
  })

  it('3e. Read-only viewer (canEdit: false) sees remote cursors/selections/teammates and can Follow/unfollow without mutating the draft', async () => {
    const autoId = 'aware-readonly'
    const draft: RulesDraft = {
      id: autoId,
      name: 'Read-only aware flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Locked&quot;</expression>',
            },
          ],
        },
      ],
    }
    const vals3e = buildPageExpressionValues(null)
    const roDecompiled = hydrateFlowGraph(draft, vals3e)
    const roSetId =
      Object.values(roDecompiled.nodes).find((n) =>
        isReferenceWriteGate(roDecompiled, n, vals3e),
      )?.id ?? ''
    presenceState.flowPointers = {
      [autoId]: [
        { clientId: 40, name: 'Ada', color: '#2563eb', x: 180, y: 90 },
        { clientId: 41, name: 'Bob', color: '#16a34a', x: 260, y: 120 },
      ],
    }
    presenceState.flowSelections = {
      [autoId]: [
        { clientId: 40, name: 'Ada', color: '#2563eb', nodeIds: [roSetId] },
      ],
    }
    // Only Ada has published a flowView; Bob has pointer only
    presenceState.flowViews = {
      [autoId]: [
        {
          clientId: 40,
          name: 'Ada',
          color: '#2563eb',
          x: 420,
          y: 210,
          zoom: 1.1,
        },
      ],
    }

    const onchange = vi.fn()
    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: false,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        onchange,
        oncancel: vi.fn(),
      },
    })

    // Remote cursors & selection chip visible to read-only viewer
    expect(container.querySelectorAll('.flow-remote-pointer')).toHaveLength(2)
    expect(
      container.querySelector(
        `[data-node-id="${roSetId}"] .flow-remote-selector-chip`,
      )?.textContent,
    ).toContain('Ada')

    // Clicking Bob (no flowView) is a safe no-op; clicking Ada starts Following!
    await fireEvent.click(screen.getByRole('button', { name: /Bob/ }))
    expect(screen.queryByText(/Following/)).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: /Ada/ }))
    expect(screen.getByText('Following Ada')).toBeInTheDocument()

    // Stop following via banner button
    const roBanner = container.querySelector<HTMLElement>(
      '.flow-following-banner',
    )
    if (!roBanner) throw new Error('expected .flow-following-banner')
    await fireEvent.click(
      within(roBanner).getByRole('button', { name: 'Stop following Ada' }),
    )
    expect(screen.queryByText('Following Ada')).toBeNull()

    // Zero mutations in read-only mode
    expect(onchange).not.toHaveBeenCalled()
    expect(onsave).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 4. ADVERSARIAL V2: BIDIRECTIONAL TYPE-CONSTRAINED WIRE INSERTION (FR-AUTO-236)
// ---------------------------------------------------------------------------

describe('Adversarial usability v2: bidirectional type-constrained wire insertion (FR-AUTO-236)', () => {
  it('4a. [#Confidence : number] -> [AND : boolean]: excludes is_empty/is not empty, offers numeric comparisons (=, >=, etc.), and splices cleanly with 0 WASM errors', async () => {
    const vals = buildPageExpressionValues(null)
    let g = createEmptyFlowGraph('wire-num-bool', 'rules')
    g.name = 'Confidence check'
    const trigId = firstTriggerId(g)
    g = updateNode(
      g,
      trigId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: PROP_CONFIDENCE },
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )
    const setRes = addNode(g, 'set', { afterNodeId: trigId, values: vals })
    if (!setRes) throw new Error('expected setRes')
    g = updateNode(
      setRes.graph,
      setRes.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_STATUS },
              value: {
                kind: 'literal',
                valueType: 'string',
                value: 'Reviewed',
              },
            }
          : n,
      vals,
    )
    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: compileFlowToRules(g),
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // Add a far-left Value block and rebind to #Confidence (integer)
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Confidence')
    // Add an AND Logic Gate and wire it into Set Value's gate
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )

    const confCard = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ].find((el) => el.textContent?.includes('#Confidence'))
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    const gateCard = firstNodeEl(container, '[data-category="logic_gate"]')
    const setCard = firstNodeEl(container, '[data-category="action"]')
    if (!confCard) throw new Error('expected #Confidence card')
    // Disconnect Trigger -> Set bypass so causality flows Trigger -> Condition -> AND -> Set (FR-AUTO-267)
    const directDisconnect = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id*="bool:${nodeIdOf(trigCard)}:out->${nodeIdOf(setCard)}:gate"]`,
    )
    if (!directDisconnect) {
      throw new Error('expected disconnect button for Trigger -> Set wire')
    }
    await fireEvent.click(directDisconnect)
    await clickPort(container, nodeIdOf(gateCard), 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')

    const confOut = confCard.querySelector<HTMLButtonElement>(
      '[data-port-side="out"][data-port-id="out"]',
    )
    const gateIn = gateCard.querySelector<HTMLButtonElement>(
      '[data-port-id="in:add"]',
    )
    if (!confOut || !gateIn)
      throw new Error('expected #Confidence out and AND in:add ports')

    // Click #Confidence out -> AND in:add must open bidirectional type-constrained condition palette!
    await fireEvent.click(confOut)
    await fireEvent.click(gateIn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    // FR-AUTO-236: `is empty` / `is not empty` MUST NOT appear for numeric #Confidence!
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /is not empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /contains/i }),
    ).toBeNull()
    // Numeric comparisons MUST appear (and is_empty / is_set MUST NOT)!
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_empty"]'),
    ).toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_set"]'),
    ).toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:eq"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:gt"]'),
    ).not.toBeNull()
    const gteBtn = spliceDialog.querySelector<HTMLButtonElement>(
      '[data-step-id="cond:gte"]',
    )
    if (!gteBtn) throw new Error('expected cond:gte button')
    expect(gteBtn).toBeInTheDocument()

    // Select >= -> splices atomic Condition between #Confidence and AND!
    await fireEvent.click(gteBtn)
    const condCard = firstNodeEl(container, '[data-category="condition"]')
    // Wire Trigger -> Condition.When so strict causality (FR-AUTO-267) is satisfied!
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, nodeIdOf(condCard), 'in', 'gate')
    await fireEvent.click(condCard)
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    // FR-AUTO-295: Compare-to connects via visible canvas block (spawn New int value -> 50)
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Compare to/i,
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New int value/i },
      ),
    )
    const intValInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    const compareInput = within(intValInspector).getByLabelText('int value')
    expect(compareInput).toHaveAttribute('type', 'number')
    await fireEvent.input(compareInput, { target: { value: '50' } })

    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
  })

  it('4b. [#Status : string] -> [Set #Title : string]: excludes is_empty & all boolean comparisons, offers trim/lower/upper, and splices cleanly with 0 WASM errors', async () => {
    for (const [labelRe, expectedRhai] of [
      [/Trim spaces/i, '.trim()'],
      [/Lowercase/i, '.lower()'],
      [/Uppercase/i, '.upper()'],
    ] as const) {
      const initial: RulesDraft = {
        id: `wire-str-str-${expectedRhai}`,
        name: 'Normalize title',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_TITLE },
                value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/></expression>`,
              },
            ],
          },
        ],
      }

      const onsave = vi.fn((_d: RulesDraft) => true)
      const { container, unmount } = render(AutomationFlowEditor, {
        props: {
          draft: initial,
          page: DOC,
          pageTitle: 'QA',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave,
          oncancel: vi.fn(),
        },
      })

      const setActId = nodeIdOf(
        firstNodeEl(container, '[data-category="action"]'),
      )
      const dataPlusBtn = container.querySelector<HTMLButtonElement>(
        `.flow-edge-insert-btn[data-edge-kind="data"][data-to-node="${setActId}"]`,
      )
      if (!dataPlusBtn) {
        throw new Error('expected + button on [#Status -> Set #Title] wire')
      }
      await fireEvent.click(dataPlusBtn)

      const spliceDialog = screen.getByRole('dialog', {
        name: 'Insert step on wire',
      })
      // Right block expects string, NOT boolean or integer!
      expect(
        within(spliceDialog).queryByRole('button', { name: /is empty/i }),
      ).toBeNull()
      expect(
        within(spliceDialog).queryByRole('button', { name: /is not empty/i }),
      ).toBeNull()
      expect(
        within(spliceDialog).queryByRole('button', { name: /Condition:/i }),
      ).toBeNull()
      expect(
        within(spliceDialog).queryByRole('button', {
          name: /Character length/i,
        }),
      ).toBeNull()
      expect(
        within(spliceDialog).getByRole('button', { name: /Trim spaces/i }),
      ).toBeInTheDocument()
      expect(
        within(spliceDialog).getByRole('button', { name: /Lowercase/i }),
      ).toBeInTheDocument()
      expect(
        within(spliceDialog).getByRole('button', { name: /Uppercase/i }),
      ).toBeInTheDocument()

      await fireEvent.click(
        within(spliceDialog).getByRole('button', { name: labelRe }),
      )
      expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save automation' }),
      )
      expect(onsave).toHaveBeenCalledOnce()
      const saved = onsave.mock.calls[0][0]
      expect(saved.rules[0].actions[0]).toMatchObject({
        kind: 'let',
        value: expect.stringContaining(expectedRhai),
      })
      expect(saved.rules[0].actions[1]).toMatchObject({
        kind: 'set',
      })
      const reloaded = roundTripThroughCrdt(saved)
      expect(reloaded.rules[0].actions).toEqual(saved.rules[0].actions)
      unmount()
    }
  })

  it('4c. [#Status : string] -> [AND : boolean]: offers is_empty, is, contains, and splices cleanly with 0 WASM errors', async () => {
    const initial: RulesDraft = {
      id: 'wire-str-bool',
      name: 'Empty status check',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value:
                '<expression v="1">&quot;Missing status&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // Add far-left Value block (#Status) and AND Logic Gate
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )

    const statusCard = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ].find((el) => el.textContent?.includes('#Status'))
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    const gateCard = firstNodeEl(container, '[data-category="logic_gate"]')
    const setCard = firstNodeEl(container, '[data-category="action"]')
    if (!statusCard) throw new Error('expected #Status card')
    const directDisconnect = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id*="bool:${nodeIdOf(trigCard)}:out->${nodeIdOf(setCard)}:gate"]`,
    )
    if (!directDisconnect) {
      throw new Error('expected disconnect button for Trigger -> Set wire')
    }
    await fireEvent.click(directDisconnect)
    await clickPort(container, nodeIdOf(gateCard), 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')

    const statusOut = statusCard.querySelector<HTMLButtonElement>(
      '[data-port-side="out"][data-port-id="out"]',
    )
    const gateIn = gateCard.querySelector<HTMLButtonElement>(
      '[data-port-id="in:add"]',
    )
    if (!statusOut || !gateIn) throw new Error('expected ports')

    await fireEvent.click(statusOut)
    await fireEvent.click(gateIn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_empty"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:is_set"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:eq"]'),
    ).not.toBeNull()
    expect(
      spliceDialog.querySelector('[data-step-id="cond:contains"]'),
    ).not.toBeNull()

    // Splicing unary `is empty` + wiring Trigger -> Condition.When produces a complete valid causal condition!
    const isEmptyBtn = spliceDialog.querySelector<HTMLButtonElement>(
      '[data-step-id="cond:is_empty"]',
    )
    if (!isEmptyBtn) throw new Error('expected cond:is_empty button')
    await fireEvent.click(isEmptyBtn)
    const condCard = firstNodeEl(container, '[data-category="condition"]')
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, nodeIdOf(condCard), 'in', 'gate')
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(flattenConditionExprToXml(saved.rules[0].if[0])).toContain(
      '.is_empty()',
    )
  })

  it('4d. [#Expenses : []row] -> [Set #Total : float] (real Stage 3 CRDT table): offers numeric Column Aggregates (sum/avg/min/max/count), excludes is_empty/join/Filter Rows, and splices cleanly', async () => {
    // Verify TABLE_EXPENSES is a real Stage 3 CRDT block table resolved natively by WasmCrdtDocument!
    const crdtProbe = newSeededCrdt()
    try {
      const probeDraft: RulesDraft = {
        id: 'probe-table',
        name: 'Probe',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: PROP_TOTAL },
                value: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/>.sum()</expression>`,
              },
            ],
          },
        ],
      }
      const handles = JSON.parse(
        crdtProbe.automationHandles(
          JSON.stringify(automationFromRulesDraft(probeDraft)),
          DOC,
          DOC,
        ),
      ) as Record<string, AutomationHandle>
      expect(handles[vBlock(TABLE_EXPENSES)]).toMatchObject({
        kind: 'list',
        block: TABLE_EXPENSES,
        in_page: true,
        source: { kind: 'table' },
      })
    } finally {
      crdtProbe.free()
    }

    // Rendered wire [#Expenses : []row] -> [Set #Total : float]
    const initial: RulesDraft = {
      id: 'wire-expenses-total',
      name: 'Total expenses',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_TOTAL },
              value: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const setActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    const dataPlusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="data"][data-to-node="${setActId}"]`,
    )
    if (!dataPlusBtn) {
      throw new Error('expected + button on [#Expenses -> Set #Total] wire')
    }
    await fireEvent.click(dataPlusBtn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    // Numeric Column Aggregates MUST appear!
    expect(
      within(spliceDialog).getByRole('button', { name: /Sum of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Average of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Minimum of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Maximum of #Amount/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Count/i }),
    ).toBeInTheDocument()
    // Incompatible steps MUST NOT appear!
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Join/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Filter Rows/i }),
    ).toBeNull()

    // Splice Sum of #Amount -> resolves type mismatch to 0 WASM errors and saves cleanly!
    await fireEvent.click(
      within(spliceDialog).getByRole('button', { name: /Sum of #Amount/i }),
    )
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(saved.rules[0].actions[0]).toMatchObject({
      kind: 'let',
      value: expect.stringContaining(`.sum()`),
    })
    expect(saved.rules[0].actions[1]).toMatchObject({
      kind: 'set',
    })
    expect(roundTripThroughCrdt(saved).rules[0].actions).toEqual(
      saved.rules[0].actions,
    )
  })

  it('4e. [#Expenses : []row] -> [For-Each : []row]: offers Filter Rows, excludes is_empty, sum, join, AND invalid scalar column lists', async () => {
    const initial: RulesDraft = {
      id: 'wire-expenses-foreach',
      name: 'Approve expenses',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
              item: 'row',
              actions: [
                {
                  kind: 'set',
                  target: { item: { column: COL_APPROVED } },
                  value: '<expression v="1">true</expression>',
                },
              ],
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const mapId = nodeIdOf(firstNodeEl(container, '.flow-node-map-card'))
    const dataPlusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="data"][data-to-node="${mapId}"][data-to-port="list"]`,
    )
    if (!dataPlusBtn) {
      throw new Error('expected + button on [#Expenses -> Map List] wire')
    }
    await fireEvent.click(dataPlusBtn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).getByRole('button', { name: /Filter List/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Sum/i }),
    ).toBeNull()
    expect(
      within(spliceDialog).queryByRole('button', { name: /Join/i }),
    ).toBeNull()
  })

  it('4f. [Compare : boolean] -> [Set Value : gate]: offers AND / OR / NOT Logic Gates only, excludes non-boolean transforms, and splices cleanly', async () => {
    const initial: RulesDraft = {
      id: 'wire-bool-gate',
      name: 'Guarded action',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;Closed&quot;</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Still open&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const setActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    const boolPlusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="bool"][data-to-node="${setActId}"][data-to-port="gate"]`,
    )
    if (!boolPlusBtn) {
      throw new Error('expected + button on [Compare -> Set Value:gate] wire')
    }
    await fireEvent.click(boolPlusBtn)

    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).getByRole('button', { name: /Match All \(AND\)/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Match Any \(OR\)/i }),
    ).toBeInTheDocument()
    const notBtn = within(spliceDialog).getByRole('button', {
      name: /NOT \(Invert\)/i,
    })
    expect(notBtn).toBeInTheDocument()
    // FR-AUTO-267: causal root-canvas operations (Math, Map List, etc.) ARE offered on bool causality wires!
    expect(
      within(spliceDialog).getByRole('button', { name: /Math/i }),
    ).toBeInTheDocument()
    expect(
      within(spliceDialog).getByRole('button', { name: /Map List/i }),
    ).toBeInTheDocument()

    // Splice NOT gate onto boolean wire -> 0 WASM errors and saves cleanly!
    await fireEvent.click(notBtn)
    expect(
      container.querySelector('[data-category="logic_gate"]'),
    ).not.toBeNull()
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    expect(
      flattenConditionExprToXml(onsave.mock.calls[0][0].rules[0].if[0]),
    ).toContain('!(')
  })
})

// ---------------------------------------------------------------------------
// 5. ADVERSARIAL V2: LEFT VALUE BLOCKS + ATOMIC CONDITIONS + AND/OR/NOT GATES
// ---------------------------------------------------------------------------

describe('Adversarial usability v2: Value blocks, atomic Conditions & boolean gate trees', () => {
  it('5a. Builds the Cron + 2-condition flow visually (Cron 0 9 * * 1-5 + #Status & #Confidence -> is "Ready" & >= 50 -> AND -> Set #Status = "Reviewed"), passes WASM, and round-trips all blocks & wires through WasmCrdtDocument', async () => {
    const blank: RulesDraft = {
      id: 'cron-two-cond',
      name: '',
      enabled: true,
      rules: [{ on: '', if: [], actions: [] }],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: blank,
        page: DOC,
        pageTitle: 'QA',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // 1. Name the automation
    await fireEvent.input(screen.getByLabelText('Name'), {
      target: { value: 'Weekday review' },
    })

    // 2. Configure Cron 0 9 * * 1-5 in the already-open Trigger inspector
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trigInspector).getByRole('button', { name: /Add schedule/ }),
    )
    const repeatsSelect =
      within(trigInspector).getByLabelText(/When 1: repeats/i)
    await fireEvent.change(repeatsSelect, { target: { value: 'cron' } })
    const cronInput = within(trigInspector).getByLabelText(/When 1: pattern/i)
    await fireEvent.input(cronInput, { target: { value: '0 9 * * 1-5' } })
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    expect(trigCard.textContent ?? '').toContain('0 9 * * 1-5')

    // 3. Add 2 far-left Value blocks (#Status and #Confidence) from the Block Add Bar!
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    const val1Inspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(val1Inspector).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Status')

    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    expect(
      container.querySelectorAll('[data-category="value_source"]').length,
      'Clicking + Value a second time must create a 2nd distinct Value block instead of silently deduplicating onto #Status!',
    ).toBe(2)
    const val2Inspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(val2Inspector).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Confidence')
    const valCards = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ]
    const statusValCard = valCards.find((el) =>
      el.textContent?.includes('#Status'),
    )
    const confValCard = valCards.find((el) =>
      el.textContent?.includes('#Confidence'),
    )
    if (!statusValCard || !confValCard)
      throw new Error('expected #Status and #Confidence value cards')

    // 4. Add Condition 1 (#Status is "Ready"), Condition 2 (#Confidence >= 50), and explicit AND Logic Gate
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const cond1Card = firstNodeEl(container, '[data-category="condition"]')
    const cond1Id = nodeIdOf(cond1Card)
    await clickPort(container, nodeIdOf(statusValCard), 'out', 'out')
    await clickPort(container, cond1Id, 'in', 'left')
    await fireEvent.click(cond1Card)
    const c1Inspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.click(
      within(c1Inspector).getByRole('button', {
        name: /Connect a value to Compare to/i,
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New string value/i },
      ),
    )
    await fireEvent.input(
      within(
        screen.getByRole('complementary', { name: /Inspector:/ }),
      ).getByLabelText('string value'),
      { target: { value: 'Ready' } },
    )

    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const cond2Card = [
      ...container.querySelectorAll<HTMLElement>('[data-category="condition"]'),
    ].find((el) => el.dataset.nodeId !== cond1Id)
    if (!cond2Card) throw new Error('expected condition 2 card')
    const cond2Id = nodeIdOf(cond2Card)
    await clickPort(container, nodeIdOf(confValCard), 'out', 'out')
    await clickPort(container, cond2Id, 'in', 'left')
    await fireEvent.click(cond2Card)
    const c2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.change(within(c2Inspector).getByLabelText('Operator'), {
      target: { value: 'gte' },
    })
    await fireEvent.click(
      within(c2Inspector).getByRole('button', {
        name: /Connect a value to Compare to/i,
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New int value/i },
      ),
    )
    await fireEvent.input(
      within(
        screen.getByRole('complementary', { name: /Inspector:/ }),
      ).getByLabelText('int value'),
      { target: { value: '50' } },
    )

    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )
    const gateCard = firstNodeEl(container, '[data-category="logic_gate"]')
    const gateId = nodeIdOf(gateCard)
    await clickPort(container, cond1Id, 'out', 'out')
    await clickPort(container, gateId, 'in', 'in:0')
    await clickPort(container, cond2Id, 'out', 'out')
    await clickPort(container, gateId, 'in', 'in:1')

    // 5. Add Write #Status reference gate via Add Action, connect "Reviewed", and wire AND -> #Status:gate
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Write #Status/ },
      ),
    )
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: #Status/,
    })
    await fireEvent.click(
      within(setInspector).getByRole('button', { name: /Connect a value/ }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New string value/i },
      ),
    )
    const revInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.input(within(revInspector).getByLabelText('string value'), {
      target: { value: 'Reviewed' },
    })
    const setCard = firstNodeEl(container, '[data-category="action"]')
    // Strict causality (FR-AUTO-267): Trigger -> (cond1, cond2) -> AND -> Set #Status!
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, cond1Id, 'in', 'gate')
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, cond2Id, 'in', 'gate')
    await clickPort(container, gateId, 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')

    // Verify 0 WASM errors and Save!
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(analyzeDraft(saved).problems).toEqual([])
    unmount()

    // Reload from WasmCrdtDocument into a fresh AutomationFlowEditor and assert ALL blocks & wires survive!
    const reloaded = roundTripThroughCrdt(saved)
    const { container: reloadedContainer } = render(AutomationFlowEditor, {
      props: {
        draft: reloaded,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    expect(
      reloadedContainer.querySelectorAll('[data-category="trigger"]'),
    ).toHaveLength(1)
    // `#Status`, `"Ready"` (Cond 1), `#Confidence`, `50` (Cond 2), `"Reviewed"` (Set value) + `#Status` write gate (`data-category="action"`)
    expect(
      reloadedContainer.querySelectorAll('[data-category="value_source"]'),
    ).toHaveLength(5)
    expect(
      reloadedContainer.querySelectorAll('[data-category="condition"]'),
    ).toHaveLength(2)
    expect(
      reloadedContainer.querySelectorAll('[data-category="logic_gate"]'),
    ).toHaveLength(1)
    expect(
      reloadedContainer.querySelectorAll('[data-category="action"]'),
    ).toHaveLength(1)
    expect(
      reloadedContainer.querySelector('[data-category="trigger"]')
        ?.textContent ?? '',
    ).toContain('0 9 * * 1-5')
    expect(
      reloadedContainer.querySelector('[data-category="logic_gate"]')
        ?.textContent ?? '',
    ).toContain('AND')
    // Wires: 0 exec (unified When), 4 bool (Trigger -> Set:gate, C1 -> AND, C2 -> AND, AND -> Set:gate), 2 data (#Status -> C1, #Confidence -> C2)
    expect(
      reloadedContainer.querySelectorAll('path.flow-edge-exec'),
    ).toHaveLength(0)
    // 5 bool causality wires: Trigger -> Cond 1, Trigger -> Cond 2, Cond 1 -> AND, Cond 2 -> AND, AND -> Set (FR-AUTO-267)
    expect(
      reloadedContainer.querySelectorAll('path.flow-edge-bool'),
    ).toHaveLength(5)
    // 5 data wires: #Status & "Ready" -> Cond 1, #Confidence & 50 -> Cond 2, "Reviewed" -> #Status:set (FR-AUTO-268, FR-AUTO-295)
    expect(
      reloadedContainer.querySelectorAll('path.flow-edge-data'),
    ).toHaveLength(5)
    expect(
      reloadedContainer.querySelectorAll('.flow-node.has-error'),
    ).toHaveLength(0)
  })

  it('5b. Builds nested (A AND B) OR C and NOT(A) boolean trees visually with 0 WASM errors and lossless WasmCrdtDocument reload', async () => {
    // Part 1: (A AND B) OR C
    const baseAnd: RulesDraft = {
      id: 'nested-bool-tree',
      name: 'Nested logic',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;Ready&quot;</expression>`,
            `<expression v="1"><value doc="${DOC}" property="${PROP_CONFIDENCE}"/> &gt;= 50</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Escalated&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsaveNested = vi.fn((_d: RulesDraft) => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: baseAnd,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveNested,
        oncancel: vi.fn(),
      },
    })

    // Splice an outer OR gate onto the existing [AND -> Set:gate] wire!
    const setActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    const boolPlus = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="bool"][data-to-node="${setActId}"][data-to-port="gate"]`,
    )
    if (!boolPlus) throw new Error('expected + on [AND -> Set:gate] wire')
    await fireEvent.click(boolPlus)
    await fireEvent.click(
      within(
        screen.getByRole('dialog', { name: 'Insert step on wire' }),
      ).getByRole('button', { name: /Match Any \(OR\)/ }),
    )
    // Add Condition C (#Done is true) wired directly into the OR gate via `Add new condition`
    await fireEvent.click(
      within(
        screen.getByRole('complementary', {
          name: /Inspector: Match Any \(OR\)/,
        }),
      ).getByRole('button', { name: /Add new condition/ }),
    )
    const c3Inspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.click(
      within(c3Inspector).getByRole('button', {
        name: /Connect a value to Input/i,
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /#Done\b/ },
      ),
    )

    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveNested).toHaveBeenCalledOnce()
    const savedNested = onsaveNested.mock.calls[0][0]
    expect(analyzeDraft(savedNested).problems).toEqual([])
    const reloadedNested = roundTripThroughCrdt(savedNested)
    const restoredNested = hydrateFlowGraph(
      reloadedNested,
      buildPageExpressionValues(null),
    )
    expect(nodesOfKind(restoredNested, 'condition')).toHaveLength(3)
    expect(nodesOfKind(restoredNested, 'logic_gate')).toHaveLength(2)
    expect(compileFlowToRules(restoredNested).rules).toEqual(savedNested.rules)
    unmount()

    // Part 2: NOT(A) via splicing NOT gate onto [Cond -> Set:gate] bool wire
    const baseSingle: RulesDraft = {
      id: 'not-gate-tree',
      name: 'Inverted guard',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;Closed&quot;</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Active&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsaveNot = vi.fn((_d: RulesDraft) => true)
    const { container: notContainer } = render(AutomationFlowEditor, {
      props: {
        draft: baseSingle,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveNot,
        oncancel: vi.fn(),
      },
    })
    const notSetId = nodeIdOf(
      firstNodeEl(notContainer, '[data-category="action"]'),
    )
    const notPlus = notContainer.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="bool"][data-to-node="${notSetId}"][data-to-port="gate"]`,
    )
    if (!notPlus) throw new Error('expected + on [Cond -> Set:gate] wire')
    await fireEvent.click(notPlus)
    await fireEvent.click(
      within(
        screen.getByRole('dialog', { name: 'Insert step on wire' }),
      ).getByRole('button', { name: /NOT \(Invert\)/ }),
    )
    expect(notContainer.querySelectorAll('.flow-node.has-error')).toHaveLength(
      0,
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveNot).toHaveBeenCalledOnce()
    const savedNot = onsaveNot.mock.calls[0][0]
    expect(analyzeDraft(savedNot).problems).toEqual([])
    const restoredNot = hydrateFlowGraph(
      roundTripThroughCrdt(savedNot),
      buildPageExpressionValues(null),
    )
    expect(nodesOfKind(restoredNot, 'condition')).toHaveLength(1)
    const notGates = nodesOfKind(restoredNot, 'logic_gate')
    expect(notGates).toHaveLength(1)
    expect(notGates[0]).toMatchObject({
      kind: 'logic_gate',
      op: 'not',
    })
  })
})

// ---------------------------------------------------------------------------
// 6. ADVERSARIAL V2: MULTIPLE TRIGGERS, SHARED-BRANCH GATING & ZERO RULE CHROME
// ---------------------------------------------------------------------------

describe('Adversarial usability v2: Multiple Triggers, Shared-Branch Gating (FR-AUTO-236) & Zero Rule Chrome', () => {
  it('6a. Zero "Rule 1", "Rule 2", "+ Add rule", or "Move rule" strings anywhere in rendered DOM', () => {
    const twoBranches: RulesDraft = {
      id: 'zero-rule-chrome',
      name: 'Clean trigger canvas',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;A&quot;</expression>',
            },
          ],
        },
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_CONFIDENCE}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_TITLE },
              value: '<expression v="1">&quot;B&quot;</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: twoBranches,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const allText = container.textContent ?? ''
    const allAria = [...container.querySelectorAll('[aria-label]')]
      .map((el) => el.getAttribute('aria-label') ?? '')
      .join(' | ')
    for (const forbidden of [
      /Rule 1/i,
      /Rule 2/i,
      /\+ Add rule/i,
      /Move rule/i,
    ]) {
      expect(allText).not.toMatch(forbidden)
      expect(allAria).not.toMatch(forbidden)
    }
  })

  it('6b & 6c. Exclusive trigger branches AND two independent trigger branches in one automation retain full trigger-specific outputs (old/added) and pass WASM', async () => {
    const vals = buildPageExpressionValues(null)
    let g = createEmptyFlowGraph('two-exclusive-branches', 'rules')
    g.name = 'Dual exclusive triggers'
    // Branch 0: #Status changed -> Set #Summary = old(#Status)
    const trig0Id = firstTriggerId(g)
    g = updateNode(
      g,
      trig0Id,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: PROP_STATUS },
                  event: 'changed',
                },
              ],
            }
          : n,
      vals,
    )
    const set0 = addNode(g, 'set', { afterNodeId: trig0Id, values: vals })
    if (!set0) throw new Error('set0')
    g = updateNode(
      set0.graph,
      set0.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_SUMMARY },
              value: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: PROP_STATUS },
                  of: 'old',
                },
              },
            }
          : n,
      vals,
    )

    // Branch 1: #Tasks added -> For-Each entry in added(#Tasks) -> Set entry.checked = true
    const trig1 = addNode(g, 'trigger', { values: vals })
    if (!trig1) throw new Error('trig1')
    g = updateNode(
      trig1.graph,
      trig1.nodeId,
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  event: 'added',
                },
              ],
            }
          : n,
      vals,
    )
    const map1 = addNode(g, 'map_list', { values: vals })
    if (!map1) throw new Error('map1')
    g = updateNode(
      map1.graph,
      map1.nodeId,
      (n) =>
        n.kind === 'map_list'
          ? {
              ...n,
              itemName: 'entry',
              list: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: CHECKLIST_TASKS },
                  of: 'added',
                },
              },
            }
          : n,
      vals,
    )
    const set1 = addNode(g, 'set', {
      afterNodeId: trig1.nodeId,
      values: vals,
    })
    if (!set1) throw new Error('set1')
    g = updateNode(
      set1.graph,
      set1.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, block: CHECKLIST_TASKS },
            }
          : n,
      vals,
    )
    g = connectPorts(g, map1.nodeId, 'out', set1.nodeId, 'value', vals)

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: compileFlowToRules(g, vals),
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // Branch 0 Set sees old(#Status) in Connect a value
    await clickPort(container, set0.nodeId, 'in', 'set')
    expect(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        {
          name: /old\(#Status\)/,
        },
      ),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })

    // Branch 1 Map List sees added(#Checklist: Tasks) in Connect a value
    await clickPort(container, map1.nodeId, 'in', 'list')
    expect(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        {
          name: /added\(#Checklist: Tasks\)/,
        },
      ),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })

    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    expect(analyzeDraft(onsave.mock.calls[0][0]).problems).toEqual([])
  })

  it('6d. Shared branch (2 converging triggers): hides old/added/removed/edited in Data Pills, refuses port wiring, flags live error when connecting 2nd trigger without losing work, and recovers on split', async () => {
    const exclusiveDraft: RulesDraft = {
      id: 'shared-branch-gate',
      name: 'Shared trigger gating',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: `<expression v="1"><value doc="${DOC}" of="old" property="${PROP_STATUS}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: exclusiveDraft,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const setCard = firstNodeEl(container, '[data-category="action"]')
    const setId = nodeIdOf(setCard)
    const trig1Id = nodeIdOf(
      firstNodeEl(container, '[data-category="trigger"]'),
    )
    expect(setCard).not.toHaveClass('has-error')

    // 1. Add a 2nd standalone Trigger via + Trigger in bottom bar, configure it to watch #Confidence,
    //    and wire its Run port onto Branch 0's Set Value Run port -> creates a shared converging branch!
    await fireEvent.click(screen.getByRole('button', { name: 'Add Trigger' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Watch a value/ },
      ),
    )
    const trig2Card = [
      ...container.querySelectorAll<HTMLElement>('[data-category="trigger"]'),
    ].find((el) => el.dataset.nodeId !== trig1Id)
    if (!trig2Card) throw new Error('expected 2nd trigger card')
    const trig2Id = nodeIdOf(trig2Card)
    const trig2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trig2Inspector).getByRole('button', { name: /Watch a value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Confidence')

    await clickPort(container, trig2Id, 'out', 'out')
    await clickPort(container, setId, 'in', 'gate')

    // 2. Live node error flags Set Value IMMEDIATELY without crashing or erasing old(#Status)!
    const setCardAfter = firstNodeEl(container, `[data-node-id="${setId}"]`)
    expect(setCardAfter).toHaveClass('has-error')
    expect(container.textContent ?? '').toContain('old(#Status)')

    // Save MUST be blocked!
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()

    // 3. Inspector shows shared-branch note AND Connect a value MUST hide old/added/removed/edited!
    await fireEvent.click(setCardAfter)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(setInspector.textContent ?? '').toMatch(/Shared trigger branch/i)
    await clickPort(container, setId, 'in', 'set')
    const sharedPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(sharedPicker).queryByRole('button', {
        name: /old\(#Status\)/,
      }),
    ).toBeNull()
    expect(
      within(sharedPicker).queryByRole('button', { name: /added\(/ }),
    ).toBeNull()
    expect(
      within(sharedPicker).queryByRole('button', { name: /removed\(/ }),
    ).toBeNull()
    expect(
      within(sharedPicker).queryByRole('button', { name: /edited\(/ }),
    ).toBeNull()
    await fireEvent.keyDown(document, { key: 'Escape' })

    // 4. Disconnect the old(#Status) -> Set wire (preserves old(#Status) card), then try to reconnect via ports -> REFUSED!
    const oldValCard = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ].find((el) => el.textContent?.includes('old(#Status)'))
    if (!oldValCard) throw new Error('expected old(#Status) value source card')
    const oldValId = nodeIdOf(oldValCard)
    const disconnectBtn = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id*="data:${oldValId}:out->${setId}:set"]`,
    )
    if (!disconnectBtn)
      throw new Error('expected disconnect button on old(#Status) wire')
    await fireEvent.click(disconnectBtn)

    const oldOutPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(oldValId)}"][data-port-side="out"][data-port-id="out"]`,
    )
    const setValInPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(setId)}"][data-port-id="set"]`,
    )
    if (!oldOutPort || !setValInPort)
      throw new Error('expected ports after disconnect')
    await fireEvent.click(oldOutPort)
    expect(setValInPort).toHaveClass('port-incompatible')
    await fireEvent.click(setValInPort)
    const wireNotice = container.querySelector('.flow-wire-notice')
    expect(wireNotice?.textContent ?? '').toMatch(/single trigger/i)
    expect(
      container.querySelector(
        `[data-edge-id*="data:${oldValId}:out->${setId}:set"]`,
      ),
    ).toBeNull()

    // 4b. Attempting to bridge old(#Status) -> AND gate wired to shared branch MUST ALSO be refused (never bypasses FR-AUTO-236!)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )
    const gateCard = firstNodeEl(container, '[data-category="logic_gate"]')
    const gateId = nodeIdOf(gateCard)
    await clickPort(container, gateId, 'out', 'out')
    await clickPort(container, setId, 'in', 'gate')

    const sharedGateIn = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(gateId)}"][data-port-id="in:add"]`,
    )
    const oldOutForGate = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(oldValId)}"][data-port-side="out"]`,
    )
    if (!sharedGateIn || !oldOutForGate) {
      throw new Error('expected shared gate in:add and old(#Status) out ports')
    }
    await fireEvent.click(oldOutForGate)
    expect(sharedGateIn).toHaveClass('port-incompatible')
    await fireEvent.click(sharedGateIn)
    expect(
      screen.queryByRole('dialog', { name: 'Insert step on wire' }),
      'Shared-branch trigger-specific output must NOT open bridge condition palette!',
    ).toBeNull()
    expect(
      container.querySelector('.flow-wire-notice')?.textContent ?? '',
    ).toMatch(/single trigger/i)
    // Remove the temporary empty gate via the top-right inspector header trash icon (FR-AUTO-309)
    await fireEvent.click(gateCard)
    const gateInspector = screen.getByRole('complementary', {
      name: /Inspector: Match All/,
    })
    await fireEvent.click(
      within(gateInspector).getByRole('button', { name: /Delete/ }),
    )

    // 5. Removing the 2nd converging trigger restores exclusive branch scope so old(#Status) wires & saves cleanly!
    const trig2ToRemove = firstNodeEl(container, `[data-node-id="${trig2Id}"]`)
    await fireEvent.click(trig2ToRemove)
    const trig2DeleteInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trig2DeleteInspector).getByRole('button', { name: /Delete/ }),
    )
    const oldOutAfter = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(oldValId)}"][data-port-side="out"]`,
    )
    const setValAfter = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${CSS.escape(setId)}"][data-port-id="set"]`,
    )
    if (!oldOutAfter || !setValAfter)
      throw new Error('expected ports after removing 2nd trigger')
    await fireEvent.click(oldOutAfter)
    expect(setValAfter).toHaveClass('port-compatible')
    await fireEvent.click(setValAfter)
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()

    // 6. Same-value multi-event single Trigger round-trip (#Tasks.added, #Tasks.removed + added(#Tasks))
    //    must NOT falsely split into a shared branch and break valid WASM scope on reload!
    const sameValueMultiEvent: RulesDraft = {
      id: 'same-val-multi',
      name: 'Checklist delta',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}"/>.added, <value doc="${DOC}" block="${CHECKLIST_TASKS}"/>.removed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_TASKS}" of="added"/>.count()</expression>`,
            },
          ],
        },
      ],
    }
    expect(analyzeDraft(sameValueMultiEvent).problems).toEqual([])
    const reloadedSameVal = hydrateFlowGraph(
      roundTripThroughCrdt(sameValueMultiEvent),
      buildPageExpressionValues(null),
    )
    expect(
      nodesOfKind(reloadedSameVal, 'trigger'),
      'One trigger per block: two events watching the SAME value become two 1-event Trigger blocks that preserve added(#Tasks) scope across reload!',
    ).toHaveLength(2)
    expect(
      graphProblems(reloadedSameVal, buildPageExpressionValues(null)),
    ).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// 7. ADVERSARIAL V2: CALM NEW-AUTOMATION ONBOARDING (FR-AUTO-234)
// ---------------------------------------------------------------------------

describe('Adversarial usability v2: Calm New-Automation Onboarding (FR-AUTO-234)', () => {
  it('7a. Brand-new automation opens Trigger inspector with ZERO .has-error badges, stays calm while adding unconfigured steps, and blocks Save clearly without a trigger', async () => {
    const blank: RulesDraft = {
      id: 'calm-new-1',
      name: '',
      enabled: true,
      rules: [{ on: '', if: [], actions: [] }],
    }

    const onsaveBlank = vi.fn((_d: RulesDraft) => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: blank,
        page: DOC,
        pageTitle: 'QA',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveBlank,
        oncancel: vi.fn(),
      },
    })

    // 1. Trigger inspector is ALREADY open on mount!
    expect(
      screen.getByRole('complementary', { name: /Inspector: Trigger/ }),
    ).toBeInTheDocument()
    // 2. ZERO red error badges or .has-error classes on mount; empty trigger hides `+ Add step`!
    expect(container.querySelectorAll('.has-error')).toHaveLength(0)
    expect(container.querySelectorAll('.flow-status-badge.error')).toHaveLength(
      0,
    )
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)

    // 3. Adding an unconfigured Write #Summary reference gate before Save stays calm (0 .has-error badges)!
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Write #Summary/ },
      ),
    )
    expect(
      container.querySelectorAll('.has-error'),
      'Adding an unconfigured reference write gate on a brand-new flow before clicking Save must stay calm (0 .has-error badges)!',
    ).toHaveLength(0)

    // 4. Configure a valid Name AND a valid Write #Summary = "Hi", wire Trigger -> #Summary, STILL WITHOUT picking a trigger event!
    const trigEl = firstNodeEl(container, '[data-category="trigger"]')
    const setEl = firstNodeEl(container, '[data-category="value_source"]')
    await clickPort(container, nodeIdOf(trigEl), 'out', 'out')
    await clickPort(container, nodeIdOf(setEl), 'in', 'gate')
    await fireEvent.input(screen.getByLabelText('Name'), {
      target: { value: 'Forgot trigger' },
    })
    await fireEvent.click(setEl)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    await fireEvent.click(
      within(setInspector).getByRole('button', { name: /Connect a value/ }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New string value/i },
      ),
    )
    await fireEvent.input(
      within(
        screen.getByRole('complementary', { name: /Inspector:/ }),
      ).getByLabelText('string value'),
      { target: { value: 'Hi' } },
    )

    // 5. Click Save without picking a trigger -> completeness error MUST surface clearly and block Save!
    const saveBlankBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBlankBtn)
    expect(
      onsaveBlank,
      'Clicking Save on a brand-new Triggered Flow without picking a trigger MUST NOT silently save!',
    ).not.toHaveBeenCalled()
    expect(saveBlankBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    expect(trigInspector.textContent ?? '').toMatch(/trigger|event|schedule/i)
    expect(container.querySelector('[data-category="trigger"]')).toHaveClass(
      'has-error',
    )
    unmount()
  })

  it('7b. Brand-new automation still surfaces real semantic errors (type mismatch) immediately before Save', async () => {
    const blank: RulesDraft = {
      id: 'calm-new-semantic',
      name: '',
      enabled: true,
      rules: [{ on: '', if: [], actions: [] }],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: blank,
        page: DOC,
        pageTitle: 'QA',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    // Pick a trigger (#Status changed), add Set #Progress (integer) via trailing + Add step, and bind incompatible string #Status!
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trigInspector).getByRole('button', { name: /Watch a value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Status')

    // Add Write #Summary reference gate via Block Add Bar, wire Trigger -> #Summary:gate, wire string #Status, then switch reference to integer #Progress -> immediate semantic error!
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Write #Summary/ },
      ),
    )
    const trigCard7b = firstNodeEl(container, '[data-category="trigger"]')
    const setCard7b = firstNodeEl(container, '[data-category="value_source"]')
    await clickPort(container, nodeIdOf(trigCard7b), 'out', 'out')
    await clickPort(container, nodeIdOf(setCard7b), 'in', 'gate')
    await fireEvent.click(setCard7b)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    await fireEvent.click(
      within(setInspector).getByRole('button', {
        name: 'Connect a value to Set',
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /#Status string Triggered value/ },
      ),
    )
    await fireEvent.click(setCard7b)
    const setInspector2 = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    await fireEvent.click(
      within(setInspector2).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Progress')

    // Real semantic type mismatch MUST surface immediately without waiting for Save!
    expect(container.querySelector('[data-category="action"]')).toHaveClass(
      'has-error',
    )
  })
})

// ---------------------------------------------------------------------------
// 8. DR-0077 GRAPH-FIRST UX, PULL-TO-SPAWN, 20PX SNAP, SHORTCUTS & PLUGINS
// ---------------------------------------------------------------------------

describe('DR-0077 Graph-First UX: non-moving canvas, pull-to-spawn, grid snap, shortcuts, plugins & zero redundancy', () => {
  it('8a. Non-moving canvas: adding cards, configuring triggers, connecting/disconnecting wires, and rebinding Value blocks cause 0px shift on existing cards and preserve immutable IDs & wires', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-non-moving',
      name: 'Stable canvas',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/> == &quot;Open&quot;</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Ready&quot;</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const trig = firstNodeEl(container, '[data-category="trigger"]')
    const val = firstNodeEl(container, '[data-category="value_source"]')
    const cond = firstNodeEl(container, '[data-category="condition"]')
    const set = firstNodeEl(container, '[data-category="action"]')

    const snapshot = () => ({
      trigId: nodeIdOf(trig),
      trigPos: [trig.style.left, trig.style.top],
      valId: nodeIdOf(val),
      valPos: [val.style.left, val.style.top],
      condId: nodeIdOf(cond),
      condPos: [cond.style.left, cond.style.top],
      setId: nodeIdOf(set),
      setPos: [set.style.left, set.style.top],
    })
    const before = snapshot()

    // 1. Adding a Logic Gate and a second Trigger causes 0px shift on all existing cards
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add Trigger' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Watch a value/ },
      ),
    )
    expect(snapshot()).toEqual(before)

    // 2. Rebinding ValueSource from #Status to #Title keeps immutable ID, exact pos, and its wire to Condition!
    await fireEvent.click(val)
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /Change value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Title')
    expect(snapshot()).toEqual(before)
    expect(
      container.querySelector(
        `[data-edge-id*="data:${before.valId}:out->${before.condId}:left"]`,
      ),
    ).not.toBeNull()
    expect(val.textContent ?? '').toContain('#Title')
  })

  it('8b. Splicing + on a wire preserves ALL unrelated triggers, gates, edges, and coordinates, and compiles cleanly through real WASM', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-splice-preserve',
      name: 'Splice without cascade',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_TITLE },
              value: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // Add unrelated Trigger 2 and Match All gate on the canvas
    const trig1 = firstNodeEl(container, '[data-category="trigger"]')
    const setCard = firstNodeEl(container, '[data-category="action"]')
    const valCard = firstNodeEl(container, '[data-category="value_source"]')
    await fireEvent.click(screen.getByRole('button', { name: 'Add Trigger' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Watch a value/ },
      ),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Logic Gate (AND / OR)' }),
    )
    const trig2 = [
      ...container.querySelectorAll<HTMLElement>('[data-category="trigger"]'),
    ].find((el) => el.dataset.nodeId !== nodeIdOf(trig1))
    const gate = firstNodeEl(container, '[data-category="logic_gate"]')
    if (!trig2) throw new Error('expected unrelated trigger 2')

    const posBefore = {
      trig1: [trig1.style.left, trig1.style.top],
      trig2: [trig2.style.left, trig2.style.top],
      gate: [gate.style.left, gate.style.top],
      val: [valCard.style.left, valCard.style.top],
      set: [setCard.style.left, setCard.style.top],
    }
    const execEdgeBefore = container.querySelector(
      `[data-edge-id*="bool:${nodeIdOf(trig1)}:out->${nodeIdOf(setCard)}:gate"]`,
    )
    expect(execEdgeBefore).not.toBeNull()

    // Splice Trim spaces onto [#Status -> Set:value]
    const dataPlus = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="data"][data-to-node="${nodeIdOf(setCard)}"]`,
    )
    if (!dataPlus) throw new Error('expected + on data wire')
    await fireEvent.click(dataPlus)
    await fireEvent.click(
      within(
        screen.getByRole('dialog', { name: 'Insert step on wire' }),
      ).getByRole('button', { name: /Trim spaces/i }),
    )

    // Unrelated cards kept exact coordinates and causality spliced cleanly Trigger 1 -> Trim -> Set (FR-AUTO-267)!
    const trimCard = firstNodeEl(container, '[data-category="transform"]')
    expect([trig1.style.left, trig1.style.top]).toEqual(posBefore.trig1)
    expect([trig2.style.left, trig2.style.top]).toEqual(posBefore.trig2)
    expect([gate.style.left, gate.style.top]).toEqual(posBefore.gate)
    expect([valCard.style.left, valCard.style.top]).toEqual(posBefore.val)
    expect([setCard.style.left, setCard.style.top]).toEqual(posBefore.set)
    expect(
      container.querySelector(
        `[data-edge-id*="bool:${nodeIdOf(trig1)}:out->${nodeIdOf(trimCard)}:gate"]`,
      ),
    ).not.toBeNull()
    expect(
      container.querySelector(
        `[data-edge-id*="bool:${nodeIdOf(trimCard)}:then->${nodeIdOf(setCard)}:gate"]`,
      ),
    ).not.toBeNull()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    expect(analyzeDraft(onsave.mock.calls[0][0]).problems).toEqual([])
  })

  it('8c. Floating trailing + Add step canvas button is omitted both before and after configuring a Trigger (wire-pull creation replaces it)', async () => {
    const blank: RulesDraft = {
      id: 'dr0077-empty-trigger-add-step',
      name: 'Empty trigger hide',
      enabled: true,
      rules: [{ on: '', if: [], actions: [] }],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: blank,
        page: DOC,
        pageTitle: 'QA',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)

    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trigInspector).getByRole('button', { name: /Watch a value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Status')

    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)
  })

  it('8d. Condition inspector omits Available Data; pulling out from Condition Input opens Connect a value, spawns ValueSource + wire, and enforces FR-AUTO-236 shared-branch gating', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-pull-spawn',
      name: 'Pull to spawn',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Done&quot;</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const condCard = firstNodeEl(container, '[data-category="condition"]')
    const condId = nodeIdOf(condCard)
    const setCard = firstNodeEl(container, '[data-category="action"]')
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    // Condition inspector MUST omit Available Data
    expect(within(condInspector).queryByText('Available Data')).toBeNull()

    // Wire Condition -> Set:gate so Trigger Outputs scope applies
    await clickPort(container, condId, 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')

    // Pull out from Condition Input (`left`) onto empty canvas space -> opens searchable Connect a value dialog!
    const surface = firstNodeEl(container, '.flow-canvas-surface')
    const leftPort = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${condId}"][data-port-side="in"][data-port-id="left"]`,
    )
    if (!leftPort) throw new Error('expected Condition left input port')
    await fireEvent.pointerDown(leftPort, {
      button: 0,
      pointerId: 31,
      clientX: 320,
      clientY: 220,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 31,
      clientX: 160,
      clientY: 220,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 31,
      clientX: 160,
      clientY: 220,
    })

    const dialog = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(dialog).getByRole('button', { name: /old\(#Status\)/ }),
    ).toBeInTheDocument()
    const search = within(dialog).getByRole('searchbox', {
      name: 'Search values to connect',
    })
    await fireEvent.input(search, { target: { value: 'Status' } })
    await fireEvent.click(
      within(dialog).getByRole('button', {
        name: /#Status string Triggered value/,
      }),
    )

    // ValueSource card spawned and wired to Condition:left (in addition to Set #Summary value block)!
    expect(
      container.querySelectorAll('[data-category="value_source"]'),
    ).toHaveLength(2)
    expect(
      container.querySelector(`[data-edge-id*="->${condId}:left"]`),
    ).not.toBeNull()

    // Add a 2nd Trigger via `+ Trigger` -> Schedule and wire it into Set.gate -> shared trigger branch hides old(#Status) inside Connect a value!
    const trig1 = firstNodeEl(container, '[data-category="trigger"]')
    const trig1Id8d = nodeIdOf(trig1)
    await fireEvent.click(trig1)
    expect(
      screen.queryByRole('button', { name: /Add converging trigger/i }),
    ).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Add Trigger' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Schedule/i },
      ),
    )
    const trig2_8d = [
      ...container.querySelectorAll<HTMLElement>('[data-category="trigger"]'),
    ].find((el) => nodeIdOf(el) !== trig1Id8d)
    if (!trig2_8d) throw new Error('expected 2nd trigger card')
    await clickPort(container, trig1Id8d, 'out', 'out')
    await clickPort(container, condId, 'in', 'gate')
    await clickPort(container, nodeIdOf(trig2_8d), 'out', 'out')
    await clickPort(container, condId, 'in', 'gate')
    await fireEvent.click(condCard)
    const condInspectorShared = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.click(
      within(condInspectorShared).getByRole('button', {
        name: /Connect a value to Compare to/,
      }),
    )
    const sharedPicker = screen.getByRole('dialog', {
      name: 'Connect a value',
    })
    expect(
      within(sharedPicker).queryByRole('button', { name: /old\(#Status\)/ }),
    ).toBeNull()
  })

  it('8e. 20px magnetic grid snap on drag + Alt key bypasses snap', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-snap',
      name: 'Grid snap',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Ok&quot;</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const trig = firstNodeEl(container, '[data-category="trigger"]')
    const header = firstNodeEl(trig, '.flow-node-header')
    const surface = firstNodeEl(container, '.flow-canvas-surface')

    // 1. Default drag snaps to 20px grid
    await fireEvent.pointerDown(header, {
      button: 0,
      pointerId: 40,
      clientX: 100,
      clientY: 100,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 40,
      clientX: 133,
      clientY: 127,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 40,
      clientX: 133,
      clientY: 127,
    })
    const snappedX = Number.parseFloat(trig.style.left)
    const snappedY = Number.parseFloat(trig.style.top)
    expect(Math.abs(snappedX % 20)).toBe(0)
    expect(Math.abs(snappedY % 20)).toBe(0)

    // 2. Drag holding Alt bypasses 20px snap!
    await fireEvent.pointerDown(header, {
      button: 0,
      pointerId: 41,
      clientX: 100,
      clientY: 100,
      altKey: true,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 41,
      clientX: 113,
      clientY: 109,
      altKey: true,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 41,
      clientX: 113,
      clientY: 109,
      altKey: true,
    })
    const freeX = Number.parseFloat(trig.style.left)
    const freeY = Number.parseFloat(trig.style.top)
    expect(freeX % 20).not.toBe(0)
    expect(freeY % 20).not.toBe(0)
  })

  it('8f. Canvas single-key shortcuts (1-8, T, +, -, 0, Delete) work on canvas and are strictly ignored inside inputs', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-shortcuts',
      name: 'Shortcuts',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    // Typing `1`/`2`/`3` inside Name input MUST NOT add blocks!
    const nameInput = screen.getByLabelText('Name')
    nameInput.focus()
    await fireEvent.keyDown(nameInput, { key: '1' })
    await fireEvent.keyDown(nameInput, { key: '2' })
    await fireEvent.keyDown(nameInput, { key: '3' })
    expect(
      container.querySelectorAll('[data-category="trigger"]'),
    ).toHaveLength(1)
    expect(
      container.querySelectorAll('[data-category="value_source"]'),
    ).toHaveLength(0)
    expect(
      container.querySelectorAll('[data-category="condition"]'),
    ).toHaveLength(0)

    // On canvas: `2` opens Value palette -> Page Value, `3` adds Condition, `Delete` removes selected Condition, `-`/`0` zoom & reset!
    nameInput.blur()
    const surface = firstNodeEl(container, '.flow-canvas-surface')
    surface.focus()
    await fireEvent.keyDown(document, { key: '2' })
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    expect(
      container.querySelectorAll('[data-category="value_source"]'),
    ).toHaveLength(1)
    await fireEvent.keyDown(document, { key: '3' })
    expect(
      container.querySelectorAll('[data-category="condition"]'),
    ).toHaveLength(1)
    await fireEvent.keyDown(document, { key: 'Delete' })
    expect(
      container.querySelectorAll('[data-category="condition"]'),
    ).toHaveLength(0)
    await fireEvent.keyDown(document, { key: '-' })
    expect(
      screen.getByRole('button', { name: 'Reset zoom' }).textContent?.trim(),
    ).not.toBe('100%')
    await fireEvent.keyDown(document, { key: '0' })
    expect(
      screen.getByRole('button', { name: 'Reset zoom' }).textContent?.trim(),
    ).toBe('100%')
  })

  it('8g. First-class Plugins: + Plugin (8) adds Plugin Query (record field extraction + wired arg) and Plugin Call on a scheduled flow, compiles cleanly through real WASM, and round-trips through WasmCrdtDocument', async () => {
    const queryAndCmdCatalog: PluginCatalog = {
      plugins: [
        ...TEST_PLUGIN_CATALOG.plugins,
        {
          id: WEATHER_ID,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Fetch current city weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: {
                  summary: { type: 'string' },
                  temp: { type: 'float' },
                },
              },
              fields: {
                summary: 'Short forecast text',
                temp: 'Temperature in Celsius',
              },
            },
          ],
          triggers: [],
        },
      ],
    }
    pluginCatalogState.catalog = queryAndCmdCatalog
    setPluginCatalog(JSON.stringify(queryAndCmdCatalog))

    const scheduled: RulesDraft = {
      id: 'dr0077-plugins',
      name: 'Morning weather dispatch',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">every(time.day)</expression>',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_SUMMARY },
              value: '<expression v="1">&quot;Pending&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_d: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: scheduled,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    // 1. Add direct installed Plugin Query (`Weather.current`) via `+ Value` -> Weather section (FR-AUTO-281)!
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    const valueDialog = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(valueDialog).getByRole('group', { name: 'Weather' }),
    ).toBeInTheDocument()
    expect(
      within(valueDialog).getByRole('button', { name: /Weather\.current/ }),
    ).toBeInTheDocument()
    await fireEvent.click(
      within(valueDialog).getByRole('button', { name: /Weather\.current/ }),
    )

    const pqCard = firstNodeEl(container, '[data-category="plugin"]')
    const pqId = nodeIdOf(pqCard)
    const pqInspector = screen.getByRole('complementary', {
      name: /Inspector: Weather\.current/,
    })
    expect(pqInspector.textContent ?? '').toContain(
      'Fetch current city weather',
    )
    // Wire `#Title` as city arg via Connect a value…, and extract `summary` field!
    await fireEvent.click(
      within(pqInspector).getByRole('button', { name: /Connect a value/ }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /#Title/ },
      ),
    )
    // FR-AUTO-293: Plugin Query outputs its typed record object (no inline Field picker);
    // schema preview shows fields and an Unpack Fields block extracts `.summary`.
    expect(within(pqInspector).queryByLabelText('Field (optional)')).toBeNull()
    expect(pqInspector.textContent ?? '').toContain('Short forecast text')

    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Unpack Fields/ },
      ),
    )
    const unpackCard = firstNodeEl(container, '[data-category="transform"]')
    const unpackId = nodeIdOf(unpackCard)

    // Wire Trigger -> PQ -> Unpack -> Set causality & data (FR-AUTO-267, FR-AUTO-293)
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    const setCard = firstNodeEl(container, '[data-category="action"]')
    const setId = nodeIdOf(setCard)
    const directTrigSetDisconnect = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id*="bool:${nodeIdOf(trigCard)}:out->${setId}:gate"]`,
    )
    if (!directTrigSetDisconnect) {
      throw new Error('expected disconnect button for Trigger -> Set wire')
    }
    await fireEvent.click(directTrigSetDisconnect)
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, pqId, 'in', 'gate')
    await clickPort(container, pqId, 'out', 'then')
    await clickPort(container, unpackId, 'in', 'gate')
    await clickPort(container, pqId, 'out', 'out')
    await clickPort(container, unpackId, 'in', 'source')
    await clickPort(container, unpackId, 'out', 'then')
    await clickPort(container, setId, 'in', 'gate')
    await clickPort(container, unpackId, 'out', 'field_out:summary')
    await clickPort(container, setId, 'in', 'set')

    // 2. Also add a direct Plugin Call (`Slack.post`) after Set #Summary via `+ Action` -> Slack section and wire Set.then -> Call.gate
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Slack\.post/ },
      ),
    )
    const callCard = [
      ...container.querySelectorAll<HTMLElement>('[data-category="plugin"]'),
    ].find((el) => el.dataset.nodeId !== pqId)
    if (!callCard) throw new Error('expected Plugin Call card')
    await clickPort(container, setId, 'out', 'then')
    await clickPort(container, nodeIdOf(callCard), 'in', 'gate')
    await fireEvent.click(callCard)
    const callInspector = screen.getByRole('complementary', {
      name: /Inspector: Plugin Call/,
    })
    // FR-AUTO-295: Plugin Call arguments wire from visible canvas blocks rather than hidden inline textboxes.
    await fireEvent.click(
      within(callInspector).getByRole('button', {
        name: /Connect a value to channel/i,
      }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New string value/i },
      ),
    )
    await fireEvent.input(
      within(
        screen.getByRole('complementary', { name: /Inspector:/ }),
      ).getByLabelText('string value'),
      { target: { value: '#ops' } },
    )
    await fireEvent.click(callCard)
    await fireEvent.click(
      within(
        screen.getByRole('complementary', { name: /Inspector: Plugin Call/ }),
      ).getByRole('button', { name: /Connect a value to message/i }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /New string value/i },
      ),
    )
    await fireEvent.input(
      within(
        screen.getByRole('complementary', { name: /Inspector:/ }),
      ).getByLabelText('string value'),
      { target: { value: 'Forecast updated' } },
    )

    // 3. Compiles cleanly through real Rust WASM (0 errors) and round-trips through WasmCrdtDocument!
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(analyzeDraft(saved).problems).toEqual([])
    const actionsJson = JSON.stringify(saved.rules[0].actions)
    expect(actionsJson).toContain(`<plugin id=\\"${WEATHER_ID}\\"/>.current(`)
    expect(actionsJson).toContain('.summary')
    expect(actionsJson).toContain(`<plugin id=\\"${SLACK_ID}\\"/>.post(`)
    expect(saved.rules[0].actions.some((a) => a.kind === 'set')).toBe(true)
    expect(saved.rules[0].actions.some((a) => a.kind === 'call')).toBe(true)
    const reloaded = roundTripThroughCrdt(saved)
    expect(reloaded.rules[0].actions).toEqual(saved.rules[0].actions)
  })

  it('8h. Zero redundant Tidy layout button: strictly 1 Tidy layout button exists in the entire Flow Editor DOM', () => {
    const initial: RulesDraft = {
      id: 'dr0077-single-tidy',
      name: 'Single Tidy check',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    expect(
      container.querySelectorAll('button[aria-label="Tidy layout"]'),
    ).toHaveLength(1)
    expect(
      container.querySelectorAll(
        '.flow-topbar button[aria-label="Tidy layout"]',
      ),
    ).toHaveLength(0)
  })

  it('8i. Roving-focus Delete deletes ONLY the focused card (never double-deletes selection) and native <dialog> blocks canvas shortcuts (FR-AUTO-234)', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-kbd-safety',
      name: 'Keyboard safety',
      enabled: true,
      rules: [],
    }
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    // Add two deletable blocks via shortcuts `2` (+ Value -> Page Value) and `3` (Condition)
    await fireEvent.keyDown(document, { key: '2' })
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    await fireEvent.keyDown(document, { key: '3' })

    const valueCard = container.querySelector<HTMLElement>(
      '[data-category="value_source"]',
    )
    const condCard = container.querySelector<HTMLElement>(
      '[data-category="condition"]',
    )
    if (!valueCard?.dataset.nodeId || !condCard?.dataset.nodeId) {
      throw new Error('expected value and condition cards')
    }
    const valId = valueCard.dataset.nodeId
    const condId = condCard.dataset.nodeId

    // Condition is currently selected; focus Value card directly and press Delete
    valueCard.focus()
    await fireEvent.keyDown(valueCard, { key: 'Delete' })

    // Value card is deleted, Condition card MUST still exist (no double-delete)
    expect(container.querySelector(`[data-node-id="${valId}"]`)).toBeNull()
    expect(container.querySelector(`[data-node-id="${condId}"]`)).not.toBeNull()

    // While a native <dialog open> is open, single-key shortcuts (`2`, `Delete`) do NOT mutate the canvas
    const nativeDialog = document.createElement('dialog')
    nativeDialog.setAttribute('open', '')
    const treeItem = document.createElement('div')
    treeItem.setAttribute('role', 'treeitem')
    nativeDialog.appendChild(treeItem)
    document.body.appendChild(nativeDialog)
    try {
      const countBefore = container.querySelectorAll(
        '.flow-node[data-node-id]',
      ).length
      await fireEvent.keyDown(treeItem, { key: '2' })
      await fireEvent.keyDown(treeItem, { key: 'Delete' })
      expect(
        container.querySelectorAll('.flow-node[data-node-id]').length,
      ).toBe(countBefore)
      expect(
        container.querySelector(`[data-node-id="${condId}"]`),
      ).not.toBeNull()
    } finally {
      nativeDialog.remove()
    }
  })

  it('8j. Clicking any unconnected data input port (Set Value) opens Connect-a-Value popover, and + Plugin without plugins shows calm explanation (FR-AUTO-233, FR-AUTO-237)', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-port-click',
      name: 'Port click & plugin empty state',
      enabled: true,
      rules: [],
    }
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    // Add a Write #Summary reference block via bottom bar
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Action' }),
    )
    const actionPalette = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(actionPalette).getByRole('button', { name: /Write #Summary/ }),
    )

    const setCard = container.querySelector<HTMLElement>(
      '[data-category="value_source"]',
    )
    if (!setCard) throw new Error('expected Write #Summary card')
    const valueInPort = setCard.querySelector<HTMLButtonElement>(
      '.flow-port-in[data-port-id="set"]',
    )
    if (!valueInPort) throw new Error('expected value input port')

    // Clicking unconnected `value` data input port opens Connect-a-Value popover!
    await fireEvent.click(valueInPort)
    expect(
      screen.getByRole('dialog', { name: 'Connect a value' }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })

    // FR-AUTO-281: No standalone `+ Plugin` button in the toolbar when no plugins are installed;
    // `+ Value` shows only `Values` without empty plugin placeholders.
    expect(
      within(blockBar).queryByRole('button', { name: 'Add Plugin' }),
    ).toBeNull()
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    const valuePalette = screen.getByRole('dialog', { name: 'Add step' })
    expect(
      within(valuePalette)
        .getAllByRole('group')
        .map((el) => el.getAttribute('aria-label')),
    ).toEqual(['Values'])
  })

  it('8k. Pressing Enter in the focused Name input renames the draft calmly without submitting or showing errors (FR-AUTO-234)', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-name-enter',
      name: '',
      enabled: true,
      rules: [],
    }
    const onsave = vi.fn(() => true)
    const onchange = vi.fn()
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        creating: true,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        onchange,
        oncancel: vi.fn(),
      },
    })

    const nameInput = screen.getByLabelText('Name') as HTMLInputElement
    expect(document.activeElement).toBe(nameInput)

    // Pressing Enter while empty MUST NOT submit or show any error alert / badge
    await fireEvent.keyDown(nameInput, { key: 'Enter' })
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelectorAll('.has-error')).toHaveLength(0)

    // Typing a name and pressing Enter commits the rename in the draft, blurs calmly, and shows zero errors
    nameInput.focus()
    await fireEvent.input(nameInput, { target: { value: 'Daily triage' } })
    await fireEvent.keyDown(nameInput, { key: 'Enter' })
    expect(nameInput.value).toBe('Daily triage')
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelectorAll('.has-error')).toHaveLength(0)
    expect(
      onchange.mock.calls.some(
        (call) => (call[0] as RulesDraft).name === 'Daily triage',
      ),
    ).toBe(true)

    // IME composing Enter MUST NOT blur the input prematurely
    nameInput.focus()
    await fireEvent.keyDown(nameInput, { key: 'Enter', isComposing: true })
    expect(document.activeElement).toBe(nameInput)
    expect(onsave).not.toHaveBeenCalled()

    // Opening an EXISTING automation (creating: false) MUST NOT focus the Name input!
    unmount()
    const existing: RulesDraft = {
      id: 'dr0077-existing-focus',
      name: 'Existing flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: PROP_PROGRESS },
              value: '<expression v="1">50</expression>',
            },
          ],
        },
      ],
    }
    const existingView = render(AutomationFlowEditor, {
      props: {
        draft: existing,
        creating: false,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    const existingNameInput = existingView.getByLabelText('Name')
    expect(document.activeElement).not.toBe(existingNameInput)
    expect(document.activeElement).toBe(
      existingView.getByRole('heading', { level: 1 }),
    )
  })

  it('8l. Trigger blocks hold strictly one trigger event (switching replaces in-place; converging trigger spawns a 2nd Trigger card) (FR-AUTO-236)', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-single-trigger-block',
      name: 'One trigger per block',
      enabled: true,
      rules: [],
    }
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    await fireEvent.click(firstNodeEl(container, '[data-category="trigger"]'))
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    // Trigger block offers only single structured triggers (Watch a value / Schedule) — no raw Expression option!
    expect(
      within(trigInspector).queryByRole('button', { name: 'Expression' }),
    ).toBeNull()
    // Configure as Watch #Status -> FR-AUTO-294 locks card type once configured (no Watch/Schedule switcher, Remove trigger, or Add converging trigger)
    await fireEvent.click(
      within(trigInspector).getByRole('button', { name: /Watch a value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Status')
    expect(
      within(trigInspector).queryByRole('button', { name: 'Remove trigger' }),
    ).toBeNull()
    expect(
      within(trigInspector).queryByRole('button', { name: /Add schedule/ }),
    ).toBeNull()
    expect(
      within(trigInspector).queryByRole('button', {
        name: /Add converging trigger/,
      }),
    ).toBeNull()
    expect(
      container.querySelectorAll('[data-category="trigger"]'),
    ).toHaveLength(1)

    // Adding a 2nd Trigger card via `+ Trigger` creates a SEPARATE Trigger card on canvas
    await fireEvent.click(screen.getByRole('button', { name: 'Add Trigger' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Schedule/i },
      ),
    )
    expect(
      container.querySelectorAll('[data-category="trigger"]'),
    ).toHaveLength(2)
  })

  it('8m. Dragging a wire from a block into empty canvas space opens Connect new block, spawns at drop point, wires it, and shifts existing cards 0px (FR-AUTO-233, FR-AUTO-237)', async () => {
    const initial: RulesDraft = {
      id: 'dr0077-wire-drop-create',
      name: 'Wire drop create',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
          if: [],
          actions: [],
        },
      ],
    }
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const surface = firstNodeEl(container, '.flow-canvas-surface')
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    const trigId = nodeIdOf(trigCard)
    const trigPosBefore = {
      left: trigCard.style.left,
      top: trigCard.style.top,
    }

    // 1. Drag from Trigger `When` (`out`) output port into empty canvas space
    const whenOut = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${trigId}"][data-port-side="out"][data-port-id="out"]`,
    )
    if (!whenOut) throw new Error('expected Trigger When output port')
    await fireEvent.pointerDown(whenOut, {
      button: 0,
      pointerId: 51,
      clientX: 300,
      clientY: 110,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 51,
      buttons: 1,
      pointerType: 'mouse',
      clientX: 520,
      clientY: 180,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 51,
      pointerType: 'mouse',
      clientX: 520,
      clientY: 180,
    })

    const dropDialog = screen.getByRole('dialog', {
      name: 'Connect new block',
    })
    await fireEvent.click(
      within(dropDialog).getByRole('button', { name: /Set #Summary/ }),
    )

    // Set Value spawned and wired to Trigger:out -> Set:gate; Trigger moved 0px!
    const setCard = firstNodeEl(container, '[data-category="action"]')
    const setId = nodeIdOf(setCard)
    expect(trigCard.style.left).toBe(trigPosBefore.left)
    expect(trigCard.style.top).toBe(trigPosBefore.top)
    expect(
      container.querySelector(`[data-edge-id*="${trigId}:out->${setId}:gate"]`),
    ).not.toBeNull()

    // 2. Drag backward from Set Value `When` (`gate`) bool input into empty space -> create Condition wired to Set:gate!
    const setPosBefore = { left: setCard.style.left, top: setCard.style.top }
    const gateIn = container.querySelector<HTMLButtonElement>(
      `[data-port-node-id="${setId}"][data-port-side="in"][data-port-id="gate"]`,
    )
    if (!gateIn) throw new Error('expected Set Value gate input port')
    await fireEvent.pointerDown(gateIn, {
      button: 0,
      pointerId: 52,
      clientX: 480,
      clientY: 200,
    })
    await fireEvent.pointerMove(surface, {
      pointerId: 52,
      buttons: 1,
      pointerType: 'mouse',
      clientX: 280,
      clientY: 260,
    })
    await fireEvent.pointerUp(surface, {
      pointerId: 52,
      pointerType: 'mouse',
      clientX: 280,
      clientY: 260,
    })

    const boolDropDialog = screen.getByRole('dialog', {
      name: 'Connect new block',
    })
    await fireEvent.click(
      within(boolDropDialog).getByRole('button', { name: /Condition/ }),
    )
    const condCard = firstNodeEl(container, '[data-category="condition"]')
    const condId = nodeIdOf(condCard)
    expect(setCard.style.left).toBe(setPosBefore.left)
    expect(setCard.style.top).toBe(setPosBefore.top)
    expect(
      container.querySelector(`[data-edge-id*="${condId}:out->${setId}:gate"]`),
    ).not.toBeNull()
  })
})
