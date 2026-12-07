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
import { pageDocumentState } from '@/lib/app/pageDocument.svelte'
import {
  presenceState,
  resetFlowAwarenessTimers,
} from '@/lib/app/presence.svelte'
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
} from '@/lib/components/automations/expressionValues'
import {
  type Automation,
  type AutomationHandle,
  type AutomationProblem,
  type AutomationReport,
  type DslType,
  handleType,
  type PageVariable,
} from '@/lib/models/automations'
import { compileFlowToRules } from '@/lib/models/flowCompile'
import { decompileRulesToFlow } from '@/lib/models/flowDecompile'
import {
  addLane,
  addNodeToLane,
  availableDataPills,
  createEmptyFlowGraph,
  MAX_EVENTS,
  MAX_RULES,
  removeNode,
  setNodePosition,
  updateNode,
} from '@/lib/models/flowGraph'
import {
  automationFromRulesDraft,
  type RulesDraft,
  rulesDraftFromAutomation,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/rulesDraft'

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

let PROP_STATUS = ''
let PROP_SUMMARY = ''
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

const TEST_PLUGIN_CATALOG: PluginCatalog = {
  plugins: [
    {
      alias: 'slack',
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
    },
  ],
}

vi.mock('@/lib/app/pluginCatalog.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/pluginCatalog.svelte')>()
  return { ...actual, refreshPluginCatalog: vi.fn(async () => {}) }
})

vi.mock('@/lib/app/automationValues.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/automationValues.svelte')>()
  return {
    ...actual,
    pageExpressionValues: vi.fn((forEach: string | null) =>
      buildPageExpressionValues(forEach),
    ),
    pageBlock: vi.fn(() => null),
  }
})

import { pluginCatalogState } from '@/lib/app/pluginCatalog.svelte'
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
    expect(loaded, 'automation should persist in WasmCrdtDocument').toBeDefined()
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
  PROP_STATUS = createProperty(seed, DOC, 'Status', { type: 'string', value: 'Open' }, now).id
  PROP_SUMMARY = createProperty(seed, DOC, 'Summary', { type: 'string', value: '' }, now).id
  PROP_PROGRESS = createProperty(seed, DOC, 'Progress', { type: 'integer', value: 0 }, now).id
  PROP_TOTAL = createProperty(seed, DOC, 'Total', { type: 'float', value: 0 }, now).id
  PROP_DONE = createProperty(seed, DOC, 'Done', { type: 'boolean', value: false }, now).id
  PROP_DUE = createProperty(seed, DOC, 'Due', { type: 'date', value: '2026-12-31' }, now).id
  PROP_TAGS = createProperty(
    seed,
    DOC,
    'Tags',
    { type: 'list', itemType: 'string', value: [] },
    now,
  ).id
  seed.setPageBlocks(
    JSON.stringify([{ id: CHECKLIST_TASKS, type: 'checklist' }]),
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
    ]),
  )
  crdtSeedUpdate = seed.encodeState()
  seed.free()

  PROP_META_BY_NAME = {
    Status: { id: PROP_STATUS, name: 'Status' },
    Summary: { id: PROP_SUMMARY, name: 'Summary' },
    Progress: { id: PROP_PROGRESS, name: 'Progress' },
    Total: { id: PROP_TOTAL, name: 'Total' },
    Done: { id: PROP_DONE, name: 'Done' },
    Due: { id: PROP_DUE, name: 'Due' },
    Tags: { id: PROP_TAGS, name: 'Tags' },
  }

  HANDLES = {
    [vProp(PROP_STATUS)]: { kind: 'property', name: 'Status', type: 'string' },
    [vProp(PROP_SUMMARY)]: { kind: 'property', name: 'Summary', type: 'string' },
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
      fields: {
        [vCol(COL_AMOUNT)]: { name: 'Amount', type: 'float' },
        [vCol(COL_CATEGORY)]: { name: 'Category', type: 'string' },
        [vCol(COL_APPROVED)]: { name: 'Approved', type: 'boolean' },
      },
    },
  }

  LABELS = {
    [vProp(PROP_STATUS)]: 'Status',
    [vProp(PROP_SUMMARY)]: 'Summary',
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

    // 1. Condition comparing integer #Progress: string-only operators absent & right input numeric
    const condCell = container.querySelector<HTMLElement>(
      '[data-node-id="r0:cond:0"]',
    )
    if (!condCell) throw new Error('expected r0:cond:0')
    await fireEvent.click(condCell)
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    const opSelect = within(condInspector).getByLabelText(
      'Operator',
    ) as HTMLSelectElement
    const opValues = [...opSelect.options].map((o) => o.value)
    expect(opValues).toContain('gt')
    expect(opValues).not.toContain('contains')
    expect(opValues).not.toContain('starts_with')
    expect(opValues).not.toContain('ends_with')

    const rightInput = within(condInspector).getByLabelText('Compare to')
    expect(rightInput).toHaveAttribute('type', 'number')

    // Focus Compare to (expects integer) -> #Status pill (text) must be marked incompatible visually AND accessibly!
    await fireEvent.focus(rightInput)
    const statusPillInCond = within(condInspector).getByRole('button', {
      name: /Insert #Status from Trigger Outputs/,
    })
    expect(statusPillInCond).toHaveClass('incompatible')
    expect(
      `${statusPillInCond.getAttribute('aria-label') ?? ''} ${statusPillInCond.getAttribute('title') ?? ''}`,
    ).toMatch(/incompatible|mismatch|cannot|expect/i)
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

    // 1. Wire incompatible string #Status pill into integer Set #Progress
    const setCell = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!setCell) throw new Error('expected r0:act:0')
    await fireEvent.click(setCell)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    const numInput = within(setInspector).getByLabelText('New value')
    expect(numInput).toHaveAttribute('type', 'number')
    await fireEvent.focus(numInput)

    const incompatPill = within(setInspector).getByRole('button', {
      name: /Insert #Status from Trigger Outputs/,
    })
    expect(incompatPill).toHaveClass('incompatible')
    await fireEvent.click(incompatPill)

    // Bound chip must NOT falsely claim `.compatible` or print `whole number` for string #Status!
    const boundChip = setInspector.querySelector<HTMLButtonElement>(
      'button[aria-label*="New value: bound to #Status"]',
    )
    expect(boundChip).not.toBeNull()
    if (boundChip) {
      expect(boundChip).not.toHaveClass('compatible')
      expect(boundChip.textContent ?? '').not.toMatch(/whole number/i)
    }

    // Real WASM must block saving when string is wired into integer target
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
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

    render(AutomationFlowEditor, {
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

    await fireEvent.click(
      screen.getByRole('button', { name: 'Add step to Rule 1' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Set Value/ },
      ),
    )
    const newSetInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    const untypedInput = within(newSetInspector).getByLabelText('New value')
    await fireEvent.input(untypedInput, { target: { value: 'not-a-number' } })

    // Pick #Progress (integer) -> input widget must become numeric (not stuck as text!)
    await fireEvent.click(
      within(newSetInspector).getByRole('button', { name: /Set target:/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Progress')
    const afterIntPick = within(newSetInspector).getByLabelText('New value')
    expect(
      afterIntPick,
      'Picking an integer target after typing text must switch the literal input to numeric instead of staying stuck as text!',
    ).toHaveAttribute('type', 'number')

    // Pick #Done (boolean) -> input widget must become boolean select!
    await fireEvent.click(
      within(newSetInspector).getByRole('button', { name: /Set target:/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Done')
    const afterBoolPick = within(newSetInspector).getByLabelText('New value')
    expect(afterBoolPick.tagName).toBe('SELECT')
  })

  it('1a-v. DataPillDrawer shows expected-type compatibility immediately upon selecting Set / Append / For-Each (before focusing an input)', async () => {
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

    const setCell = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!setCell) throw new Error('expected r0:act:0')
    await fireEvent.click(setCell)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    // Before manually focusing the value input, clicking a Data Pill binds straight to Set's primary value slot,
    // so DataPillDrawer MUST already show `expects whole number` and mark #Status (text) as incompatible!
    const statusPill = within(setInspector).getByRole('button', {
      name: /Insert #Status from Trigger Outputs/,
    })
    expect(
      statusPill,
      'Incompatible Data Pills should be marked immediately when a typed Set/Append/For-Each node is opened',
    ).toHaveClass('incompatible')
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

    const appendCell = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!appendCell) throw new Error('expected r0:act:0')
    await fireEvent.click(appendCell)
    const appendInspector = screen.getByRole('complementary', {
      name: /Inspector: Add to List/,
    })
    const appendInput = within(appendInspector).getByLabelText('Item to add')
    await fireEvent.focus(appendInput)
    const progressPill = within(appendInspector).getByRole('button', {
      name: /Insert #Progress from Page Values/,
    })
    expect(progressPill).toHaveClass('incompatible')
    await fireEvent.click(progressPill)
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
      '[data-node-id="r0:tx:0"]',
    )
    expect(txNode).not.toBeNull()
    expect(txNode?.textContent ?? '').toMatch(/text|string/i)

    const setNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    expect(setNode).toHaveClass('has-error')

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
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

    const setNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!setNode) throw new Error('expected r0:act:0')
    expect(setNode).not.toHaveClass('has-error')
    await fireEvent.click(setNode)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(
      within(setInspector).getByRole('button', {
        name: /Insert old\(#Status\) from Trigger Outputs/,
      }),
    ).toBeInTheDocument()

    // Go to Trigger node and add a SECOND watched value (#Progress) -> invalidates scope!
    const trigNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:trigger"]',
    )
    if (!trigNode) throw new Error('expected r0:trigger')
    await fireEvent.click(trigNode)
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Rule 1 Trigger/,
    })
    await fireEvent.click(
      within(trigInspector).getByRole('button', { name: /Watch a value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Progress')

    // 1. Affected Set node shows error badge from live WASM without crashing or erasing `old(#Status)`!
    expect(setNode).toHaveClass('has-error')
    expect(setNode.textContent ?? '').toMatch(/old\(#Status\)/)

    // 2. Selecting Set node again: `old(#Status)` MUST be hidden from Trigger Outputs drawer!
    await fireEvent.click(setNode)
    const setInspectorAfter = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(
      within(setInspectorAfter).queryByRole('button', {
        name: /Insert old\(#Status\)/,
      }),
    ).toBeNull()
    expect(setInspectorAfter.textContent ?? '').toMatch(/issue on this step/i)

    // 3. Save must be blocked by WASM
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()

    // 4. Removing the 2nd trigger event recovers cleanly to 0 problems & Save succeeds!
    await fireEvent.click(trigNode)
    const trigInspector2 = screen.getByRole('complementary', {
      name: /Inspector: Rule 1 Trigger/,
    })
    await fireEvent.click(
      within(trigInspector2).getByRole('button', { name: 'Remove trigger 2' }),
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

    const loopNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    const innerSet = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0:body:0"]',
    )
    if (!loopNode || !innerSet) throw new Error('expected loop & inner set')
    expect(loopNode).not.toHaveClass('has-error')

    await fireEvent.click(loopNode)
    const loopInspector = screen.getByRole('complementary', {
      name: /Inspector: For Each Loop/,
    })
    const removedPill = within(loopInspector).getByRole('button', {
      name: /Insert removed\(#Checklist: Tasks\) from Trigger Outputs/,
    })
    await fireEvent.click(removedPill)

    expect(loopNode).toHaveTextContent('Read-only items')
    expect(loopNode).toHaveClass('has-error')

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()

    await fireEvent.click(innerSet)
    const innerInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(innerInspector.textContent ?? '').toMatch(/read-only/i)
    expect(
      within(innerInspector).queryByLabelText(/Loop item field/),
    ).toBeNull()

    await fireEvent.click(
      within(loopNode).getByRole('button', { name: /Add step inside/ }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Add to List/ },
      ),
    )
    const appendInspector = screen.getByRole('complementary', {
      name: /Inspector: Add to List/,
    })
    expect(appendInspector.textContent ?? '').toMatch(/read-only/i)
  })

  it('1e. Nested For-Each is refused cleanly by the inner + palette', async () => {
    const withLoop: RulesDraft = {
      id: 'no-nested-loop',
      name: 'No nesting',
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
              actions: [],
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

    const loopNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!loopNode) throw new Error('expected loopNode')
    await fireEvent.click(
      within(loopNode).getByRole('button', { name: /Add step inside/ }),
    )
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    const forEachBtn = within(palette).getByRole('button', {
      name: /For Each Loop/,
    })
    expect(forEachBtn).toHaveAttribute('aria-disabled', 'true')
    expect(forEachBtn.textContent ?? '').toMatch(/cannot be nested/i)

    await fireEvent.click(forEachBtn)
    expect(container.querySelectorAll('[data-category="loop"]')).toHaveLength(1)
  })

  it('1e-ii. Plugin Call inside For-Each on a scheduled rule is refused by construction (matching Rust rules.rs)', async () => {
    pluginCatalogState.catalog = TEST_PLUGIN_CATALOG
    setPluginCatalog(JSON.stringify(TEST_PLUGIN_CATALOG))

    const schedWithLoop: RulesDraft = {
      id: 'no-call-in-loop',
      name: 'Scheduled loop',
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
              actions: [],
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

    const loopNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!loopNode) throw new Error('expected loopNode')
    // Loop hint must not falsely invite adding a Plugin Call inside a For-Each loop
    expect(loopNode.textContent ?? '').not.toMatch(/Plugin Call/i)

    await fireEvent.click(
      within(loopNode).getByRole('button', { name: /Add step inside/ }),
    )
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    const callBtn = within(palette).getByRole('button', {
      name: /Plugin Call/,
    })
    expect(
      callBtn,
      'Plugin Call inside For-Each must be disabled by construction to match Rust rules.rs!',
    ).toHaveAttribute('aria-disabled', 'true')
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

    const set0 = container.querySelector<HTMLElement>('[data-node-id="r0:act:0"]')
    const set1 = container.querySelector<HTMLElement>('[data-node-id="r1:act:0"]')
    expect(set0).toHaveClass('collision')
    expect(set1).toHaveClass('collision')
    expect(set0?.getAttribute('aria-label')).toMatch(/FR-AUTO-198|same target/i)
    expect(set1?.getAttribute('aria-label')).toMatch(/FR-AUTO-198|same target/i)

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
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

  it('1g. Circular watch/write self-loop (FR-AUTO-175): surfaces diagnostics on Trigger via crdt.automationConflicts AND blocks Save', async () => {
    const selfLoop: RulesDraft = {
      id: 'self-loop',
      name: 'Infinite status loop',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${PROP_STATUS}"/>.changed</expression>`,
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
        draft: selfLoop,
        page: DOC,
        pageTitle: 'QA',
        canEdit: true,
        analyze: (d) => analyzeDraft(d, { includeConflicts: true }),
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    expect(
      container.querySelector('[data-node-id="r0:trigger"]'),
    ).toHaveClass('has-error')

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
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

    const { unmount } = render(AutomationFlowEditor, {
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

    await fireEvent.click(
      screen.getByRole('button', { name: 'Add step to Rule 1' }),
    )
    const pal = screen.getByRole('dialog', { name: 'Add step' })
    const callOpt = within(pal).getByRole('button', { name: /Plugin Call/ })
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
              value:
                '<expression v="1">slack.post(&quot;#ops&quot;, &quot;Morning&quot;)</expression>',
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

    // On Trigger inspector, Watch a value is disabled with FR-AUTO-133 explanation!
    const trigNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:trigger"]',
    )
    if (!trigNode) throw new Error('expected r0:trigger')
    await fireEvent.click(trigNode)
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Rule 1 Trigger/,
    })
    expect(trigInspector.textContent ?? '').toMatch(/FR-AUTO-133/)
    expect(
      within(trigInspector).getByRole('button', { name: /Watch a value/ }),
    ).toBeDisabled()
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

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    const alert = screen.getByRole('alert')
    expect(alert.textContent ?? '').toMatch(/a schedule can use only/i)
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

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveA).not.toHaveBeenCalled()
    const alert = screen.getByRole('alert')
    const pickTargetErr = within(alert).getByRole('button', {
      name: /pick what it writes to/i,
    })
    await fireEvent.click(pickTargetErr)
    expect(
      container.querySelector('[data-node-id="r0:act:0"]'),
    ).toHaveAttribute('aria-selected', 'true')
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
    render(AutomationFlowEditor, {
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

    await fireEvent.click(
      screen.getByRole('button', { name: 'Add step to Rule 1' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /^Condition\b/ },
      ),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(
      onsaveB,
      'Save must NOT succeed and silently drop an empty Condition node!',
    ).not.toHaveBeenCalled()

    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    const leftInput = within(condInspector).getByLabelText('Left value')
    await fireEvent.focus(leftInput)
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Insert #Status from Trigger Outputs/,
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
    render(AutomationFlowEditor, {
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

    await fireEvent.click(
      screen.getByRole('button', { name: 'Add step to Rule 1' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Plugin Call/ },
      ),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
  })

  it('1j-iii. Incomplete row inside a multi-row Condition or incomplete Filter Rows predicate must NOT be silently dropped on Save', async () => {
    // 1. Multi-row Condition: row 0 valid (#Status == "Open"), row 1 incomplete (#Progress > [empty])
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

    const condNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:cond:0"]',
    )
    if (!condNode) throw new Error('expected r0:cond:0')
    await fireEvent.click(condNode)
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    // Add a 2nd condition row and leave its right operand empty!
    await fireEvent.click(
      within(condInspector).getByRole('button', { name: /Add condition/ }),
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(
      onsave,
      'Save must NOT succeed while Condition 2 row is empty/incomplete and silently drop it!',
    ).not.toHaveBeenCalled()
    // Clicking the Save error summary item jumps selection straight to the offending Condition node
    const alert = screen.getByRole('alert')
    const jumpBtn = within(alert).getAllByRole('button')[0]
    await fireEvent.click(jumpBtn)
    expect(condNode).toHaveAttribute('aria-selected', 'true')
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

      expect(
        container.querySelector('[data-node-id="r0:act:0"]'),
      ).toHaveClass('has-error')
      await fireEvent.click(
        screen.getByRole('button', { name: /Rhai & Diagnostics/ }),
      )
      expect(screen.getByText('Generated Rhai')).toBeInTheDocument()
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
    nulGraph = updateNode(nulGraph, 'r0:trigger', (n) =>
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
    const setRes = addNodeToLane(nulGraph, 0, 'set')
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
    const hugeSet = hugeContainer.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!hugeSet) throw new Error('expected r0:act:0')
    await fireEvent.click(hugeSet)
    await fireEvent.click(
      screen.getByRole('button', { name: /Rhai & Diagnostics/ }),
    )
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
    const arbSet = arbContainer.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!arbSet) throw new Error('expected arbSet')
    await fireEvent.click(arbSet)
    const arbTrig = arbContainer.querySelector<HTMLElement>(
      '[data-node-id="r0:trigger"]',
    )
    if (!arbTrig) throw new Error('expected arbTrig')
    await fireEvent.click(arbTrig)
    await fireEvent.click(arbSet)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveArb).toHaveBeenCalledOnce()
    const savedArb = onsaveArb.mock.calls[0][0] as RulesDraft
    const reloadedArb = roundTripThroughCrdt(savedArb)
    expect(reloadedArb.rules[0].actions[0]).toEqual({
      kind: 'set',
      target: { doc: DOC, property: PROP_PROGRESS },
      value: arbitraryXml,
    })
    unmountArb()
  })

  it('1l. Limits (MAX_RULES = 16, MAX_EVENTS = 8): disables + cleanly with clear affordance and no crash', async () => {
    let g = createEmptyFlowGraph('limits-test', 'rules')
    g.name = 'Maxed out'
    const eightEvents = Array.from({ length: MAX_EVENTS }, () => ({
      kind: 'value_change' as const,
      attrs: { doc: DOC, property: PROP_STATUS },
      event: 'changed' as const,
    }))
    g = updateNode(g, 'r0:trigger', (n) =>
      n.kind === 'trigger' ? { ...n, events: eightEvents } : n,
    )
    for (let i = 1; i < MAX_RULES; i += 1) {
      const added = addLane(g)
      if (!added) throw new Error(`failed adding lane ${i}`)
      g = added.graph
    }
    expect(g.lanes).toHaveLength(MAX_RULES)
    expect(addLane(g)).toBeNull()

    const draft = compileFlowToRules(g)
    render(AutomationFlowEditor, {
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

    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Rule 1 Trigger/,
    })
    expect(trigInspector).toHaveTextContent(
      `Trigger Events (${MAX_EVENTS}/${MAX_EVENTS})`,
    )
    expect(
      within(trigInspector).getByRole('button', { name: /Watch a value/ }),
    ).toBeDisabled()
    expect(
      within(trigInspector).getByRole('button', { name: /Add schedule/ }),
    ).toBeDisabled()
    expect(
      within(trigInspector).getByRole('button', { name: 'Expression' }),
    ).toBeDisabled()

    const addRuleBtn = screen.queryByRole('button', { name: /Add rule/i })
    expect(
      addRuleBtn,
      'At MAX_RULES = 16, Add rule button should remain visible and disabled with clear limit affordance instead of disappearing silently',
    ).not.toBeNull()
    if (addRuleBtn) {
      expect(
        addRuleBtn.hasAttribute('disabled') ||
          addRuleBtn.getAttribute('aria-disabled') === 'true',
      ).toBe(true)
    }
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
    g = updateNode(
      g,
      'r0:trigger',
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

    const c1 = addNodeToLane(g, 0, 'condition', { values: vals })
    if (!c1) throw new Error('c1')
    g = updateNode(
      c1.graph,
      c1.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              group: {
                combinator: 'and',
                rows: [
                  {
                    kind: 'compare',
                    id: 'row-0',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: DOC, property: PROP_PROGRESS },
                      },
                    },
                    operator: 'gte',
                    right: { kind: 'literal', valueType: 'integer', value: 0 },
                  },
                  {
                    kind: 'compare',
                    id: 'row-1',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: DOC, property: PROP_DONE },
                      },
                    },
                    operator: 'is_false',
                    right: { kind: 'empty' },
                  },
                ],
              },
            }
          : n,
      vals,
    )

    const c2 = addNodeToLane(g, 0, 'condition', { values: vals })
    if (!c2) throw new Error('c2')
    g = updateNode(
      c2.graph,
      c2.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              group: {
                combinator: 'or',
                rows: [
                  {
                    kind: 'compare',
                    id: 'row-0',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: DOC, property: PROP_STATUS },
                      },
                    },
                    operator: 'eq',
                    right: {
                      kind: 'literal',
                      valueType: 'string',
                      value: 'Active',
                    },
                  },
                  {
                    kind: 'compare',
                    id: 'row-1',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: DOC, property: PROP_STATUS },
                      },
                    },
                    operator: 'eq',
                    right: {
                      kind: 'literal',
                      valueType: 'string',
                      value: 'Review',
                    },
                  },
                ],
              },
            }
          : n,
      vals,
    )

    const txFilter = addNodeToLane(g, 0, 'filter_rows', { values: vals })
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

    const txCount = addNodeToLane(g, 0, 'column_aggregate', { values: vals })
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

    const txJoin = addNodeToLane(g, 0, 'column_aggregate', { values: vals })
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

    const setAct = addNodeToLane(g, 0, 'set', { values: vals })
    if (!setAct) throw new Error('setAct')
    g = updateNode(
      setAct.graph,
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
      const pm = expressionPmFromXml(cond)
      expect('doc' in pm).toBe(true)
      if ('doc' in pm) {
        const xml = expressionXmlFromPm(pm.doc)
        expect('xml' in xml && xml.xml).toBe(cond)
      }
    }

    const fromCrdt = roundTripThroughCrdt(compiled)
    const restored = decompileRulesToFlow(fromCrdt, vals)
    expect(restored.lanes[0].conditionNodeIds).toHaveLength(2)
    expect(restored.lanes[0].transformNodeIds).toHaveLength(3)
    expect(restored.lanes[0].actionNodeIds).toHaveLength(1)
    expect(
      restored.edges.filter((e) => e.kind === 'data').length,
    ).toBeGreaterThanOrEqual(4)
    expect(compileFlowToRules(restored)).toEqual(compiled)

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
    g = updateNode(
      g,
      'r0:trigger',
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
    const loopRes = addNodeToLane(g, 0, 'for_each', { values: vals })
    if (!loopRes) throw new Error('loopRes')
    g = updateNode(
      loopRes.graph,
      loopRes.nodeId,
      (n) =>
        n.kind === 'for_each'
          ? {
              ...n,
              item: 'entry',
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
    const appendRes = addNodeToLane(g, 0, 'append', {
      parentLoopId: loopRes.nodeId,
      values: vals,
    })
    if (!appendRes) throw new Error('appendRes')

    const pills = availableDataPills(appendRes.graph, appendRes.nodeId, vals)
    expect(
      pills.some(
        (p) =>
          p.ref.kind === 'item_field' &&
          p.ref.field === 'checked' &&
          p.ref.old === true,
      ),
    ).toBe(true)

    g = updateNode(
      appendRes.graph,
      appendRes.nodeId,
      (n) =>
        n.kind === 'append'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_TAGS },
              value: {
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

    const compiled = compileFlowToRules(g)
    const report = analyzeDraft(compiled)
    expect(report.problems).toEqual([])

    const fromCrdt = roundTripThroughCrdt(compiled)
    const restored = decompileRulesToFlow(fromCrdt, vals)
    expect(compileFlowToRules(restored)).toEqual(compiled)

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
    const innerAppend = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0:body:0"]',
    )
    if (!innerAppend) throw new Error('expected r0:act:0:body:0')
    await fireEvent.click(innerAppend)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Add to List/,
    })
    expect(
      within(inspector).queryByText('If condition') ??
        within(inspector).queryByRole('button', { name: 'Simple value' }),
      'AppendNode with a conditional value must render the If/Else Value builder instead of hiding it behind a blank text input!',
    ).not.toBeNull()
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

    const sourceCard = container.querySelector<HTMLElement>(
      '[data-node-id="r0:trigger"]',
    )
    if (!sourceCard) throw new Error('expected formula source card')
    expect(sourceCard).toHaveTextContent('Status')

    // Add a 2nd Set action reading #Progress -> auto-watched card MUST update live!
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add step to Rule 1' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Set Value/ },
      ),
    )
    const set2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    await fireEvent.click(
      within(set2Inspector).getByRole('button', { name: /Set target:/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Total')
    const valInput = within(set2Inspector).getByLabelText('New value')
    await fireEvent.focus(valInput)
    await fireEvent.click(
      within(set2Inspector).getByRole('button', {
        name: /Insert #Progress from Page Values/,
      }),
    )

    expect(
      sourceCard.textContent ?? '',
      'Formula auto-watched source card must update live when a new input (#Progress) is read!',
    ).toMatch(/Progress/)

    // Convert to Triggered Flow -> preserves both Set actions!
    await fireEvent.click(
      screen.getAllByRole('button', { name: 'Convert to Triggered Flow' })[0],
    )
    expect(screen.getByText('Rules')).toBeInTheDocument()
    expect(
      container.querySelector('[data-node-id="r0:act:0"]'),
    ).not.toBeNull()
    expect(
      container.querySelector('[data-node-id="r0:act:1"]'),
    ).not.toBeNull()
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

    const trigNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:trigger"]',
    )
    const trigHeader = trigNode?.querySelector<HTMLElement>('.flow-node-header')
    const surface = container.querySelector<HTMLElement>('.flow-canvas-surface')
    if (!trigNode || !trigHeader || !surface) {
      throw new Error('expected trigger node & canvas surface')
    }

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
      screen.queryByRole('complementary', { name: /Inspector: Rule 1 Trigger/ }),
      'Dragging a node should not close its inspector when the trailing click event fires on the canvas',
    ).not.toBeNull()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(saved.ui?.nodes['r0:trigger']).toBeDefined()
    expect(saved.ui?.nodes['r0:trigger'].x).toBeLessThan(0)
    unmount()

    let extremeGraph = decompileRulesToFlow(saved)
    extremeGraph = setNodePosition(extremeGraph, 'r0:act:0', {
      x: 999_999,
      y: -999_999,
    })
    const extremeCompiled = compileFlowToRules(extremeGraph)
    expect(extremeCompiled.ui?.nodes['r0:act:0']).toEqual({
      x: 100_000,
      y: -100_000,
    })
    const restoredFromCrdt = roundTripThroughCrdt(extremeCompiled)
    expect(restoredFromCrdt.ui?.nodes['r0:trigger']).toEqual(
      saved.ui?.nodes['r0:trigger'],
    )
    expect(restoredFromCrdt.ui?.nodes['r0:act:0']).toEqual({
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
    const restoredAct = c2.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    expect(restoredAct?.style.left).toBe('100000px')
    expect(restoredAct?.style.top).toBe('-100000px')

    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))
    expect(restoredAct?.style.left).not.toBe('100000px')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveAfterTidy).toHaveBeenCalledOnce()
    expect(onsaveAfterTidy.mock.calls[0][0].ui).toBeUndefined()
  })

  it('2e. Keyboard-only workflow + Narrow viewport (<1024px) dialog inspector + Read-only (FR-AUTO-033) immutability', async () => {
    const originalMatchMedia = window.matchMedia
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes('1023px'),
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

      const onchange = vi.fn((_d: RulesDraft) => {})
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

      const dialogInspector = screen.getByRole('dialog', {
        name: /Inspector: Rule 1 Trigger/,
      })
      expect(dialogInspector).toHaveAttribute('aria-modal', 'true')
      await fireEvent.keyDown(document, { key: 'Escape' })
      expect(
        screen.queryByRole('dialog', { name: /Inspector:/ }),
      ).toBeNull()

      const trig = container.querySelector<HTMLElement>(
        '[data-node-id="r0:trigger"]',
      )
      const act0 = container.querySelector<HTMLElement>(
        '[data-node-id="r0:act:0"]',
      )
      if (!trig || !act0) throw new Error('expected trig and act0')
      trig.focus()
      await fireEvent.keyDown(trig, { key: 'ArrowRight' })
      expect(act0).toHaveAttribute('tabindex', '0')
      await fireEvent.keyDown(act0, { key: 'Enter' })

      const actDialog = screen.getByRole('dialog', {
        name: /Inspector: Set Value/,
      })
      const pillBtn = within(actDialog).getByRole('button', {
        name: /Insert #Status from Trigger Outputs/,
      })
      await fireEvent.click(pillBtn)
      expect(act0).toHaveTextContent('#Status')

      await fireEvent.click(
        screen.getByRole('button', { name: 'Move Rule 1 down' }),
      )
      const latest = onchange.mock.calls.at(-1)?.[0]
      expect(latest?.rules[0].on).toContain(PROP_PROGRESS)
      expect(latest?.rules[1].on).toContain(PROP_STATUS)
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

      expect(screen.queryByRole('button', { name: 'Save automation' })).toBeNull()
      expect(screen.queryByRole('button', { name: /Add step/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Add rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Move Rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Remove Rule/ })).toBeNull()
      expect(screen.queryByRole('button', { name: /Tidy/ })).toBeNull()

      const roAct = roContainer.querySelector<HTMLElement>(
        '[data-node-id="r0:act:0"]',
      )
      if (!roAct) throw new Error('expected roAct')
      await fireEvent.click(roAct)
      const roInspector = screen.getByRole('dialog', {
        name: /Inspector: Set Value/,
      })
      const roInput = within(roInspector).getByLabelText('New value')
      expect(roInput).toBeDisabled()
      const roPill = within(roInspector).getByRole('button', {
        name: /Insert #Status from Trigger Outputs/,
      })
      expect(roPill).toBeDisabled()
      await fireEvent.keyDown(roAct, { key: 'Delete' })
      await fireEvent.keyDown(roAct, { key: '+' })
      expect(roContainer.querySelector('[data-node-id="r0:act:0"]')).not.toBeNull()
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
    g = updateNode(
      g,
      'r0:trigger',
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

    const f = addNodeToLane(g, 0, 'filter_rows', { values: vals })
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
    const cnt = addNodeToLane(g, 0, 'column_aggregate', { values: vals })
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
    const s1 = addNodeToLane(g, 0, 'set', { values: vals })
    if (!s1) throw new Error('s1')
    g = updateNode(
      s1.graph,
      s1.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: PROP_PROGRESS },
              value: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: cnt.nodeId },
              },
            }
          : n,
      vals,
    )
    const s2 = addNodeToLane(g, 0, 'set', { values: vals })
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

    const afterDelFilter = removeNode(g, f.nodeId, vals)
    expect(afterDelFilter.lanes[0].transformNodeIds).toHaveLength(1)
    const reportAfterDelFilter = analyzeDraft(compileFlowToRules(afterDelFilter))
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

    const tx1 = container.querySelector<HTMLElement>('[data-node-id="r0:tx:1"]')
    if (!tx1) throw new Error('expected r0:tx:1')
    await fireEvent.click(
      within(tx1).getByRole('button', { name: /Remove/ }),
    )

    expect(
      container.querySelector('[data-node-id="r0:act:0"]'),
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
    const validNodes = Array.from({ length: 80 }, (_, i) => `r0:act:${i}`)
    const states = new Map<number, Record<string, unknown>>([
      // Self client must be skipped completely
      [
        1,
        {
          user: { name: 'Self', color: '#111111' },
          [FLOW_POINTER_FIELD]: { automation: autoId, x: 50, y: 60 },
          [FLOW_SELECTION_FIELD]: { automation: autoId, nodeIds: ['r0:trigger'] },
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
            nodeIds: ['r0:trigger\u0000', '\u0007bad', '', 42, null],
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
            nodeIds: ['r0:trigger\u0000', ...validNodes],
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
    expect(cleanIds).not.toContain('r0:trigger\u0000')

    presenceState.flowPointers = collected.flowPointers
    presenceState.flowSelections = collected.flowSelections
    presenceState.flowViews = collected.flowViews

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
      container.querySelector('[data-node-id="r0:act:0"] .flow-remote-selector-chip')
        ?.textContent,
    ).toContain('Ada')
  })

  it('3b. Multiple collaborators selecting the same errored node and For-Each loop coexist cleanly alongside validation error badges', () => {
    const autoId = 'aware-multi-error'
    const adaSel: AwarenessFlowSelection = {
      clientId: 10,
      name: 'Ada',
      color: '#2563eb',
      nodeIds: ['r0:act:0', 'r0:act:1'],
    }
    const bobSel: AwarenessFlowSelection = {
      clientId: 11,
      name: 'Bob',
      color: '#16a34a',
      nodeIds: ['r0:act:0'],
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

    // r0:act:0 has a live WASM type error (string assigned to integer #Progress) + r0:act:1 is a For-Each loop!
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

    const erroredSet = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:0"]',
    )
    if (!erroredSet) throw new Error('expected r0:act:0')
    expect(erroredSet).toHaveClass('has-error')
    expect(
      erroredSet.querySelector('.flow-status-badge.error')?.textContent ?? '',
    ).toMatch(/1 issue/i)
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

    const loopNode = container.querySelector<HTMLElement>(
      '[data-node-id="r0:act:1"]',
    )
    if (!loopNode) throw new Error('expected r0:act:1')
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

    // Local flowSelection published for flow-a
    expect(localState[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'flow-a',
      nodeIds: ['r0:trigger'],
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
    expect(localState[FLOW_SELECTION_FIELD]).toEqual({
      automation: 'flow-b',
      nodeIds: ['r0:trigger'],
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

    // 5. Top-bar Tidy button MUST also cancel Follow (matching toolbar Tidy)!
    await startFollow()
    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))
    expect(
      screen.queryByText('Following Ada'),
      'Clicking the top-bar Tidy button while Following must cancel Follow just like the canvas toolbar Tidy button!',
    ).toBeNull()
  })

  it('3e. Read-only viewer (canEdit: false) sees remote cursors/selections/teammates and can Follow/unfollow without mutating the draft', async () => {
    const autoId = 'aware-readonly'
    presenceState.flowPointers = {
      [autoId]: [
        { clientId: 40, name: 'Ada', color: '#2563eb', x: 180, y: 90 },
        { clientId: 41, name: 'Bob', color: '#16a34a', x: 260, y: 120 },
      ],
    }
    presenceState.flowSelections = {
      [autoId]: [
        { clientId: 40, name: 'Ada', color: '#2563eb', nodeIds: ['r0:act:0'] },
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
        '[data-node-id="r0:act:0"] .flow-remote-selector-chip',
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
