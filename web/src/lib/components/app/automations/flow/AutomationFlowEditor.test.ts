import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { dialogsState } from '@/lib/app/core/dialogs.svelte'
import { noticesState } from '@/lib/app/core/notices.svelte'

import type { ExpressionValues } from '@/lib/models/automations/expressionValues'

const DOC = '11111111-1111-4111-8111-111111111111'
const STATUS_PROP = '22222222-2222-4222-8222-222222222222'
const SUMMARY_PROP = '33333333-3333-4333-8333-333333333333'
const TABLE_EXPENSES = '44444444-4444-4444-8444-444444444444'
const COL_AMOUNT = '55555555-5555-4555-8555-455555555555'

const MOCK_EXPRESSION_VALUES: ExpressionValues = {
  values: [
    {
      node: 'value' as const,
      attrs: { doc: DOC, property: STATUS_PROP },
      name: 'Status',
      path: ['Properties'],
      type: 'string',
      key: 'prop:status',
    },
    {
      node: 'value' as const,
      attrs: { doc: DOC, property: SUMMARY_PROP },
      name: 'Summary',
      path: ['Properties'],
      type: 'string',
      key: 'prop:summary',
    },
    {
      node: 'value' as const,
      attrs: { doc: DOC, block: TABLE_EXPENSES },
      name: 'Table: Expenses',
      path: [],
      type: 'table',
      key: 'list:expenses',
    },
  ],
  columns: [
    {
      node: 'column' as const,
      attrs: { id: COL_AMOUNT },
      name: 'Amount',
      path: ['Table: Expenses'],
      type: 'float',
      table: TABLE_EXPENSES,
    },
  ],
  variables: [
    {
      key: 'prop:status',
      label: 'Status',
      description: 'Status',
      path: ['Properties'],
      name: 'Status',
      handle: {
        kind: 'property' as const,
        name: 'Status',
        type: 'string' as const,
        source: { kind: 'property' as const, label: 'Status' },
      },
    },
    {
      key: 'prop:summary',
      label: 'Summary',
      description: 'Summary',
      path: ['Properties'],
      name: 'Summary',
      handle: {
        kind: 'property' as const,
        name: 'Summary',
        type: 'string' as const,
        source: { kind: 'property' as const, label: 'Summary' },
      },
    },
    {
      key: 'list:expenses',
      label: 'Expenses',
      description: 'Expenses',
      path: [],
      name: 'Table: Expenses',
      handle: {
        kind: 'list' as const,
        block: TABLE_EXPENSES,
        in_page: true,
        fields: { amount: { name: 'Amount', type: 'float' as const } },
        source: {
          kind: 'table' as const,
          label: 'Expenses',
          block: TABLE_EXPENSES,
          fields: { amount: 'Amount' },
          columns: { amount: COL_AMOUNT },
        },
      },
    },
  ],
}

vi.mock('@/lib/app/plugins/pluginCatalog.svelte', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@/lib/app/plugins/pluginCatalog.svelte')
    >()
  return { ...actual, refreshPluginCatalog: vi.fn(async () => {}) }
})

vi.mock('@/lib/app/automations/automationValues', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('@/lib/app/automations/automationValues')
    >()
  return {
    ...actual,
    pageExpressionValues: vi.fn(() => MOCK_EXPRESSION_VALUES),
    pageBlock: vi.fn(() => null),
  }
})

import type { PluginCatalog } from '@/lib/api/plugins'
import { analyzeAutomation, initWasm } from '@/lib/api/wasm'
import { pageExpressionValues } from '@/lib/app/automations/automationValues'
import { pageDocumentState } from '@/lib/app/page/pageDocument.svelte'
import { presenceState } from '@/lib/app/page/presence'
import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
import {
  FLOW_POINTER_FIELD,
  FLOW_SELECTION_FIELD,
  FLOW_VIEW_FIELD,
} from '@/lib/collab/awareness'
import {
  type AutomationHandle,
  type AutomationReport,
  type AutomationTrace,
  type AutomationTraceSummary,
  type DslType,
  flattenConditionExprToXml,
} from '@/lib/models/automations/automations'
import { compileFlowToRules } from '@/lib/models/automations/flowCompile'
import {
  addNode,
  connectPorts,
  createEmptyFlowGraph,
  findLoopEndNode,
  findLoopStartNode,
  updateNode,
} from '@/lib/models/automations/flowGraph'
import {
  automationFromRulesDraft,
  newRulesDraft,
  type RulesDraft,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/automations/rulesDraft'
import type { UserId } from '@/lib/models/ids'
import {
  canvasEdges,
  canvasErrorNodes,
  canvasFocusedErrorNodes,
  canvasMapNodes,
  canvasNode,
  canvasNodes,
  canvasNodesByCategory,
  clickCanvasEdge,
  clickCanvasMapOpen,
  clickCanvasNode,
  clickCanvasPort,
  getFlowSurface,
  hoverCanvasEdge,
  nodeCenterClient,
  requireCanvasNode,
  worldToClient,
} from '@/test/flowCanvasTestHelpers'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'

beforeAll(async () => {
  await initWasm()
})

const vProp = (propId: string) =>
  `v_${DOC.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`

const HANDLES = {
  [vProp(STATUS_PROP)]: {
    kind: 'property',
    name: 'Status',
    type: 'string',
  },
  [vProp(SUMMARY_PROP)]: {
    kind: 'property',
    name: 'Summary',
    type: 'string',
  },
}

const LABELS = {
  [vProp(STATUS_PROP)]: 'Status',
  [vProp(SUMMARY_PROP)]: 'Summary',
}

function analyzeDraft(draft: RulesDraft): AutomationReport {
  const auto = automationFromRulesDraft(withTargetsOnly(draft))
  const report = JSON.parse(
    analyzeAutomation(
      JSON.stringify(auto),
      DOC,
      JSON.stringify(HANDLES),
      JSON.stringify(LABELS),
    ),
  ) as AutomationReport
  const missing = untargeted(draft).map(({ rule, index }) => ({
    part: 'action' as const,
    index,
    rule,
    message: 'pick what it writes to',
  }))
  return { ...report, problems: [...missing, ...report.problems] }
}

function contextFor(): {
  env: Record<string, DslType>
  labels: Record<string, string>
} {
  return {
    env: {
      [vProp(STATUS_PROP)]: { type: 'string' },
      [vProp(SUMMARY_PROP)]: { type: 'string' },
    },
    labels: LABELS,
  }
}

describe('AutomationFlowEditor', () => {
  it('edits a flow with Data Pills, templates, If/Else value, Tidy, Rhai drawer, and persists draft changes', async () => {
    const initial: RulesDraft = {
      id: 'flow-1',
      name: 'Sync summary',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1"><template>Done</template></expression>',
            },
          ],
        },
      ],
      ui: {
        nodes: { 'r0:trigger': { x: 220, y: 140 } },
      },
    }

    const onsave = vi.fn((_draft: RulesDraft) => true)
    const onchange = vi.fn((_edited: RulesDraft | null) => {})
    const oncancel = vi.fn()

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        onchange,
        oncancel,
      },
    })
    const offlinePill = screen
      .getByText('Offline')
      .closest('.flow-pill-offline')
    expect(offlinePill).not.toBeNull()
    expect(offlinePill?.getAttribute('title')).toMatch(/device/i)
    expect(container.querySelector('.flow-inspector')).toBeNull()
    const actionNode = canvasNodesByCategory(container, 'action')[0]
    if (!actionNode) throw new Error('expected Set #Summary cell')
    await clickCanvasNode(container, actionNode.id)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(within(inspector).queryByText('Available Data')).toBeNull()
    expect(
      within(inspector).queryByRole('button', { name: 'If / Else value' }),
    ).toBeNull()
    await fireEvent.click(
      within(inspector).getByRole('button', { name: /^"?Done"? string/ }),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(
      within(valInspector).queryByLabelText('Insert value into Text template'),
    ).toBeNull()
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /Connect input/ }),
    )
    const valuePicker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(valuePicker).getAllByRole('option', { name: /\bStatus\b/ })[0],
    )
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /^#status/ }),
    )
    expect(
      within(valInspector).getByRole('button', { name: 'Remove #status' }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    const runsToggle = screen.getByRole('button', { name: /Runs & Timeline/ })
    expect(runsToggle).toHaveAttribute('aria-expanded', 'false')
    const tidyButtons = screen.getAllByRole('button', { name: 'Tidy layout' })
    expect(tidyButtons).toHaveLength(1)
    await fireEvent.click(tidyButtons[0])
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0] as RulesDraft
    expect(saved.name).toBe('Sync summary')
    expect(saved.ui).toBeUndefined()
    expect(saved.flow?.v).toBe(1)
    expect(saved.rules[0].actions[0].kind).toBe('set')
    if (saved.rules[0].actions[0].kind === 'set') {
      expect(saved.rules[0].actions[0].value).toContain('<template>')
      expect(saved.rules[0].actions[0].value).toContain(
        `property="${STATUS_PROP}"`,
      )
    }
    expect(onchange).toHaveBeenCalled()
  })
  it('shows contextual errors without a redundant save banner when Save fails', async () => {
    const empty = newRulesDraft('flow-empty')
    const onsave = vi.fn(() => true)

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: empty,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(saveBtn.textContent).toMatch(/Fix \d+ issue/)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText('Name')).toHaveAttribute(
      'aria-invalid',
      'true',
    )
    expect(container.querySelector('.flow-name-error')).toHaveTextContent(
      'Give it a name',
    )
    const trigNode = canvasNodesByCategory(container, 'trigger')[0]
    expect(trigNode).toBeDefined()
    expect(
      trigNode.errorCount > 0 || trigNode.errorRelated || trigNode.collision,
    ).toBe(true)
    expect(trigNode.selected).toBe(true)
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
  })
  it('renders Formula mode and allows converting to a triggered flow', async () => {
    const formulaDraft: RulesDraft = {
      id: 'formula-1',
      name: 'Auto summary',
      enabled: true,
      rules: [
        {
          on: '',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/></expression>`,
            },
          ],
        },
      ],
    }

    render(AutomationFlowEditor, {
      props: {
        draft: formulaDraft,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    expect(screen.getAllByText('Formula').length).toBeGreaterThan(0)
    await fireEvent.click(
      screen.getAllByRole('button', { name: 'Convert to Triggered Flow' })[0],
    )
    expect(screen.queryByText('Flow')).toBeNull()
    expect(screen.queryByText('Formula')).toBeNull()
  })
  it('renders read-only mode cleanly when canEdit is false', async () => {
    const draft: RulesDraft = {
      id: 'flow-ro',
      name: 'Read only flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value:
                '<expression v="1"><template>Locked</template></expression>',
            },
          ],
        },
      ],
    }
    const oncancel = vi.fn()

    render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: false,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel,
      },
    })

    expect(screen.getByText('Read-only')).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Name' })).toBeDisabled()
    expect(screen.getByRole('checkbox', { name: 'Enabled' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Save automation' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Tidy layout' })).toBeNull()

    await fireEvent.click(
      screen.getByRole('button', { name: 'Back to the list' }),
    )
    expect(oncancel).toHaveBeenCalledOnce()
  })
  it('builds a Column Aggregate transform and a scheduled Plugin Call with typed params', async () => {
    const slackId = '0190f5c2-0000-7000-8000-000000000301'
    pluginCatalogState.catalog = {
      plugins: [
        {
          id: slackId,
          name: 'Slack',
          functions: [
            {
              name: 'post',
              wit_name: 'post',
              kind: 'command',
              about: 'Post a channel message',
              params: [{ name: 'message', type: { type: 'string' } }],
              returns: { type: 'boolean' },
            },
          ],
          triggers: [],
        },
      ],
    }

    const scheduled: RulesDraft = {
      id: 'flow-sched',
      name: 'Daily expense summary',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">every(time.day)</expression>',
          if: [],
          actions: [],
        },
      ],
    }

    const onchange = vi.fn((_edited: RulesDraft | null) => {})
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: scheduled,
        page: DOC,
        pageTitle: 'Budget',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        onchange,
        oncancel: vi.fn(),
      },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(palette).getByRole('button', { name: /Column Aggregate/ }),
    )
    const txInspector = screen.getByRole('complementary', {
      name: /Inspector: Data Transform/,
    })
    await fireEvent.click(
      within(txInspector).getByRole('button', { name: /Connect a value/ }),
    )
    const valueDialog = screen.getByRole('dialog', { name: 'Connect a value' })
    const expenseBtn = within(valueDialog)
      .getAllByRole('option', { name: /Expenses/ })
      .find((b) => b.getAttribute('aria-disabled') !== 'true')
    if (!expenseBtn) throw new Error('expected enabled Expenses option')
    await fireEvent.click(expenseBtn)
    await fireEvent.click(
      within(valueDialog).getByRole('button', {
        name: /Use whole table · Expenses/,
      }),
    )
    const colSelect = within(txInspector).getByLabelText('Column / field')
    await fireEvent.change(colSelect, {
      target: { value: `col:${COL_AMOUNT}` },
    })
    expect(within(txInspector).getByLabelText('Operation')).toHaveValue('sum')
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    const palette2 = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(palette2).getByRole('option', { name: /Slack\.post/ }),
    )
    const callNode = canvasNodesByCategory(container, 'plugin')[0]
    const trigNode = canvasNodesByCategory(container, 'trigger')[0]
    if (!trigNode || !callNode)
      throw new Error('expected trigger out and call gate ports')
    await clickCanvasPort(container, trigNode.id, 'out', 'out')
    await clickCanvasPort(container, callNode.id, 'in', 'gate')
    await clickCanvasNode(container, callNode.id)

    const callInspector = screen.getByRole('complementary', {
      name: /Inspector: Plugin Call/,
    })
    expect(within(callInspector).queryByLabelText('Plugin')).toBeNull()
    expect(within(callInspector).queryByLabelText('Command')).toBeNull()
    expect(within(callInspector).getByText(/Slack\.post/)).toBeInTheDocument()
    expect(
      within(callInspector).getByRole('button', {
        name: /Connect a value to message/i,
      }),
    ).toBeInTheDocument()
    await fireEvent.click(
      within(callInspector).getByRole('button', {
        name: /Connect a value to message/i,
      }),
    )
    const argPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(argPicker).getByRole('option', { name: /\bSummary\b/ }),
    )
    await fireEvent.input(
      within(callInspector).getByLabelText('Save result as (optional)'),
      {
        target: { value: 'posted' },
      },
    )

    const latest = onchange.mock.calls.at(-1)?.[0]
    expect(latest?.rules[0].actions[0]).toMatchObject({
      kind: 'call',
      as: 'posted',
    })
    if (latest?.rules[0].actions[0]?.kind === 'call') {
      expect(latest.rules[0].actions[0].value).toContain(
        `<plugin id="${slackId}"/>.post(`,
      )
    }

    pluginCatalogState.catalog = null
  })
  it('disables ScheduleField controls in read-only mode', async () => {
    const scheduled: RulesDraft = {
      id: 'flow-sched-ro',
      name: 'Weekly check',
      enabled: true,
      rules: [
        {
          on: '<expression v="1">schedule("0 9 * * 1", "UTC")</expression>',
          if: [],
          actions: [],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: scheduled,
        page: DOC,
        pageTitle: 'Budget',
        canEdit: false,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    const trigNode = canvasNodesByCategory(container, 'trigger')[0]
    if (!trigNode) throw new Error('expected trigger card')
    await clickCanvasNode(container, trigNode.id)

    expect(
      screen.getByRole('combobox', { name: 'When 1: repeats' }),
    ).toBeDisabled()
    expect(screen.getByRole('button', { name: 'When 1: Mon' })).toBeDisabled()
    expect(screen.getByLabelText('When 1: at, time')).toBeDisabled()
  })
  it('follows reordered actions and rules in the inspector, seeds Expression mode, and uses Go date layout', async () => {
    const twoSteps: RulesDraft = {
      id: 'flow-reorder',
      name: 'Reorder test',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">"First"</expression>',
            },
            {
              kind: 'set',
              target: { doc: DOC, property: STATUS_PROP },
              value: '<expression v="1">"Second"</expression>',
            },
          ],
        },
        {
          on: '<expression v="1">every(time.day)</expression>',
          if: [],
          actions: [],
        },
      ],
    }

    const onchange = vi.fn((_edited: RulesDraft | null) => {})
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: twoSteps,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        onchange,
        oncancel: vi.fn(),
      },
    })
    const actions = canvasNodesByCategory(container, 'action')
    const firstAction = actions[0]
    if (!firstAction) throw new Error('expected first Set Value cell')
    expect(firstAction.displayTitle).toContain('#Summary')
    expect(firstAction.displayTitle).not.toContain('= "First"')
    const firstId = firstAction.id
    await clickCanvasNode(container, firstId)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(
      within(inspector).getByRole('button', { name: /^"?First"? string/ }),
    ).toBeInTheDocument()

    await fireEvent.click(
      within(inspector).getByRole('button', { name: 'Move step later' }),
    )
    expect(
      within(inspector).getByRole('button', { name: /^"?First"? string/ }),
    ).toBeInTheDocument()
    expect(requireCanvasNode(container, firstId).selected).toBe(true)
    await fireEvent.click(
      within(inspector).getByRole('button', { name: /^"?First"? string/ }),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(within(valInspector).queryByLabelText('Kind')).toBeNull()
    const afterMove = onchange.mock.calls.at(-1)?.[0]
    const movedAct = afterMove?.rules[0].actions[1]
    expect(movedAct?.kind).toBe('set')
    if (movedAct?.kind === 'set') {
      expect(movedAct.value).toContain('&quot;First&quot;')
    }
    expect(container.textContent).not.toMatch(/Rule 1|Rule 2|Move rule/i)
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    const pal = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(pal).getByRole('button', { name: /Date \/ Time/ }),
    )
    const dateInspector = screen.getByRole('complementary', {
      name: /Inspector: Data Transform/,
    })
    await fireEvent.change(
      within(dateInspector).getByLabelText('Date operation'),
      {
        target: { value: 'format' },
      },
    )
    expect(within(dateInspector).getByLabelText('Format layout')).toHaveValue(
      '2006-01-02',
    )
  })
  it('publishes local flow awareness, displays collaborators, follows views, and cleans up on leave', async () => {
    const localState: Record<string, unknown> = {}
    const fakeAwareness = {
      getLocalState: () => localState,
      setLocalStateField: (field: string, value: unknown) => {
        if (value === null) delete localState[field]
        else localState[field] = value
      },
    }
    const prevAwareness = pageDocumentState.collabAwareness
    pageDocumentState.collabAwareness =
      fakeAwareness as typeof pageDocumentState.collabAwareness
    presenceState.flowPointers = {}
    presenceState.flowSelections = {}
    presenceState.flowViews = {}

    try {
      const draft: RulesDraft = {
        id: 'flow-aware',
        name: 'Team flow',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: SUMMARY_PROP },
                value: '<expression v="1">"Done"</expression>',
              },
            ],
          },
        ],
      }

      presenceState.flowPointers = {
        'flow-aware': [
          {
            clientId: 201,
            name: 'Alice',
            color: '#1971c2',
            x: 180,
            y: 95,
          },
        ],
      }
      presenceState.flowSelections = {
        'flow-aware': [
          {
            clientId: 201,
            name: 'Alice',
            color: '#1971c2',
            nodeIds: ['n2'],
          },
        ],
      }
      presenceState.flowViews = {
        'flow-aware': [
          {
            clientId: 201,
            name: 'Alice',
            color: '#1971c2',
            x: 400,
            y: 220,
            zoom: 1.5,
          },
        ],
      }

      const onchange = vi.fn((_edited: RulesDraft | null) => {})
      const { container, unmount } = render(AutomationFlowEditor, {
        props: {
          draft,
          page: DOC,
          pageTitle: 'Launch',
          canEdit: false,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange,
          oncancel: vi.fn(),
        },
      })
      requireCanvasNode(container, 'n1')
      await clickCanvasNode(container, 'n1')
      expect(localState[FLOW_SELECTION_FIELD]).toEqual({
        automation: 'flow-aware',
        nodeIds: ['n1'],
      })
      expect(localState[FLOW_VIEW_FIELD]).toMatchObject({
        automation: 'flow-aware',
      })
      expect(onchange).not.toHaveBeenCalled()
      expect(
        container.querySelector('[data-flow-pointer="Alice"]'),
      ).toBeInTheDocument()
      const actNode = requireCanvasNode(container, 'n2')
      expect(actNode.remoteSelectors.some((s) => s.name === 'Alice')).toBe(true)
      expect(
        container.querySelector('[data-flow-remote-selection="Alice"]'),
      ).toBeInTheDocument()
      await clickCanvasNode(container, 'n2')
      expect(localState[FLOW_SELECTION_FIELD]).toEqual({
        automation: 'flow-aware',
        nodeIds: ['n2'],
      })
      const surface = screen.getByRole('grid', {
        name: 'Automation flow canvas',
      })
      await fireEvent.pointerMove(surface, { clientX: 200, clientY: 140 })
      expect(localState[FLOW_POINTER_FIELD]).toMatchObject({
        automation: 'flow-aware',
      })
      await fireEvent.pointerLeave(surface)
      expect(localState[FLOW_POINTER_FIELD]).toBeUndefined()
      await fireEvent.click(
        screen.getByRole('button', { name: 'Follow Alice' }),
      )
      expect(screen.getByRole('status')).toHaveTextContent('Following Alice')
      expect(
        within(
          screen.getByRole('toolbar', { name: 'Canvas controls' }),
        ).getByText('150%'),
      ).toBeInTheDocument()
      presenceState.flowViews = {
        'flow-aware': [
          {
            clientId: 201,
            name: 'Alice',
            color: '#1971c2',
            x: 500,
            y: 300,
            zoom: 0.75,
          },
        ],
      }
      await vi.waitFor(() => {
        expect(
          within(
            screen.getByRole('toolbar', { name: 'Canvas controls' }),
          ).getByText('75%'),
        ).toBeInTheDocument()
      })
      await fireEvent.wheel(surface, { deltaX: 30, deltaY: 0 })
      expect(screen.queryByText('Following Alice')).toBeNull()
      await fireEvent.click(
        screen.getByRole('button', { name: 'Follow Alice' }),
      )
      expect(screen.getByRole('status')).toHaveTextContent('Following Alice')
      presenceState.flowViews = {}
      await vi.waitFor(() => {
        expect(screen.queryByText('Following Alice')).toBeNull()
      })
      presenceState.flowViews = {
        'flow-aware': [
          {
            clientId: 301,
            id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' as UserId,
            name: 'Alex',
            color: '#1971c2',
            x: 100,
            y: 100,
            zoom: 1.2,
          },
          {
            clientId: 302,
            id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' as UserId,
            name: 'Alex',
            color: '#2f9e44',
            x: 800,
            y: 400,
            zoom: 0.8,
          },
        ],
      }
      await vi.waitFor(() => {
        expect(
          screen.getAllByRole('button', { name: 'Follow Alex' }),
        ).toHaveLength(2)
      })
      const alexButtons = screen.getAllByRole('button', { name: 'Follow Alex' })
      await fireEvent.click(alexButtons[1])
      expect(
        within(
          screen.getByRole('toolbar', { name: 'Canvas controls' }),
        ).getByText('80%'),
      ).toBeInTheDocument()
      const presenceStrip =
        container.querySelector<HTMLElement>('.flow-presence')
      if (!presenceStrip) throw new Error('expected .flow-presence')
      expect(
        within(presenceStrip).getByRole('button', {
          name: 'Stop following Alex',
        }),
      ).toHaveAttribute('aria-pressed', 'true')
      expect(
        within(presenceStrip).getByRole('button', { name: 'Follow Alex' }),
      ).toHaveAttribute('aria-pressed', 'false')
      unmount()
      expect(localState[FLOW_POINTER_FIELD]).toBeUndefined()
      expect(localState[FLOW_SELECTION_FIELD]).toBeUndefined()
      expect(localState[FLOW_VIEW_FIELD]).toBeUndefined()
    } finally {
      presenceState.flowPointers = {}
      presenceState.flowSelections = {}
      presenceState.flowViews = {}
      pageDocumentState.collabAwareness = prevAwareness
    }
  })
  it('does not expose row item fields for a Map List over a scalar column projection', async () => {
    const mockedValues = vi.mocked(pageExpressionValues)
    const projectionDraft: RulesDraft = {
      id: 'flow-col-proj',
      name: 'Column projection map',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/>.map(|amt| amt).count().to_string()</expression>`,
            },
          ],
        },
      ],
    }

    const first = render(AutomationFlowEditor, {
      props: {
        draft: projectionDraft,
        page: DOC,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    mockedValues.mockClear()
    const projSet = canvasNodesByCategory(first.container, 'action')[0]
    if (!projSet) throw new Error('expected root Set action')
    await clickCanvasNode(first.container, projSet.id)
    expect(mockedValues).not.toHaveBeenCalledWith(TABLE_EXPENSES)
    first.unmount()

    const tableLoopDraft: RulesDraft = {
      ...projectionDraft,
      id: 'flow-table-loop',
      rules: [
        {
          ...projectionDraft.rules[0],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
              item: 'row',
              actions: [
                {
                  kind: 'set',
                  target: { item: { column: COL_AMOUNT } },
                  value: '<expression v="1">10</expression>',
                },
              ],
            },
          ],
        },
      ],
    }

    const second = render(AutomationFlowEditor, {
      props: {
        draft: tableLoopDraft,
        page: DOC,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    mockedValues.mockClear()
    const mapNode = canvasMapNodes(second.container)[0]
    if (!mapNode) throw new Error('expected hydrated Map List card')
    await clickCanvasMapOpen(second.container, mapNode.id)
    expect(mockedValues).toHaveBeenCalledWith(TABLE_EXPENSES)
    second.unmount()
  })
  it('preserves empty unconfigured Condition and Transform nodes when closing the inspector or switching nodes', async () => {
    const initial: RulesDraft = {
      id: 'flow-empty-cond',
      name: 'Keep empty nodes',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1"><template>Done</template></expression>',
            },
          ],
        },
      ],
    }

    const onchange = vi.fn((_edited: RulesDraft | null) => {})
    const { container, rerender } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        onchange,
        oncancel: vi.fn(),
      },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const condCard = canvasNodesByCategory(container, 'condition')[0]
    expect(condCard).toBeDefined()
    const condId = condCard.id
    expect(
      screen.getByRole('complementary', { name: /Inspector: Condition/ }),
    ).toBeInTheDocument()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(canvasNode(container, condId)).toBeDefined()
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Column Aggregate/ },
      ),
    )
    const txCard = canvasNodesByCategory(container, 'transform')[0]
    expect(txCard).toBeDefined()
    const txId = txCard.id
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    expect(canvasNode(container, condId)).toBeDefined()
    expect(canvasNode(container, txId)).toBeDefined()
    const triggerCell = canvasNodesByCategory(container, 'trigger')[0]
    const actionCell = canvasNodesByCategory(container, 'action')[0]
    if (!triggerCell || !actionCell) throw new Error('expected trigger and set')
    await clickCanvasNode(container, triggerCell.id)
    await clickCanvasNode(container, actionCell.id)
    await rerender({
      draft: {
        ...initial,
        rules: initial.rules.map((r) => ({ ...r, if: [] })),
      },
      page: DOC,
      pageTitle: 'Launch plan',
      canEdit: true,
      analyze: analyzeDraft,
      context: contextFor,
      onsave: vi.fn(() => true),
      onchange,
      oncancel: vi.fn(),
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))

    expect(canvasNode(container, condId)).toBeDefined()
    expect(canvasNode(container, txId)).toBeDefined()
  })
  it('opens brand-new automation calmly with Trigger inspector open and zero error badges until Save', async () => {
    const empty = newRulesDraft('brand-new-calm')
    const onsave = vi.fn(() => true)

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: empty,
        page: DOC,
        pageTitle: 'Launch plan',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    expect(
      screen.getByRole('complementary', { name: /Inspector: Trigger/ }),
    ).toBeInTheDocument()
    expect(canvasErrorNodes(container).length).toBe(0)
    expect(container.querySelectorAll('.flow-status-badge.error').length).toBe(
      0,
    )
    expect(
      canvasNodesByCategory(container, 'trigger')[0]?.displayTitle,
    ).toContain('Pick a trigger to start')
    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(canvasErrorNodes(container).length).toBeGreaterThanOrEqual(1)
  })
  it('supports Value Source rebinding, atomic Conditions + Logic Gate switching, string_op wire splice, clamp transform, and shared-trigger gating', async () => {
    const initial: RulesDraft = {
      id: 'flow-v2-full',
      name: 'Postman v2 flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/></expression>`,
            },
          ],
        },
      ],
    }

    const onsave = vi.fn((_draft: RulesDraft) => true)
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    const setNode = canvasNodesByCategory(container, 'action')[0]
    if (!setNode) throw new Error('expected Set Value card')
    const setId = setNode.id
    await clickCanvasNode(container, setId)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    await clickCanvasPort(container, setId, 'in', 'set')
    const valuePicker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(valuePicker).getByRole('option', { name: /old\(#Status\)/ }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })
    const valueCard = canvasNodesByCategory(container, 'value_source').find(
      (n) => n.displayTitle.includes('#Status'),
    )
    if (!valueCard) throw new Error('expected #Status Value Source card')
    const valId = valueCard.id
    const valXBefore = valueCard.x
    const valYBefore = valueCard.y
    await clickCanvasNode(container, valId)
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector: #Status/,
    })
    expect(within(valInspector).queryByText('Available Data')).toBeNull()
    const specialSelect = within(valInspector).getByLabelText(
      'Context value',
    ) as HTMLSelectElement
    const oldOpt = [...specialSelect.options].find((o) =>
      o.textContent?.includes('old(#Status)'),
    )
    if (!oldOpt)
      throw new Error('expected old(#Status) option in special picker')
    await fireEvent.change(specialSelect, { target: { value: oldOpt.value } })
    const reboundCard = requireCanvasNode(container, valId)
    expect(reboundCard.x).toBe(valXBefore)
    expect(reboundCard.y).toBe(valYBefore)
    const statusSpecialOpt = [
      ...(
        within(screen.getByRole('complementary')).getByLabelText(
          'Context value',
        ) as HTMLSelectElement
      ).options,
    ].find((o) => o.textContent?.startsWith('#Status '))
    if (!statusSpecialOpt) throw new Error('expected #Status trigger option')
    await fireEvent.change(
      within(screen.getByRole('complementary')).getByLabelText('Context value'),
      { target: { value: statusSpecialOpt.value } },
    )
    const dataSpliceBtn = container.querySelector<HTMLButtonElement>(
      '.flow-edge-insert-btn[data-edge-kind="data"]',
    )
    if (!dataSpliceBtn) throw new Error('expected data wire + splice button')
    await fireEvent.click(dataSpliceBtn)
    const spliceDialog = screen.getByRole('dialog', {
      name: 'Insert step on wire',
    })
    expect(
      within(spliceDialog).queryByRole('button', { name: /is empty/i }),
    ).toBeNull()
    await fireEvent.click(
      within(spliceDialog).getByRole('button', { name: /Trim/i }),
    )
    const txInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(within(txInspector).getByLabelText('Text operation')).toHaveValue(
      'trim',
    )
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    const cond1Card = canvasNodesByCategory(container, 'condition')[0]
    if (!cond1Card) throw new Error('expected condition 1')
    const cond1Id = cond1Card.id
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    expect(
      within(condInspector).queryByRole('button', { name: 'Match All (AND)' }),
    ).toBeNull()
    expect(within(condInspector).queryByText('Available Data')).toBeNull()
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Input/i,
      }),
    )
    const picker1 = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker1).getByRole('option', {
        name: /#Status string Triggered value/,
      }),
    )
    expect(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Compare to/i,
      }),
    ).toBeInTheDocument()
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Compare to/i,
      }),
    )
    const rightPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(rightPicker).getByRole('option', { name: /\bSummary\b/ }),
    )

    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    const condCards = canvasNodesByCategory(container, 'condition')
    const cond2Id = condCards.find((c) => c.id !== cond1Id)?.id ?? ''
    const cond2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.click(
      within(cond2Inspector).getByRole('button', {
        name: /Connect a value to Input/i,
      }),
    )
    const picker2 = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker2).getByRole('option', { name: /\bSummary\b/ }),
    )
    await fireEvent.change(within(cond2Inspector).getByLabelText('Operator'), {
      target: { value: 'is_set' },
    })
    await fireEvent.click(
      within(blockBar).getByRole('button', {
        name: 'Add Logic Gate (AND / OR)',
      }),
    )
    const gateCard = canvasNodesByCategory(container, 'logic_gate')[0]
    if (!gateCard) throw new Error('expected Logic Gate card')
    const gateId = gateCard.id

    const trimCard = canvasNodesByCategory(container, 'transform')[0]
    if (!trimCard) throw new Error('expected Trim transform card')
    const trimId = trimCard.id

    const clickPort = async (nid: string, side: 'in' | 'out', pid: string) => {
      await clickCanvasPort(container, nid, side, pid)
    }
    const trimToSetEdge = canvasEdges(container).find((e) =>
      e.id.includes(`bool:${trimId}:then->${setId}:gate`),
    )
    if (!trimToSetEdge) {
      throw new Error('expected hit path for Trim -> Set wire')
    }
    await clickCanvasEdge(container, trimToSetEdge.id)
    const trimToSetDisconnect = container.querySelector<HTMLButtonElement>(
      `[data-disconnect-edge-id*="bool:${trimId}:then->${setId}:gate"]`,
    )
    if (!trimToSetDisconnect) {
      throw new Error('expected disconnect button for Trim -> Set wire')
    }
    await fireEvent.click(trimToSetDisconnect)
    await clickPort(trimId, 'out', 'then')
    await clickPort(cond1Id, 'in', 'gate')
    await clickPort(trimId, 'out', 'then')
    await clickPort(cond2Id, 'in', 'gate')
    await clickPort(cond1Id, 'out', 'out')
    await clickPort(gateId, 'in', 'in:0')
    await clickPort(cond2Id, 'out', 'out')
    await clickPort(gateId, 'in', 'in:1')
    await clickPort(gateId, 'out', 'out')
    await clickPort(setId, 'in', 'gate')

    await clickCanvasNode(container, gateId)
    const gateInspector = screen.getByRole('complementary', {
      name: /Inspector: Match All \(AND\)/,
    })
    await fireEvent.click(
      within(gateInspector).getByRole('button', { name: 'Match Any (OR)' }),
    )
    expect(
      screen.getByRole('complementary', {
        name: /Inspector: Match Any \(OR\)/,
      }),
    ).toBeInTheDocument()
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0] as RulesDraft
    expect(saved.rules[0].actions[0].kind).toBe('let')
    if (saved.rules[0].actions[0].kind === 'let') {
      expect(saved.rules[0].actions[0].value).toContain('.trim()')
    }
    const branchAction = saved.rules[0].actions[1]
    expect(branchAction?.kind).toBe('if')
    if (branchAction?.kind === 'if') {
      expect(flattenConditionExprToXml(branchAction.condition)).toContain('||')
      expect(branchAction.actions[0]?.kind).toBe('set')
    }
    const triggerCard = canvasNodesByCategory(container, 'trigger')[0]
    if (!triggerCard) throw new Error('expected trigger card')
    const firstTrigId = triggerCard.id
    await clickCanvasNode(container, firstTrigId)
    expect(
      screen.queryByRole('button', { name: /Add converging trigger/i }),
    ).toBeNull()
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Trigger' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Schedule/i },
      ),
    )
    const allTriggers = canvasNodesByCategory(container, 'trigger')
    const trig2Id = allTriggers.find((n) => n.id !== firstTrigId)?.id ?? ''
    if (!trig2Id) throw new Error('expected 2nd trigger card')
    await clickPort(trig2Id, 'out', 'out')
    await clickPort(trimId, 'in', 'gate')
    await clickCanvasNode(container, firstTrigId)
    expect(screen.getByText(/Shared trigger branch:/i)).toBeInTheDocument()
    await clickCanvasNode(container, setId)
    const sharedSetInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(
      within(sharedSetInspector).queryByRole('button', {
        name: /Insert old\(#Status\)/,
      }),
    ).toBeNull()
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Transform' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /^Math/ },
      ),
    )
    const mathInspector = screen.getByRole('complementary', {
      name: /Inspector: Data Transform/,
    })
    await fireEvent.change(
      within(mathInspector).getByLabelText('Math operation'),
      { target: { value: 'clamp' } },
    )
    expect(
      within(mathInspector).getByRole('button', {
        name: /Connect a value to Min/i,
      }),
    ).toBeInTheDocument()
    expect(
      within(mathInspector).getByRole('button', {
        name: /Connect a value to Max/i,
      }),
    ).toBeInTheDocument()
    const valueCountBefore = canvasNodesByCategory(
      container,
      'value_source',
    ).length
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Page Value/ },
      ),
    )
    expect(canvasNodesByCategory(container, 'value_source').length).toBe(
      valueCountBefore + 2,
    )
  })
  it('builds a first-class Plugin Query with record field extraction and wires it into a scheduled flow', async () => {
    const weatherId = '0190f5c2-0000-7000-8000-000000000302'
    pluginCatalogState.catalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Look up current weather for a city',
              params: [
                { name: 'city', type: { type: 'string' }, about: 'City name' },
              ],
              returns: {
                type: 'record',
                fields: {
                  summary: { type: 'string' },
                  temp: { type: 'float' },
                },
              },
              fields: {
                summary: 'Short sky description',
                temp: 'Temperature in Celsius',
              },
            },
          ],
          triggers: [],
        },
      ],
    }

    try {
      const scheduled: RulesDraft = {
        id: 'flow-plugin-query',
        name: 'Daily weather',
        enabled: true,
        rules: [
          {
            on: '<expression v="1">every(time.day)</expression>',
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: SUMMARY_PROP },
                value: '',
              },
            ],
          },
        ],
      }

      const onchange = vi.fn((_edited: RulesDraft | null) => {})
      const { container } = render(AutomationFlowEditor, {
        props: {
          draft: scheduled,
          page: DOC,
          pageTitle: 'Daily Brief',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange,
          oncancel: vi.fn(),
        },
      })
      const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
      await fireEvent.click(
        within(blockBar).getByRole('button', { name: 'Add Value' }),
      )
      const pal = screen.getByRole('dialog', { name: 'Add step' })
      expect(
        within(pal).getByRole('group', { name: 'Weather' }),
      ).toBeInTheDocument()
      await fireEvent.click(
        within(pal).getByRole('button', { name: /Weather\.current/ }),
      )

      const pqInspector = screen.getByRole('complementary', {
        name: /Inspector: Weather\.current/,
      })
      expect(
        within(pqInspector).getByText('Look up current weather for a city'),
      ).toBeInTheDocument()
      expect(
        within(pqInspector).queryByLabelText('Field (optional)'),
      ).toBeNull()
      expect(
        within(pqInspector).getByText(/Short sky description/),
      ).toBeInTheDocument()
      await fireEvent.click(
        within(pqInspector).getByRole('button', {
          name: /Connect a value to city/i,
        }),
      )
      const cityPicker = screen.getByRole('dialog', { name: 'Connect a value' })
      await fireEvent.click(
        within(cityPicker).getByRole('option', { name: /\bStatus\b/ }),
      )
      await fireEvent.click(
        within(blockBar).getByRole('button', { name: 'Add Transform' }),
      )
      await fireEvent.click(
        within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
          'button',
          { name: /Unpack Fields/ },
        ),
      )
      const pqCard = canvasNodesByCategory(container, 'plugin')[0]
      const unpackCard = canvasNodesByCategory(container, 'transform')[0]
      const setCard = canvasNodesByCategory(container, 'action')[0]
      if (!pqCard || !unpackCard || !setCard) {
        throw new Error('expected plugin query, unpack, and set cards')
      }
      await clickCanvasPort(container, pqCard.id, 'out', 'out')
      await clickCanvasPort(container, unpackCard.id, 'in', 'source')
      await clickCanvasPort(
        container,
        unpackCard.id,
        'out',
        'field_out:summary',
      )
      await clickCanvasPort(container, setCard.id, 'in', 'set')
      const latest = onchange.mock.calls.at(-1)?.[0]
      expect(JSON.stringify(latest?.rules[0]?.actions ?? [])).toContain(
        `<plugin id=\\"${weatherId}\\"/>.current(`,
      )
      expect(JSON.stringify(latest?.rules[0]?.actions ?? [])).toContain(
        '.summary',
      )
    } finally {
      pluginCatalogState.catalog = null
    }
  })
  it('shows Save confirmation feedback, hover-only wire data tooltips, and red error-specific block & arrow highlights', async () => {
    const validDraft: RulesDraft = {
      id: 'save-feedback-flow',
      name: 'Feedback flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Done&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: validDraft,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })
    const setCard = canvasNodesByCategory(container, 'action')[0]
    if (!setCard) throw new Error('expected Set Value card')
    await clickCanvasNode(container, setCard.id)
    expect(container.querySelectorAll('.flow-edge-type-tooltip')).toHaveLength(
      0,
    )
    const dataEdge = canvasEdges(container).find((e) =>
      e.id.startsWith('data:'),
    )
    if (!dataEdge) throw new Error('expected data edge')
    await hoverCanvasEdge(container, dataEdge.id)
    expect(
      container.querySelectorAll('.flow-edge-type-tooltip').length,
    ).toBeGreaterThan(0)
    await fireEvent.pointerLeave(getFlowSurface(container), {
      pointerType: 'mouse',
    })
    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).toHaveBeenCalledOnce()
    expect(saveBtn).toHaveClass('saved')
    expect(saveBtn.textContent).toContain('Saved')
    await fireEvent.input(screen.getByLabelText('Name'), {
      target: { value: 'Feedback flow edited' },
    })
    expect(saveBtn).not.toHaveClass('saved')
    expect(saveBtn.textContent?.trim()).toBe('Save')
    unmount()
    const badDraft: RulesDraft = {
      id: 'err-arrow-flow',
      name: 'Bad type flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
            },
          ],
        },
      ],
    }

    const { container: errContainer } = render(AutomationFlowEditor, {
      props: {
        draft: badDraft,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    expect(
      canvasEdges(errContainer).filter((e) => e.error).length,
    ).toBeGreaterThan(0)
    expect(
      canvasNodes(errContainer).filter((n) => n.hasPortErrors).length,
    ).toBeGreaterThan(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    const errSaveBtn = screen.getByRole('button', { name: 'Save automation' })
    expect(errSaveBtn).toHaveClass('save-error')
    expect(errSaveBtn.textContent).toMatch(/Fix \d+ issue/)
    expect(screen.queryByRole('alert')).toBeNull()
    const errInspector =
      errContainer.querySelector<HTMLElement>('.flow-inspector')
    if (!errInspector) throw new Error('expected inspector for errored node')
    const diagBtn =
      within(errInspector).queryAllByRole('button', {
        name: /Type mismatch|compatible|expect/i,
      })[0] ??
      errInspector.querySelector<HTMLButtonElement>('.flow-validation-item-btn')
    if (!diagBtn) throw new Error('expected contextual error button')
    await fireEvent.pointerEnter(diagBtn)
    expect(canvasFocusedErrorNodes(errContainer).length).toBeGreaterThan(0)
    expect(
      canvasEdges(errContainer).filter((e) => e.errorFocused).length,
    ).toBeGreaterThan(0)
  })

  it('FR-AUTO-250: renders # references as inline chips with compact type badges, keeps green Saved feedback for 2s across post-save prop refreshes, and simplifies inspector panels', async () => {
    const CHECKLIST_BLOCK = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const baseValues = MOCK_EXPRESSION_VALUES as unknown as ReturnType<
      typeof pageExpressionValues
    >
    const valuesWithChecklist: ReturnType<typeof pageExpressionValues> = {
      ...baseValues,
      values: [
        ...baseValues.values,
        {
          node: 'value',
          key: `list:${CHECKLIST_BLOCK}`,
          name: 'Checklist: Checklist 1',
          path: [],
          type: 'checklist',
          attrs: { doc: DOC, block: CHECKLIST_BLOCK },
        },
      ],
      variables: [
        ...baseValues.variables,
        {
          key: `list:${CHECKLIST_BLOCK}`,
          label: 'Checklist 1',
          description: 'Checklist 1',
          path: [],
          name: 'Checklist: Checklist 1',
          handle: {
            kind: 'list',
            block: CHECKLIST_BLOCK,
            in_page: true,
            fields: {
              checked: { name: 'checked', type: 'boolean' },
              label: { name: 'label', type: 'string' },
            },
            source: {
              kind: 'checklist',
              label: 'Checklist 1',
              block: CHECKLIST_BLOCK,
              fields: { checked: 'checked', label: 'label' },
            },
          },
        },
      ],
    }

    vi.mocked(pageExpressionValues).mockReturnValue(valuesWithChecklist)

    const draft: RulesDraft = {
      id: 'check-all-flow',
      name: 'Check all entries',
      enabled: true,
      rules: [
        {
          on: '<expression v="1"><schedule v="1" kind="every" every="1" unit="minute"/></expression>',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, block: CHECKLIST_BLOCK },
              value: `<expression v="1"><value doc="${DOC}" block="${CHECKLIST_BLOCK}"/>.map(|entry| (entry + #{ checked: true }))</expression>`,
            },
          ],
        },
      ],
    }

    const okReport = (): AutomationReport => ({
      analysis: null,
      problems: [],
      listing: '// ok',
    })

    const onsave = vi.fn(() => true)
    vi.useFakeTimers()
    try {
      const { container, rerender } = render(AutomationFlowEditor, {
        props: {
          draft,
          page: DOC,
          pageTitle: 'Launch',
          canEdit: true,
          analyze: okReport,
          context: contextFor,
          onsave,
          oncancel: vi.fn(),
        },
      })
      const checklistRefNodes = canvasNodes(container).filter(
        (n) =>
          n.displayTitle.includes('#Checklist: Checklist 1') &&
          n.refSegments.some(
            (seg) => seg.kind === 'ref' && seg.name.includes('Checklist 1'),
          ),
      )
      expect(checklistRefNodes.length).toBeGreaterThanOrEqual(2)

      const badges = canvasNodes(container).flatMap((n) => [
        ...(n.outputTypeLabel ? [n.outputTypeLabel] : []),
        ...Object.values(n.portTypeLabels),
      ])
      expect(badges.some((b) => b.trim() === 'checklist')).toBe(true)
      expect(badges.some((b) => b.includes('[]{ checked:'))).toBe(false)
      expect(
        canvasNodes(container).flatMap((n) => n.ports).length,
      ).toBeGreaterThan(0)
      expect(
        container.querySelectorAll('.flow-port[title], .flow-port-type[title]')
          .length,
      ).toBe(0)
      const checklistCard = canvasNodesByCategory(
        container,
        'value_source',
      ).find((n) => n.displayTitle.includes('Checklist 1'))
      if (!checklistCard) throw new Error('expected checklist value card')
      await clickCanvasNode(container, checklistCard.id)
      const valInspector = screen.getByRole('complementary', {
        name: /Inspector: #Checklist: Checklist 1/,
      })
      expect(within(valInspector).queryByLabelText('Kind')).toBeNull()
      expect(
        valInspector.querySelectorAll('.select-control .select-chevron').length,
      ).toBeGreaterThanOrEqual(1)
      expect(within(valInspector).queryByText(/Outgoing Wires/i)).toBeNull()
      expect(within(valInspector).queryByText(/Connect output to/i)).toBeNull()
      expect(
        valInspector.querySelectorAll(
          '.flow-ref-chip[data-ref-kind="checklist"]',
        ).length,
      ).toBeGreaterThanOrEqual(1)
      const saveBtn = screen.getByRole('button', { name: 'Save automation' })
      const saveStateEl = saveBtn.querySelector('.flow-save-btn-state')
      await fireEvent.click(saveBtn)
      expect(onsave).toHaveBeenCalledOnce()
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn.querySelector('.flow-save-btn-state')).toBe(saveStateEl)
      expect(saveBtn).toHaveClass('saved')
      expect(saveBtn).toHaveAttribute('data-save-state', 'saved')
      expect(saveBtn.textContent).toContain('Saved')
      await rerender({
        draft: { ...draft, rules: [...draft.rules] },
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: okReport,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      })
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn).toHaveClass('saved')
      expect(saveBtn.textContent).toContain('Saved')

      await vi.advanceTimersByTimeAsync(2300)
      expect(saveBtn).toHaveClass('saved')

      await vi.advanceTimersByTimeAsync(200)
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn).not.toHaveClass('saved')
      expect(saveBtn).toHaveAttribute('data-save-state', 'idle')
      expect(saveBtn.textContent?.trim()).toBe('Save')
    } finally {
      vi.useRealTimers()
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })
  it('models custom typed objects freely in Value Object mode without locking to checklist shape', async () => {
    const draft: RulesDraft = {
      id: 'custom-object-modeler',
      name: 'Custom object modeler',
      enabled: true,
      rules: [
        {
          on: '<expression v="1"><schedule v="1" kind="every" every="1" unit="hour"/></expression>',
          if: [],
          actions: [],
        },
      ],
    }

    const okReport = (): AutomationReport => ({
      analysis: null,
      problems: [],
      listing: '// ok',
    })

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: okReport,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /^Object\b/ },
      ),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(within(valInspector).queryByLabelText('Kind')).toBeNull()

    expect(within(valInspector).queryByLabelText('Field name label')).toBeNull()
    expect(within(valInspector).queryByText('Checklist Item Fields')).toBeNull()
    const newFieldTypeSelect = within(valInspector).getByLabelText(
      'New field type',
    ) as HTMLSelectElement
    expect([...newFieldTypeSelect.options].map((o) => o.textContent)).toEqual([
      'string',
      'url',
      'int',
      'float',
      'bool',
      'date',
      'user',
      'object',
    ])
    const newKeyInput = within(valInspector).getByLabelText('New field name')
    await fireEvent.input(newKeyInput, { target: { value: 'host' } })
    await fireEvent.keyDown(newKeyInput, { key: 'Enter' })

    const hostVal = within(valInspector).getByLabelText('host value')
    await fireEvent.input(hostVal, { target: { value: 'api.example.com' } })
    await fireEvent.change(
      within(valInspector).getByLabelText('New field type'),
      { target: { value: 'integer' } },
    )
    await fireEvent.input(newKeyInput, { target: { value: 'port' } })
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: 'Add field' }),
    )
    const portVal = within(valInspector).getByLabelText('port value')
    expect(portVal).toHaveAttribute('type', 'number')
    expect(portVal).toHaveAttribute('step', '1')
    await fireEvent.input(portVal, { target: { value: '443' } })
    await fireEvent.change(
      within(valInspector).getByLabelText('Type of port'),
      {
        target: { value: 'float' },
      },
    )
    expect(within(valInspector).getByLabelText('port value')).toHaveAttribute(
      'step',
      'any',
    )
    await fireEvent.change(
      within(valInspector).getByLabelText('New field type'),
      { target: { value: 'record' } },
    )
    await fireEvent.input(newKeyInput, { target: { value: 'meta' } })
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: 'Add field' }),
    )

    const nestedGroup = within(valInspector).getByRole('group', {
      name: 'Nested object fields',
    })
    const nestedKeyInput = within(nestedGroup).getByLabelText('New field name')
    await fireEvent.input(nestedKeyInput, { target: { value: 'region' } })
    await fireEvent.keyDown(nestedKeyInput, { key: 'Enter' })
    expect(
      within(nestedGroup).getByLabelText('region value'),
    ).toBeInTheDocument()
    const objCard = canvasNodesByCategory(container, 'value_source')[0]
    if (!objCard) throw new Error('expected Object Value card')
    expect(objCard.outputTypeLabel).toBeNull()
    expect(objCard.ports.some((p) => p.id === 'field:host')).toBe(true)
    expect(objCard.ports.some((p) => p.id === 'field:port')).toBe(true)
    expect(objCard.ports.some((p) => p.id === 'field:meta')).toBe(true)
  })
  it('FR-AUTO-250: preserves one Save button element and updates explicit measured width across state transitions', async () => {
    const validDraft: RulesDraft = {
      id: 'save-width-flow',
      name: 'Width transition flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Ready&quot;</expression>',
            },
          ],
        },
      ],
    }

    const onsave = vi.fn(() => true)
    vi.useFakeTimers()
    try {
      render(AutomationFlowEditor, {
        props: {
          draft: validDraft,
          page: DOC,
          pageTitle: 'Launch',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave,
          oncancel: vi.fn(),
        },
      })

      const saveBtn = screen.getByRole('button', { name: 'Save automation' })
      const labelEl = saveBtn.querySelector<HTMLElement>('.flow-save-btn-state')
      if (!labelEl) throw new Error('expected .flow-save-btn-state')
      vi.spyOn(labelEl, 'getBoundingClientRect').mockImplementation(() => {
        const text = labelEl.textContent?.trim() ?? ''
        const width = text.includes('Fix')
          ? 94
          : text.includes('Saved')
            ? 58
            : 28
        return {
          width,
          height: 16,
          top: 0,
          left: 0,
          right: width,
          bottom: 16,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }
      })
      await fireEvent.click(saveBtn)
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn).toHaveClass('saved')
      expect(saveBtn).toHaveAttribute('data-save-state', 'saved')
      const savedWidth = Number.parseInt(saveBtn.style.width, 10)
      expect(savedWidth).toBeGreaterThanOrEqual(58)
      await vi.advanceTimersByTimeAsync(2450)
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn).toHaveAttribute('data-save-state', 'idle')
      expect(Number.parseInt(saveBtn.style.width, 10)).toBe(64)
      await fireEvent.input(screen.getByLabelText('Name'), {
        target: { value: '' },
      })
      await fireEvent.click(saveBtn)
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn).toHaveClass('save-error')
      expect(saveBtn).toHaveAttribute('data-save-state', 'error')
      expect(saveBtn.textContent).toContain('Fix 1 issue')
      expect(Number.parseInt(saveBtn.style.width, 10)).toBeGreaterThanOrEqual(
        94,
      )
    } finally {
      vi.useRealTimers()
    }
  })
  it('FR-AUTO-255: shows deduplicated contextual errors without a save banner and routes Fix N issues to the first affected node or diagnostics', async () => {
    const mismatchDraft: RulesDraft = {
      id: 'contextual-errors-flow',
      name: 'Contextual errors',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
            },
          ],
        },
      ],
    }

    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: mismatchDraft,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    expect(container.querySelector('.flow-inspector')).toBeNull()

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(saveBtn).toHaveClass('save-error')
    expect(saveBtn.textContent).toMatch(/Fix 1 issue/)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.textContent).not.toContain(
      'keep this automation from being saved',
    )
    const actionCard = canvasNodesByCategory(container, 'action')[0]
    expect(actionCard).toBeDefined()
    expect(actionCard.selected).toBe(true)
    expect(
      actionCard.errorCount > 0 ||
        actionCard.errorRelated ||
        actionCard.collision,
    ).toBe(true)
    expect(actionCard.hasPortErrors).toBe(true)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #/,
    })
    expect(inspector.querySelectorAll('.flow-validation-item-btn').length).toBe(
      1,
    )
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    expect(container.querySelector('.flow-inspector')).toBeNull()
    await fireEvent.click(saveBtn)
    expect(requireCanvasNode(container, actionCard.id).selected).toBe(true)
    expect(
      screen.getByRole('complementary', { name: /Inspector: Set #/ }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
    unmount()
    const validShapeDraft: RulesDraft = {
      id: 'global-error-flow',
      name: 'Global error flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Ok&quot;</expression>',
            },
          ],
        },
      ],
    }

    const analyzeWithUnanchoredDuplicate = (): AutomationReport => ({
      analysis: null,
      problems: [
        {
          part: 'definition',
          message: 'Conflicts with another automation',
        },
        {
          part: 'definition',
          message: 'Conflicts with another automation',
        },
      ],
      listing: '// conflict',
    })

    render(AutomationFlowEditor, {
      props: {
        draft: validShapeDraft,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeWithUnanchoredDuplicate,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const globalSave = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(globalSave)
    expect(globalSave).toHaveClass('save-error')
    expect(globalSave.textContent).toContain('Fix 1 issue')
    expect(screen.getByRole('status')).toHaveTextContent(
      'Conflicts with another automation',
    )
  })
  it('FR-AUTO-256: supports Undo/Redo controls and shortcuts, coalesces node drags, and does not hijack text inputs', async () => {
    const initial: RulesDraft = {
      id: 'undo-redo-flow',
      name: 'History flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Start&quot;</expression>',
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    expect(screen.queryByRole('group', { name: 'History' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Redo' })).toBeNull()

    const countNodes = () => canvasNodes(container).length
    const initialCount = countNodes()
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    expect(countNodes()).toBe(initialCount + 1)
    const undoBtn = screen.getByRole('button', { name: 'Undo' })
    const redoBtn = screen.getByRole('button', { name: 'Redo' })
    expect(undoBtn).not.toBeDisabled()
    expect(redoBtn).toBeDisabled()

    await fireEvent.click(undoBtn)
    expect(countNodes()).toBe(initialCount)
    expect(undoBtn).toBeDisabled()
    expect(redoBtn).not.toBeDisabled()

    await fireEvent.click(redoBtn)
    expect(countNodes()).toBe(initialCount + 1)
    expect(undoBtn).not.toBeDisabled()
    expect(redoBtn).toBeDisabled()
    await fireEvent.keyDown(document, { key: 'z', ctrlKey: true })
    expect(countNodes()).toBe(initialCount)

    await fireEvent.keyDown(document, {
      key: 'z',
      ctrlKey: true,
      shiftKey: true,
    })
    expect(countNodes()).toBe(initialCount + 1)

    await fireEvent.keyDown(document, { key: 'z', metaKey: true })
    expect(countNodes()).toBe(initialCount)

    await fireEvent.keyDown(document, { key: 'y', ctrlKey: true })
    expect(countNodes()).toBe(initialCount + 1)
    const nameInput = screen.getByLabelText('Name')
    nameInput.focus()
    await fireEvent.keyDown(nameInput, { key: 'z', ctrlKey: true })
    expect(countNodes()).toBe(initialCount + 1)
    const actionCard = canvasNodesByCategory(container, 'action')[0]
    const surface = getFlowSurface(container)
    if (!actionCard) throw new Error('expected action card')
    const actionId = actionCard.id
    const startX = actionCard.x
    const startY = actionCard.y
    const startPt = nodeCenterClient(container, actionId)

    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: startPt.x,
      clientY: startPt.y,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: startPt.x + 40,
      clientY: startPt.y + 20,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: startPt.x + 80,
      clientY: startPt.y + 60,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: startPt.x + 120,
      clientY: startPt.y + 100,
    })
    await fireEvent.pointerUp(surface, {
      button: 0,
      buttons: 0,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: startPt.x + 120,
      clientY: startPt.y + 100,
    })

    expect(requireCanvasNode(container, actionId).x).not.toBe(startX)
    await fireEvent.click(undoBtn)
    expect(requireCanvasNode(container, actionId).x).toBe(startX)
    expect(requireCanvasNode(container, actionId).y).toBe(startY)
    expect(countNodes()).toBe(initialCount + 1)
  })
  it('FR-AUTO-253, FR-AUTO-254: renders non-deletable Loop Start/End inside For Each and Map List with Map Start/End, + splice, and inspector editing', async () => {
    const TAGS_PROP = '66666666-6666-4666-8666-666666666666'
    const baseValues = MOCK_EXPRESSION_VALUES as unknown as ReturnType<
      typeof pageExpressionValues
    >
    const valuesWithTags: ReturnType<typeof pageExpressionValues> = {
      ...baseValues,
      values: [
        ...baseValues.values,
        {
          node: 'value',
          key: 'prop:tags',
          name: 'Tags',
          path: ['Properties'],
          type: 'list',
          attrs: { doc: DOC, property: TAGS_PROP },
        },
      ],
      variables: [
        ...baseValues.variables,
        {
          key: 'prop:tags',
          label: 'Tags',
          description: 'Tags',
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
      ],
    }

    vi.mocked(pageExpressionValues).mockReturnValue(valuesWithTags)

    try {
      const baseDraft: RulesDraft = {
        id: 'loop-map-ui-flow',
        name: 'Loop & Map flow',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
            if: [],
            actions: [
              {
                kind: 'for_each',
                list: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/></expression>`,
                item: 'row',
                actions: [
                  {
                    kind: 'set',
                    target: { doc: DOC, property: SUMMARY_PROP },
                    value: '<expression v="1">"Updated"</expression>',
                  },
                ],
              },
            ],
          },
        ],
      }

      const onchange = vi.fn((_edited: RulesDraft | null) => {})
      const { container } = render(AutomationFlowEditor, {
        props: {
          draft: baseDraft,
          page: DOC,
          pageTitle: 'Launch',
          canEdit: true,
          analyze: () => ({ analysis: null, problems: [], listing: '// ok' }),
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange,
          oncancel: vi.fn(),
        },
      })
      expect(container.querySelector('.flow-loop-container')).toBeNull()
      const hydratedMap = canvasMapNodes(container)[0]
      if (!hydratedMap) throw new Error('expected hydrated Map List card')
      const hydratedMapId = hydratedMap.id
      await clickCanvasMapOpen(container, hydratedMapId)
      const nav1 = screen.getByRole('navigation', { name: 'Map scope' })
      expect(nav1.querySelector('[aria-current="page"]')).not.toBeNull()

      const loopStartCard = canvasNodes(container).find(
        (n) => n.anchor === 'start',
      )
      const loopEndCard = canvasNodes(container).find((n) => n.anchor === 'end')
      if (!loopStartCard || !loopEndCard) {
        throw new Error('expected Each item and Mapped item anchor cards')
      }
      expect(loopStartCard.displayTitle).toContain('Each row')
      expect(loopEndCard.displayTitle).toContain('Mapped item')
      expect(
        loopStartCard.ports.some(
          (p) => p.side === 'out' && p.id === `col_out:${COL_AMOUNT}`,
        ),
      ).toBe(true)
      await clickCanvasNode(container, loopStartCard.id)
      const startInspector = screen.getByRole('complementary', {
        name: /Inspector: Each item/,
      })
      expect(
        within(startInspector).queryByRole('button', { name: /Delete/ }),
      ).toBeNull()
      expect(startInspector.textContent).toContain('Amount')
      await fireEvent.keyDown(getFlowSurface(container), { key: 'Delete' })
      expect(
        canvasNodes(container).find((n) => n.anchor === 'start'),
      ).toBeDefined()
      await fireEvent.click(
        within(startInspector).getByRole('button', {
          name: 'Back to Map List',
        }),
      )
      expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()
      await fireEvent.click(
        screen.getByRole('button', { name: 'Add Transform' }),
      )
      const palette = screen.getByRole('dialog', { name: 'Add step' })
      await fireEvent.click(
        within(palette).getByRole('button', { name: /Map List/ }),
      )

      const mapCards = canvasMapNodes(container)
      const mapEl = mapCards.find((n) => n.id !== hydratedMapId)
      if (!mapEl) throw new Error('expected new Map List card')
      const mapId = mapEl.id
      expect(mapEl.category).toBe('transform')
      expect(mapEl.canOpenMap).toBe(false)

      const mapInspector = screen.getByRole('complementary', {
        name: /Inspector: Map List/,
      })
      expect(
        within(mapInspector).getByRole('button', { name: /Open/ }),
      ).toHaveAttribute('title', 'Connect a list first')
      await fireEvent.click(
        within(mapInspector).getByRole('button', { name: /Connect a value/ }),
      )
      const valueDialog = screen.getByRole('dialog', {
        name: 'Connect a value',
      })
      const tagsOpt = within(valueDialog)
        .getAllByRole('option', { name: /Tags/ })
        .find((b) => b.getAttribute('aria-disabled') !== 'true')
      if (!tagsOpt) throw new Error('expected Tags list option')
      await fireEvent.click(tagsOpt)
      const itemNameInput =
        within(mapInspector).getByLabelText('Item variable name')
      await fireEvent.input(itemNameInput, { target: { value: 'tag' } })
      expect(requireCanvasNode(container, mapId).canOpenMap).toBe(true)
      await clickCanvasMapOpen(container, mapId)

      const mapStart = canvasNodes(container).find((n) => n.anchor === 'start')
      const mapEnd = canvasNodes(container).find((n) => n.anchor === 'end')
      if (!mapStart || !mapEnd) {
        throw new Error('expected Each item and Mapped item cards')
      }
      expect(mapStart.displayTitle).toContain('tag')
      expect(mapStart.ports.some((p) => p.id === 'run')).toBe(false)
      const mapEdge = canvasEdges(container).find(
        (e) => e.fromId === mapStart.id && e.toId === mapEnd.id,
      )
      if (!mapEdge) {
        throw new Error('expected wire between Each item and Mapped item')
      }
      await hoverCanvasEdge(container, mapEdge.id)
      const spliceBtn = [
        ...container.querySelectorAll<HTMLButtonElement>(
          'button.flow-edge-insert-btn',
        ),
      ].find((btn) =>
        btn
          .getAttribute('aria-label')
          ?.includes('between Each item and Mapped item'),
      )
      if (!spliceBtn) {
        throw new Error(
          'expected + splice button between Each item and Mapped item',
        )
      }
      await fireEvent.click(spliceBtn)
      const splicePalette = screen.getByRole('dialog', {
        name: 'Insert step on wire',
      })
      await fireEvent.click(
        within(splicePalette).getByRole('button', { name: /Uppercase/ }),
      )
      await clickCanvasNode(container, mapEnd.id)
      const endInspector = screen.getByRole('complementary', {
        name: /Inspector: Mapped item/,
      })
      expect(endInspector.textContent).toContain('Output')
      await fireEvent.keyDown(document, { key: 'Escape' })
      expect(
        screen.queryByRole('complementary', { name: /Inspector: Mapped item/ }),
      ).toBeNull()
      expect(
        screen.getByRole('navigation', { name: 'Map scope' }),
      ).toBeInTheDocument()
      await fireEvent.keyDown(document, { key: 'Escape' })
      expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()
      expect(requireCanvasNode(container, mapId).selected).toBe(true)
    } finally {
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })
  it('supports inline template input rename updating #Reference chips, Plugin Query When inspector, and silent undo-free duplicate wire deduplication', async () => {
    const prevCatalog = pluginCatalogState.catalog
    pluginCatalogState.catalog = {
      plugins: [
        {
          id: '0190f5c2-0000-7000-8000-000000000303',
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

    try {
      const initial: RulesDraft = {
        id: 'auto-257-260',
        name: 'Template & Query UX',
        enabled: true,
        rules: [
          {
            on: '<expression v="1"><schedule cron="0 9 * * 1-5"/></expression>',
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: DOC, property: SUMMARY_PROP },
                value:
                  '<expression v="1"><template>Hello</template></expression>',
              },
            ],
          },
        ],
      }

      const { container } = render(AutomationFlowEditor, {
        props: {
          draft: initial,
          page: DOC,
          pageTitle: 'Launch plan',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange: vi.fn(),
          oncancel: vi.fn(),
        },
      })
      await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
      const valueMenu = screen.getByRole('dialog', { name: 'Add step' })
      await fireEvent.click(
        within(valueMenu).getByRole('button', { name: /Weather\.current/ }),
      )
      const pqCard = canvasNodesByCategory(container, 'plugin')[0]
      if (!pqCard) throw new Error('expected Plugin Query card')
      const pqId = pqCard.id
      const trigCard = canvasNodesByCategory(container, 'trigger')[0]
      const trigId = trigCard?.id
      if (!pqId || !trigId) throw new Error('expected pqId and trigId')

      await clickCanvasPort(container, trigId, 'out', 'out')
      await clickCanvasPort(container, pqId, 'in', 'gate')
      await clickCanvasNode(container, pqId)
      const pqInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      expect(
        within(pqInspector).getByRole('list', {
          name: 'When triggers and conditions',
        }),
      ).toBeInTheDocument()
      const tplCard = canvasNodesByCategory(container, 'value_source').find(
        (n) => n.displayTitle.includes('Hello'),
      )
      const tplId = tplCard?.id
      if (!tplCard || !tplId) throw new Error('expected Template card')
      await clickCanvasNode(container, tplId)
      const tplInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      await fireEvent.click(
        within(tplInspector).getByRole('button', { name: /Connect input/ }),
      )
      const picker = screen.getByRole('dialog', { name: 'Connect a value' })
      await fireEvent.click(
        within(picker).getByRole('option', { name: /\bStatus\b/ }),
      )
      await fireEvent.click(
        within(tplInspector).getByRole('button', { name: /^#status/ }),
      )
      expect(
        within(tplInspector).getByRole('button', { name: 'Remove #status' }),
      ).toBeInTheDocument()

      const tplAfterConnect = requireCanvasNode(container, tplId)
      const statusInPort = tplAfterConnect.inPorts.find(
        (p) => p.editable && p.label === 'status',
      )
      if (!statusInPort) throw new Error('expected editable status input port')
      const editPt = worldToClient(
        container,
        tplAfterConnect.x + 40,
        tplAfterConnect.y + statusInPort.offsetY,
      )
      const surface = getFlowSurface(container)
      await fireEvent.pointerDown(surface, {
        pointerId: 91,
        pointerType: 'mouse',
        button: 0,
        buttons: 1,
        clientX: editPt.x,
        clientY: editPt.y,
      })
      await fireEvent.pointerUp(surface, {
        pointerId: 91,
        pointerType: 'mouse',
        button: 0,
        buttons: 0,
        clientX: editPt.x,
        clientY: editPt.y,
      })
      const inlinePortName = screen.getByLabelText(/Input name for status/i)
      await fireEvent.input(inlinePortName, { target: { value: 'stage' } })
      await fireEvent.keyDown(inlinePortName, { key: 'Enter' })
      expect(
        within(tplInspector).getByRole('button', { name: 'Remove #stage' }),
      ).toBeInTheDocument()
      const statusNode = canvasNodesByCategory(container, 'value_source').find(
        (n) => n.id !== tplId && n.displayTitle.includes('Status'),
      )
      const statusId = statusNode?.id
      if (!statusId) throw new Error('expected spawned #Status value block')

      const edgeCountBefore = canvasEdges(container).length
      const undoBtn = screen.getByRole('button', { name: /^Undo/ })
      const wasUndoDisabled = undoBtn.hasAttribute('disabled')

      await clickCanvasPort(container, statusId, 'out', 'out')
      await clickCanvasPort(container, tplId, 'in', 'input:__add__')

      expect(canvasEdges(container)).toHaveLength(edgeCountBefore)
      expect(container.querySelector('.flow-wire-notice')).toBeNull()
      expect(undoBtn.hasAttribute('disabled')).toBe(wasUndoDisabled)
      await fireEvent.click(undoBtn)
      expect(
        within(tplInspector).getByRole('button', { name: 'Remove #status' }),
      ).toBeInTheDocument()
    } finally {
      pluginCatalogState.catalog = prevCatalog
    }
  })
  it('syncs nested Map List deep paths, breadcrumb trail, invalid-path fallback, and wired Update Object fields', async () => {
    const checklistBlock = '0190a000-0000-7000-8000-00000000c111'
    const baseValues = pageExpressionValues(null)
    const checklistKey = `list:${checklistBlock}`
    const extendedValues: typeof baseValues = {
      ...baseValues,
      variables: [
        ...baseValues.variables,
        {
          key: checklistKey,
          label: 'Local checklist',
          description: 'Checklist: Local checklist',
          path: [],
          name: 'Checklist: Local checklist',
          place: { block: checklistBlock },
          handle: {
            kind: 'list',
            block: checklistBlock,
            in_page: true,
            fields: {
              checked: { name: 'checked', type: 'boolean' },
              label: { name: 'label', type: 'string' },
            },
            source: {
              kind: 'checklist',
              label: 'Local checklist',
              block: checklistBlock,
              fields: { checked: 'checked', label: 'label' },
            },
          },
        },
      ],
      values: [
        ...baseValues.values,
        {
          node: 'value',
          attrs: { doc: DOC, block: checklistBlock },
          name: 'Checklist: Local checklist',
          path: [],
          type: 'checklist',
          key: checklistKey,
        },
      ],
    }
    vi.mocked(pageExpressionValues).mockReturnValue(extendedValues)

    try {
      const mapId = 'n5'
      const initial: RulesDraft = {
        id: 'auto-deep-path',
        name: 'Checklist deep map',
        enabled: true,
        rules: [
          {
            on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/></expression>`,
            if: [],
            actions: [],
          },
        ],
        flow: {
          v: 1,
          mode: 'rules',
          nodes: [
            {
              id: 'n1',
              kind: 'trigger',
              pos: { x: 40, y: 80 },
              data: {
                events: [
                  {
                    kind: 'value_change',
                    attrs: { doc: DOC, property: STATUS_PROP },
                    event: 'changed',
                  },
                ],
              },
            },
            {
              id: 'n2',
              kind: 'value_source',
              pos: { x: 40, y: 240 },
              data: {
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, block: checklistBlock },
                },
              },
            },
            {
              id: mapId,
              kind: 'map_list',
              pos: { x: 340, y: 240 },
              data: {
                list: { kind: 'empty' },
                itemName: 'entry',
                bodyNodeIds: ['n8'],
              },
            },
            {
              id: 'n6',
              kind: 'loop_start',
              pos: { x: 40, y: 80 },
              parentLoopId: mapId,
              data: {},
            },
            {
              id: 'n7',
              kind: 'loop_end',
              pos: { x: 640, y: 80 },
              parentLoopId: mapId,
              data: { result: { kind: 'empty' } },
            },
            {
              id: 'n8',
              kind: 'transform',
              pos: { x: 340, y: 80 },
              parentLoopId: mapId,
              data: {
                config: {
                  kind: 'object_transform',
                  source: null,
                  itemName: 'entry',
                  mode: 'merge',
                  fields: [
                    {
                      id: 'f1',
                      key: 'checked',
                      value: {
                        kind: 'literal',
                        valueType: 'boolean',
                        value: true,
                      },
                    },
                  ],
                },
              },
            },
          ],
          edges: [
            {
              id: 'e1',
              kind: 'data',
              fromNodeId: 'n2',
              fromPortId: 'out',
              toNodeId: mapId,
              toPortId: 'list',
            },
            {
              id: 'e2',
              kind: 'data',
              fromNodeId: 'n6',
              fromPortId: 'item',
              toNodeId: 'n8',
              toPortId: 'source',
            },
            {
              id: 'e3',
              kind: 'data',
              fromNodeId: 'n8',
              fromPortId: 'out',
              toNodeId: 'n7',
              toPortId: 'result',
            },
          ],
        },
      }

      const onmappathchange = vi.fn()
      const onbreadcrumbtrail = vi.fn()
      const { container, rerender } = render(AutomationFlowEditor, {
        props: {
          draft: initial,
          page: DOC,
          pageTitle: 'All features',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          mapPath: [mapId, 'missing-map'],
          onmappathchange,
          onbreadcrumbtrail,
          onsave: vi.fn(() => true),
          onchange: vi.fn(),
          oncancel: vi.fn(),
        },
      })

      expect(
        screen.getByRole('navigation', { name: 'Map scope' }),
      ).toBeInTheDocument()
      expect(onmappathchange).toHaveBeenCalledWith([mapId], { push: false })
      expect(onbreadcrumbtrail).toHaveBeenLastCalledWith('Checklist deep map', [
        { id: mapId, label: 'Map Local checklist' },
      ])
      const valueCards = canvasNodesByCategory(container, 'value_source')
      expect(
        valueCards.some((card) => card.displayTitle.includes('true')),
      ).toBe(true)
      requireCanvasNode(container, 'n8')
      await clickCanvasNode(container, 'n8')
      const updateInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      const disconnectChecked = within(updateInspector).getByRole('button', {
        name: /Disconnect .* from checked/i,
      })
      await fireEvent.click(disconnectChecked)
      await fireEvent.click(
        within(updateInspector).getByRole('button', { name: /Add field/i }),
      )
      expect(
        within(updateInspector).getByRole('button', {
          name: /Connect or create value/i,
        }),
      ).toBeInTheDocument()
      onmappathchange.mockClear()
      await rerender({
        draft: initial,
        page: DOC,
        pageTitle: 'All features',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        mapPath: [],
        onmappathchange,
        onbreadcrumbtrail,
        onsave: vi.fn(() => true),
        onchange: vi.fn(),
        oncancel: vi.fn(),
      })
      await waitFor(() => {
        expect(
          screen.queryByRole('navigation', { name: 'Map scope' }),
        ).toBeNull()
      })
      expect(onmappathchange).not.toHaveBeenCalled()
      expect(onbreadcrumbtrail).toHaveBeenLastCalledWith(
        'Checklist deep map',
        [],
      )
      await rerender({
        draft: initial,
        page: DOC,
        pageTitle: 'All features',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        mapPath: [mapId],
        onmappathchange,
        onbreadcrumbtrail,
        onsave: vi.fn(() => true),
        onchange: vi.fn(),
        oncancel: vi.fn(),
      })
      await waitFor(() => {
        expect(
          screen.getByRole('navigation', { name: 'Map scope' }),
        ).toBeInTheDocument()
      })
      expect(onmappathchange).not.toHaveBeenCalled()
      await fireEvent.click(
        within(screen.getByRole('navigation', { name: 'Map scope' })).getByRole(
          'button',
          { name: 'Checklist deep map' },
        ),
      )
      expect(onmappathchange).toHaveBeenCalledWith([], { push: true })
    } finally {
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })
  it('labels root-canvas If / Else predicate as Condition in the inspector and inherits upstream When when adding a condition to a gate (FR-AUTO-267)', async () => {
    const initial: RulesDraft = {
      id: 'editor-267',
      name: 'Root If/Else & Gate Causality',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [
            `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/> == &quot;Open&quot;</expression>`,
          ],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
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
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /If \/ Else/i },
      ),
    )
    const ifInspector = screen.getByRole('complementary', {
      name: /Inspector: If \/ Else/,
    })
    expect(ifInspector.textContent ?? '').toContain(
      'Wire a Condition or Logic Gate into the Condition port',
    )
    const setCard = canvasNodesByCategory(container, 'action')[0]
    const trigCard = canvasNodesByCategory(container, 'trigger')[0]
    if (!setCard || !trigCard) {
      throw new Error('expected trigger and set cards')
    }
    const boolEdge = canvasEdges(container).find(
      (e) =>
        e.kind === 'bool' && e.toId === setCard.id && e.toPortId === 'gate',
    )
    if (!boolEdge) throw new Error('expected bool wire into Set')
    await clickCanvasEdge(container, boolEdge.id)
    const plusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="bool"][data-to-node="${setCard.id}"][data-to-port="gate"]`,
    )
    if (!plusBtn) throw new Error('expected bool + button into Set')
    await fireEvent.click(plusBtn)
    await fireEvent.click(
      within(
        screen.getByRole('dialog', { name: 'Insert step on wire' }),
      ).getByRole('button', { name: /Match All \(AND\)/i }),
    )
    const gateInspector = screen.getByRole('complementary', {
      name: /Inspector: Match All \(AND\)/,
    })
    await fireEvent.click(
      within(gateInspector).getByRole('button', { name: /Add new condition/i }),
    )
    const condCards = canvasNodesByCategory(container, 'condition')
    expect(condCards).toHaveLength(2)
    for (const cc of condCards) {
      expect(
        canvasEdges(container).some((e) =>
          e.id.includes(`bool:${trigCard.id}:out->${cc.id}:gate`),
        ),
        `expected Trigger -> ${cc.id}:gate`,
      ).toBe(true)
    }
  })
  it('supports keyboard-only node editing: Enter moves focus into FlowInspector and Escape returns focus to the canvas card (FR-AUTO-270)', async () => {
    const initial: RulesDraft = {
      id: 'kbd-only-flow',
      name: 'Keyboard flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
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
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const trigCard = canvasNodesByCategory(container, 'trigger')[0]
    const actionCard = canvasNodesByCategory(container, 'action')[0]
    if (!trigCard || !actionCard)
      throw new Error('expected trigger and action cards')
    const surface = getFlowSurface(container)
    surface.focus()
    expect(document.activeElement).toBe(surface)
    await fireEvent.keyDown(surface, { key: 'ArrowRight' })
    expect(requireCanvasNode(container, actionCard.id).focused).toBe(true)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(inspector.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(surface)
    const activeControl = document.activeElement as HTMLElement
    await fireEvent.keyDown(activeControl, { key: 'Escape' })
    expect(document.activeElement).toBe(surface)
    expect(requireCanvasNode(container, actionCard.id).focused).toBe(true)
    expect(
      screen.getByRole('complementary', { name: /Inspector: Set #Summary/ }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(surface, { key: 'ArrowLeft' })
    expect(requireCanvasNode(container, actionCard.id).focused).toBe(false)
    const movedNode = canvasNodes(container).find((n) => n.focused)
    expect(movedNode).toBeDefined()
    expect(movedNode?.id).not.toBe(actionCard.id)
    await fireEvent.keyDown(surface, { key: 'Enter' })
    const nextInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(nextInspector.contains(document.activeElement)).toBe(true)
  })
  it('never fires onchange on untouched mount (existing or new), emits edited draft on change, and clears with null on undo-to-baseline and Save (FR-AUTO-035)', async () => {
    const existing: RulesDraft = {
      id: 'clean-existing',
      name: 'Clean existing',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Ready&quot;</expression>',
            },
          ],
        },
      ],
    }
    const onchangeExisting = vi.fn((_edited: RulesDraft | null) => {})
    const onsaveExisting = vi.fn(() => true)
    const view1 = render(AutomationFlowEditor, {
      props: {
        draft: existing,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: onsaveExisting,
        onchange: onchangeExisting,
        oncancel: vi.fn(),
      },
    })

    expect(onchangeExisting).not.toHaveBeenCalled()
    const nameInput = screen.getByRole('textbox', { name: 'Name' })
    await fireEvent.input(nameInput, {
      target: { value: 'Clean existing edited' },
    })
    expect(onchangeExisting).toHaveBeenCalled()
    expect(onchangeExisting.mock.calls.at(-1)?.[0]).not.toBeNull()

    await fireEvent.input(nameInput, { target: { value: 'Clean existing' } })
    expect(onchangeExisting.mock.calls.at(-1)?.[0]).toBeNull()
    await fireEvent.input(nameInput, { target: { value: 'Saved name' } })
    expect(onchangeExisting.mock.calls.at(-1)?.[0]?.name).toBe('Saved name')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveExisting).toHaveBeenCalledOnce()
    expect(onchangeExisting.mock.calls.at(-1)?.[0]).toBeNull()
    const callsAfterSave = onchangeExisting.mock.calls.length
    await view1.rerender({
      draft: { ...existing, name: 'Saved name' },
      page: DOC,
      pageTitle: 'Launch',
      canEdit: true,
      analyze: analyzeDraft,
      context: contextFor,
      onsave: onsaveExisting,
      onchange: onchangeExisting,
      oncancel: vi.fn(),
    })
    expect(onchangeExisting.mock.calls.length).toBe(callsAfterSave)
    view1.unmount()
    const onchangeNew = vi.fn((_edited: RulesDraft | null) => {})
    const view2 = render(AutomationFlowEditor, {
      props: {
        draft: newRulesDraft('brand-new'),
        page: DOC,
        pageTitle: 'Launch',
        creating: true,
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        onchange: onchangeNew,
        oncancel: vi.fn(),
      },
    })
    expect(onchangeNew).not.toHaveBeenCalled()
    view2.unmount()
  })
  it('renders Read Value and deduplicated Map/Filter List card labels, opens Filter List sub-canvas, and saves parallelism policy', async () => {
    let g = createEmptyFlowGraph('ui-followups', 'rules')
    g = { ...g, name: 'Filter & Concurrency' }
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: STATUS_PROP },
                  event: 'changed',
                },
              ],
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )
    const vExpenses = addNode(g, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!vExpenses) throw new Error('expected value_source')
    const mapRes = addNode(vExpenses.graph, 'map_list', {
      afterNodeId: 'n1',
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!mapRes) throw new Error('expected map_list')
    g = connectPorts(
      mapRes.graph,
      vExpenses.nodeId,
      'out',
      mapRes.nodeId,
      'list',
      MOCK_EXPRESSION_VALUES,
    )
    const mStart = findLoopStartNode(g, mapRes.nodeId)
    const mEnd = findLoopEndNode(g, mapRes.nodeId)
    if (!mStart || !mEnd) throw new Error('expected map anchors')

    const filterRes = addNode(g, 'filter_list', {
      afterNodeId: 'n1',
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!filterRes) throw new Error('expected filter_list')
    g = connectPorts(
      filterRes.graph,
      vExpenses.nodeId,
      'out',
      filterRes.nodeId,
      'list',
      MOCK_EXPRESSION_VALUES,
    )
    const fStart = findLoopStartNode(g, filterRes.nodeId)
    const fEnd = findLoopEndNode(g, filterRes.nodeId)
    if (!fStart || !fEnd) throw new Error('expected filter anchors')
    const fCond = addNode(g, 'condition', {
      parentLoopId: filterRes.nodeId,
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!fCond) throw new Error('expected condition')
    g = connectPorts(
      fCond.graph,
      fStart.id,
      `col_out:${COL_AMOUNT}`,
      fCond.nodeId,
      'left',
      MOCK_EXPRESSION_VALUES,
    )
    g = updateNode(
      g,
      fCond.nodeId,
      (n) =>
        n.kind === 'condition' && n.row.kind === 'compare'
          ? {
              ...n,
              row: {
                ...n.row,
                operator: 'gt',
                right: { kind: 'literal', valueType: 'float', value: 10 },
              },
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )
    g = connectPorts(
      g,
      fCond.nodeId,
      'out',
      fEnd.id,
      'keep',
      MOCK_EXPRESSION_VALUES,
    )
    const countAgg = addNode(g, 'column_aggregate', {
      transformConfig: { kind: 'column_aggregate', source: null, op: 'count' },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!countAgg) throw new Error('expected count aggregate')
    g = connectPorts(
      countAgg.graph,
      filterRes.nodeId,
      'out',
      countAgg.nodeId,
      'source',
      MOCK_EXPRESSION_VALUES,
    )
    const tpl = addNode(g, 'value_source', {
      value: {
        kind: 'template',
        segments: [
          { kind: 'text', text: 'Matching: ' },
          { kind: 'input', inputId: 'in_n' },
        ],
        inputs: [{ id: 'in_n', key: 'n' }],
      },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!tpl) throw new Error('expected template value_source')
    g = connectPorts(
      tpl.graph,
      countAgg.nodeId,
      'out',
      tpl.nodeId,
      'input:in_n',
      MOCK_EXPRESSION_VALUES,
    )
    const vSummaryWrite = addNode(g, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: SUMMARY_PROP } },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!vSummaryWrite) throw new Error('expected write ref')
    g = connectPorts(
      vSummaryWrite.graph,
      countAgg.nodeId,
      'then',
      vSummaryWrite.nodeId,
      'gate',
      MOCK_EXPRESSION_VALUES,
    )
    g = connectPorts(
      g,
      tpl.nodeId,
      'out',
      vSummaryWrite.nodeId,
      'set',
      MOCK_EXPRESSION_VALUES,
    )

    const vBlock = (blockId: string) =>
      `v_${DOC.replaceAll('-', '_')}_blk_${blockId.replaceAll('-', '_')}`
    const vCol = (colId: string) => `v_col_${colId.replaceAll('-', '_')}`
    const tableHandles = {
      ...HANDLES,
      [vBlock(TABLE_EXPENSES)]: {
        kind: 'list',
        block: TABLE_EXPENSES,
        in_page: true,
        fields: {
          amount: { name: 'Amount', type: 'float' },
          [vCol(COL_AMOUNT)]: { name: 'Amount', type: 'float' },
        },
      },
    }
    const tableLabels = {
      ...LABELS,
      [vBlock(TABLE_EXPENSES)]: 'Expenses',
      [vCol(COL_AMOUNT)]: 'Amount',
    }
    const analyzeWithTable = (draft: RulesDraft): AutomationReport => {
      const auto = automationFromRulesDraft(withTargetsOnly(draft))
      return JSON.parse(
        analyzeAutomation(
          JSON.stringify(auto),
          DOC,
          JSON.stringify(tableHandles),
          JSON.stringify(tableLabels),
        ),
      ) as AutomationReport
    }

    const initialDraft = compileFlowToRules(g, MOCK_EXPRESSION_VALUES)
    expect(analyzeWithTable(initialDraft).problems).toEqual([])
    const onsave = vi.fn((_d: RulesDraft) => true)
    const onchange = vi.fn((_d: RulesDraft | null) => {})
    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initialDraft,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeWithTable,
        context: contextFor,
        onsave,
        onchange,
        oncancel: vi.fn(),
      },
    })
    const readValCard = requireCanvasNode(container, vExpenses.nodeId)
    expect(readValCard.kindLabel).toBe('Read Value')
    const mapCard = requireCanvasNode(container, mapRes.nodeId)
    expect(mapCard.kindLabel).toBe('Map List')
    const mapTitle = mapCard.displayTitle
    expect(mapTitle).toContain('Expenses')
    expect(mapTitle).not.toMatch(/^Map\b/i)
    const filterCard = requireCanvasNode(container, filterRes.nodeId)
    expect(filterCard.kindLabel).toBe('Filter List')
    const filterTitle = filterCard.displayTitle
    expect(filterTitle).toContain('Expenses')
    expect(filterTitle).not.toMatch(/^Filter\b/i)
    await clickCanvasMapOpen(container, filterRes.nodeId)
    expect(container.querySelector('.flow-map-scope-back')).toBeNull()
    expect(
      container.querySelectorAll(
        '.flow-topbar button[aria-label^="Back"], .flow-map-scope-bar button[aria-label^="Back"]',
      ),
    ).toHaveLength(0)
    const scopeNav = screen.getByRole('navigation', { name: 'Map scope' })
    const parentCrumb = within(scopeNav).getByRole('button', {
      name: 'Filter & Concurrency',
    })
    expect(parentCrumb).toBeInTheDocument()
    const endCard = requireCanvasNode(container, fEnd.id)
    expect(endCard.kindLabel).toBe('Filter Output')
    expect(endCard.ports.some((p) => p.label === 'Keep')).toBe(true)
    expect(endCard.ports.some((p) => p.label === 'Discard')).toBe(true)
    await clickCanvasNode(container, fEnd.id)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Switch to Discard' }),
    )
    expect(
      screen.getByRole('button', { name: 'Switch to Keep' }),
    ).toBeInTheDocument()
    await fireEvent.click(parentCrumb)
    expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()
    expect(
      screen.queryByRole('button', { name: 'Back to the automations' }),
    ).toBeNull()
    const parallelismSelect = screen.getByRole('combobox', {
      name: 'Parallelism',
    }) as HTMLSelectElement
    expect(parallelismSelect.value).toBe('single')
    await fireEvent.change(parallelismSelect, {
      target: { value: 'abort_previous' },
    })
    expect(parallelismSelect.value).toBe('abort_previous')
    expect(onchange.mock.calls.at(-1)?.[0]?.concurrency).toBe('abort_previous')

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0]?.[0]
    expect(saved?.concurrency).toBe('abort_previous')
    const savedLet = saved?.rules[0]?.actions[0]
    expect(savedLet?.kind).toBe('let')
    if (savedLet?.kind === 'let') {
      expect(savedLet.value).toContain('.filter(|item| !(item.')
    }
    expect(saved?.rules[0]?.actions.at(-1)?.kind).toBe('set')
  })
  it('lets authors configure parameterized plugin triggers and browses plugin triggers/queries/commands under Trigger/Value/Action sections', async () => {
    const prevCatalog = pluginCatalogState.catalog
    const hcId = '0190f5c2-0000-7000-8000-000000000304'
    const slackId = '0190f5c2-0000-7000-8000-000000000305'
    pluginCatalogState.catalog = {
      plugins: [
        {
          id: hcId,
          name: 'Healthcheck Monitor',
          functions: [
            {
              name: 'check_now',
              wit_name: 'check-now',
              kind: 'query',
              about: 'Probe an endpoint immediately.',
              params: [{ name: 'target', type: { type: 'url' } }],
              returns: { type: 'boolean' },
            },
          ],
          triggers: [
            {
              name: 'health_changed',
              wit_name: 'health-changed',
              about: 'Emitted when an endpoint changes health status.',
              params: [
                {
                  name: 'target',
                  type: { type: 'url' },
                  about: 'Endpoint URL to monitor.',
                },
              ],
              payload: {
                type: 'record',
                fields: {
                  target: { type: 'url' },
                  healthy: { type: 'boolean' },
                },
              },
            },
          ],
        },
        {
          id: slackId,
          name: 'Slack',
          functions: [
            {
              name: 'post',
              wit_name: 'post',
              kind: 'command',
              about: 'Send a Slack notification.',
              params: [{ name: 'text', type: { type: 'string' } }],
              returns: { type: 'boolean' },
            },
          ],
          triggers: [],
        },
      ],
    }
    try {
      const g = createEmptyFlowGraph('hc-ui-editor', 'rules')
      const draft = compileFlowToRules(
        { ...g, name: 'Healthcheck Alert' },
        MOCK_EXPRESSION_VALUES,
      )
      const { container } = render(AutomationFlowEditor, {
        props: {
          draft,
          page: DOC,
          pageTitle: 'Launch',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(),
          onchange: vi.fn(),
          oncancel: vi.fn(),
        },
      })
      const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
      expect(
        within(blockBar).queryByRole('button', { name: 'Add Plugin' }),
      ).toBeNull()
      requireCanvasNode(container, 'n1')
      await clickCanvasNode(container, 'n1')
      const pluginTrigBtn = screen.getByRole('button', {
        name: /Plugin trigger/,
      })
      await fireEvent.click(pluginTrigBtn)

      const select = screen.getByRole('combobox', {
        name: 'Plugin trigger',
      }) as HTMLSelectElement
      expect(select.value).toBe('')
      const trigBefore = requireCanvasNode(container, 'n1')
      expect(
        trigBefore.errorCount > 0 ||
          trigBefore.errorRelated ||
          trigBefore.collision,
      ).toBe(false)

      await fireEvent.change(select, {
        target: { value: `${hcId}.health_changed` },
      })
      expect(select.value).toBe(`${hcId}.health_changed`)
      expect(
        screen.getByText('Emitted when an endpoint changes health status.'),
      ).toBeInTheDocument()
      expect(screen.getByText(/healthy/)).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: /Connect a value to target/i }),
      ).toBeInTheDocument()
      const trigAfter = requireCanvasNode(container, 'n1')
      expect(
        trigAfter.ports.some((p) => p.side === 'in' && p.id === 'arg:0'),
      ).toBe(true)
      expect(trigAfter.displayTitle).toContain(
        'Healthcheck Monitor.health_changed',
      )
      expect(trigAfter.kindLabel.toLowerCase()).toContain('trigger')
      expect(trigAfter.ports.some((p) => p.label.includes('target'))).toBe(true)
      await fireEvent.click(
        within(blockBar).getByRole('button', { name: 'Add Trigger' }),
      )
      const trigDialog = screen.getByRole('dialog', { name: 'Add step' })
      expect(
        within(trigDialog)
          .getAllByRole('group')
          .map((el) => el.getAttribute('aria-label')),
      ).toEqual(['Triggers', 'Healthcheck Monitor'])
      expect(
        within(trigDialog).getByRole('button', {
          name: /Healthcheck Monitor\.health_changed\(target\)/,
        }),
      ).toBeInTheDocument()
      await fireEvent.keyDown(document, { key: 'Escape' })
      await fireEvent.click(
        within(blockBar).getByRole('button', { name: 'Add Value' }),
      )
      const valDialog = screen.getByRole('dialog', { name: 'Add step' })
      expect(
        within(valDialog)
          .getAllByRole('group')
          .map((el) => el.getAttribute('aria-label')),
      ).toEqual(['Values', 'Healthcheck Monitor'])
      expect(
        within(valDialog).getByRole('button', {
          name: /Healthcheck Monitor\.check_now/,
        }),
      ).toBeInTheDocument()
      await fireEvent.keyDown(document, { key: 'Escape' })
      await fireEvent.click(
        within(blockBar).getByRole('button', { name: 'Add Action' }),
      )
      const actDialog = screen.getByRole('dialog', { name: 'Add step' })
      const actListbox = within(actDialog).getByRole('listbox')
      expect(
        within(actListbox)
          .getAllByRole('group')
          .map((el) => el.getAttribute('aria-label')),
      ).toEqual(['Write Page Value', 'Slack'])
      expect(
        within(actDialog).getByRole('option', { name: /Slack\.post/ }),
      ).toBeInTheDocument()
      await fireEvent.keyDown(document, { key: 'Escape' })
      pluginCatalogState.catalog = {
        plugins: pluginCatalogState.catalog.plugins.map((p) =>
          p.id === hcId ? { ...p, name: 'Uptime Watcher' } : p,
        ),
      }
      await waitFor(() => {
        expect(requireCanvasNode(container, 'n1').displayTitle).toContain(
          'Uptime Watcher.health_changed',
        )
      })
    } finally {
      pluginCatalogState.catalog = prevCatalog
    }
  })
  it('opens bottom Runs & Timeline dock from topbar last-run pill, resizes via keyboard, highlights taken path, syncs bidirectionally, and exits trace', async () => {
    let g = createEmptyFlowGraph('trace-editor-flow')
    g.name = 'Status pipeline'
    const trigId = Object.keys(g.nodes)[0]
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
                  attrs: { doc: DOC, property: STATUS_PROP },
                  event: 'changed',
                },
              ],
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )
    const cond = addNode(g, 'condition', {
      afterNodeId: trigId,
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!cond) throw new Error('expected condition')
    g = updateNode(
      cond.graph,
      cond.nodeId,
      (n) =>
        n.kind === 'condition'
          ? {
              ...n,
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: DOC, property: STATUS_PROP },
                },
              },
              operator: 'equals',
              right: { kind: 'literal', valueType: 'string', value: 'Ready' },
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )
    const setThen = addNode(g, 'set', {
      afterNodeId: cond.nodeId,
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!setThen) throw new Error('expected setThen')
    g = updateNode(
      setThen.graph,
      setThen.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: SUMMARY_PROP },
              value: { kind: 'literal', valueType: 'string', value: 'Shipped' },
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )
    const setElse = addNode(g, 'set', { values: MOCK_EXPRESSION_VALUES })
    if (!setElse) throw new Error('expected setElse')
    g = connectPorts(
      setElse.graph,
      cond.nodeId,
      'else',
      setElse.nodeId,
      'gate',
      MOCK_EXPRESSION_VALUES,
    )
    g = updateNode(
      g,
      setElse.nodeId,
      (n) =>
        n.kind === 'set'
          ? {
              ...n,
              target: { doc: DOC, property: SUMMARY_PROP },
              value: { kind: 'literal', valueType: 'string', value: 'Pending' },
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )

    const compiledDraft = compileFlowToRules(g, MOCK_EXPRESSION_VALUES)
    const latestRun: AutomationTrace = {
      v: 1,
      run_id: '01950000-0000-7000-8000-000000000101',
      automation_id: compiledDraft.id,
      origin: 'client',
      trigger_kind: 'change',
      status: 'failed',
      started_at: Date.now() - 10_000,
      duration_us: 3_500,
      error: 'property write failed',
      steps: [
        {
          index: 0,
          node_id: trigId,
          kind: 'trigger',
          label: 'Status changed',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 200,
          input: { Status: 'Ready' },
        },
        {
          index: 1,
          node_id: cond.nodeId,
          kind: 'condition',
          label: 'Status == "Ready"',
          status: 'ok',
          branch: 'then',
          started_offset_us: 200,
          duration_us: 800,
          input: { Status: 'Ready' },
          output: true,
        },
        {
          index: 2,
          node_id: setThen.nodeId,
          kind: 'set',
          label: 'Set Summary',
          status: 'error',
          started_offset_us: 1_000,
          duration_us: 2_500,
          input: { value: 'Shipped' },
          error: 'property write failed',
        },
      ],
    }
    const olderRun: AutomationTrace = {
      v: 1,
      run_id: '01950000-0000-7000-8000-000000000100',
      automation_id: compiledDraft.id,
      origin: 'server',
      trigger_kind: 'schedule',
      status: 'ran',
      started_at: Date.now() - 60_000,
      duration_us: 1_100,
      steps: [
        {
          index: 0,
          node_id: trigId,
          kind: 'trigger',
          label: 'Trigger',
          status: 'ok',
          started_offset_us: 0,
          duration_us: 100,
        },
        {
          index: 1,
          node_id: cond.nodeId,
          kind: 'condition',
          label: 'Status == "Ready"',
          status: 'ok',
          branch: 'else',
          started_offset_us: 100,
          duration_us: 400,
          output: false,
        },
        {
          index: 2,
          node_id: setElse.nodeId,
          kind: 'set',
          label: 'Set Summary (else)',
          status: 'ok',
          started_offset_us: 500,
          duration_us: 600,
          output: 'Pending',
        },
      ],
    }
    const traceSummary: AutomationTraceSummary = {
      automation_id: compiledDraft.id,
      last_run_at: latestRun.started_at,
      last_run_errored: true,
      last_status: 'failed',
      last_error: latestRun.error ?? null,
      traces: [latestRun, olderRun],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: compiledDraft,
        traceSummary,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    expect(container.querySelector('.flow-pill-lastrun')).toBeNull()
    const runsToggle = screen.getByRole('button', { name: /Runs & Timeline/i })
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/i }),
    ).toBeNull()
    expect(runsToggle.textContent).toContain('Failed')
    expect(runsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(runsToggle.querySelector('.flow-dock-chevron')).not.toBeNull()
    await fireEvent.click(runsToggle)
    expect(runsToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByRole('button', { name: 'Exit trace' })).toBeNull()

    const latestRunBtn = container.querySelector<HTMLElement>(
      `[data-run-id="${latestRun.run_id}"]`,
    )
    if (!latestRunBtn) throw new Error('expected latest failed run item')
    await fireEvent.click(latestRunBtn)

    const separator = screen.getByRole('separator', {
      name: 'Resize bottom panel',
    })
    expect(separator).toHaveAttribute('aria-valuenow', '280')
    await fireEvent.keyDown(separator, { key: 'ArrowUp' })
    expect(Number(separator.getAttribute('aria-valuenow'))).toBeGreaterThan(280)
    await fireEvent.keyDown(separator, { key: 'Home' })
    expect(separator).toHaveAttribute('aria-valuenow', '180')
    await fireEvent.keyDown(separator, { key: 'Enter' })
    expect(separator).toHaveAttribute('aria-valuenow', '280')
    const thenCard = requireCanvasNode(container, setThen.nodeId)
    const elseCard = requireCanvasNode(container, setElse.nodeId)
    requireCanvasNode(container, cond.nodeId)
    expect(thenCard.traceActive).toBe(true)
    expect(thenCard.traceVisited).toBe(true)
    expect(thenCard.traceStatus).toBe('error')
    expect(thenCard.traceFocused).toBe(true)
    expect(elseCard.traceActive).toBe(true)
    expect(elseCard.traceVisited).toBe(false)
    await clickCanvasNode(container, cond.nodeId)
    const condStepRow = container.querySelector('[data-step-index="1"]')
    expect(condStepRow).toHaveAttribute('aria-selected', 'true')
    expect(requireCanvasNode(container, cond.nodeId).traceFocused).toBe(true)
    expect(container.querySelector('.flow-inspector')).toBeNull()
    expect(container.querySelector('.flow-node-hover-tray')).toBeNull()
    const olderRunBtn = container.querySelector<HTMLElement>(
      `[data-run-id="${olderRun.run_id}"]`,
    )
    if (!olderRunBtn) throw new Error('expected older run item')
    await fireEvent.click(olderRunBtn)
    const elseAfter = requireCanvasNode(container, setElse.nodeId)
    const thenAfter = requireCanvasNode(container, setThen.nodeId)
    expect(elseAfter.traceVisited).toBe(true)
    expect(elseAfter.traceStatus).toBe('ok')
    expect(thenAfter.traceActive).toBe(true)
    expect(thenAfter.traceVisited).toBe(false)
    await fireEvent.click(screen.getByRole('button', { name: 'Exit trace' }))
    expect(requireCanvasNode(container, setElse.nodeId).traceVisited).toBe(
      false,
    )
    expect(requireCanvasNode(container, setElse.nodeId).traceActive).toBe(false)
    expect(requireCanvasNode(container, setThen.nodeId).traceActive).toBe(false)
    expect(container.querySelector('.flow-dock-collapse')).not.toHaveClass(
      'expanded',
    )
    expect(container.querySelector('.flow-pill-lastrun')).toBeNull()
  })
  it('opens nested Map List sub-canvas when selecting a nested trace step in Runs & Timeline', async () => {
    let g = createEmptyFlowGraph('auto-map-trace')
    g.name = 'Map Trace'
    const trigId = Object.keys(g.nodes)[0]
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
                  attrs: { doc: DOC, block: TABLE_EXPENSES },
                  event: 'changed',
                },
              ],
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )
    const vExpenses = addNode(g, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!vExpenses) throw new Error('expected value_source')
    const mapRes = addNode(vExpenses.graph, 'map_list', {
      afterNodeId: trigId,
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!mapRes) throw new Error('expected map_list')
    g = connectPorts(
      mapRes.graph,
      vExpenses.nodeId,
      'out',
      mapRes.nodeId,
      'list',
      MOCK_EXPRESSION_VALUES,
    )
    const mStart = findLoopStartNode(g, mapRes.nodeId)
    const mEnd = findLoopEndNode(g, mapRes.nodeId)
    if (!mStart || !mEnd) throw new Error('expected map anchors')
    const innerTx = addNode(g, 'math', {
      parentLoopId: mapRes.nodeId,
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!innerTx) throw new Error('expected inner transform')
    g = connectPorts(
      innerTx.graph,
      mStart.id,
      `col_out:${COL_AMOUNT}`,
      innerTx.nodeId,
      'left',
      MOCK_EXPRESSION_VALUES,
    )
    g = connectPorts(
      g,
      innerTx.nodeId,
      'out',
      mEnd.id,
      'result',
      MOCK_EXPRESSION_VALUES,
    )
    const draft = compileFlowToRules(g, MOCK_EXPRESSION_VALUES)
    const traceSummary: AutomationTraceSummary = {
      automation_id: draft.id,
      last_run_at: Date.now() - 2_000,
      last_run_errored: false,
      last_status: 'ran',
      last_error: null,
      traces: [
        {
          v: 1,
          run_id: 'run-map-1',
          automation_id: draft.id,
          origin: 'client',
          trigger_kind: 'change',
          status: 'ran',
          started_at: Date.now() - 2_000,
          duration_us: 1_500,
          steps: [
            {
              index: 0,
              node_id: trigId,
              kind: 'trigger',
              label: 'Expenses changed',
              status: 'ok',
              started_offset_us: 0,
              duration_us: 200,
            },
            {
              index: 1,
              node_id: innerTx.nodeId,
              kind: 'transform',
              label: 'Inner Math',
              status: 'ok',
              started_offset_us: 200,
              duration_us: 900,
              input: { Amount: 10 },
              output: 20,
            },
          ],
        },
      ],
    }

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft,
        traceSummary,
        page: DOC,
        pageTitle: 'Launch',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })
    await fireEvent.click(
      screen.getByRole('button', { name: /Runs & Timeline/i }),
    )
    const runItem = container.querySelector<HTMLElement>(
      '[data-run-id="run-map-1"]',
    )
    if (!runItem) throw new Error('expected map run item')
    await fireEvent.click(runItem)
    expect(canvasNode(container, innerTx.nodeId)).toBeUndefined()
    const nestedStepRow = container.querySelector<HTMLButtonElement>(
      '[data-step-index="1"]',
    )
    if (!nestedStepRow) throw new Error('expected nested step row')
    await fireEvent.click(nestedStepRow)
    const focusedInner = canvasNode(container, innerTx.nodeId)
    expect(focusedInner).toBeDefined()
    expect(focusedInner?.traceFocused).toBe(true)
  })
  it('lets authors select any 2nd+ command or query on a multi-function plugin before locking the card', async () => {
    const prevCatalog = pluginCatalogState.catalog
    const multiCatalog = {
      plugins: [
        {
          id: '0190f5c2-0000-7000-8000-000000000777',
          name: 'MultiTool',
          triggers: [],
          functions: [
            {
              name: 'first_query',
              wit_name: 'first-query',
              kind: 'query' as const,
              about: 'First query',
              params: [],
              returns: { type: 'string' as const },
            },
            {
              name: 'second_query',
              wit_name: 'second-query',
              kind: 'query' as const,
              about: 'Second query',
              params: [],
              returns: { type: 'string' as const },
            },
            {
              name: 'first_cmd',
              wit_name: 'first-cmd',
              kind: 'command' as const,
              about: 'First command',
              params: [],
              returns: { type: 'nothing' as const },
            },
            {
              name: 'second_cmd',
              wit_name: 'second-cmd',
              kind: 'command' as const,
              about: 'Second command',
              params: [],
              returns: { type: 'nothing' as const },
            },
          ],
        },
      ],
    }

    pluginCatalogState.catalog = multiCatalog
    try {
      let g = createEmptyFlowGraph('multi-plugin-fn', 'rules')
      const qStep = addNode(g, 'plugin_query', {
        transformConfig: {
          kind: 'plugin_query',
          pluginInstallationId: '',
          functionName: '',
          args: [],
        },
        values: MOCK_EXPRESSION_VALUES,
        catalog: multiCatalog,
      })
      if (!qStep) throw new Error('expected plugin_query node')
      const cStep = addNode(qStep.graph, 'call', {
        pluginInstallationId: '',
        functionName: '',
        values: MOCK_EXPRESSION_VALUES,
        catalog: multiCatalog,
      })
      if (!cStep) throw new Error('expected call node')
      g = updateNode(cStep.graph, cStep.nodeId, (n) =>
        n.kind === 'call'
          ? { ...n, pluginInstallationId: '', functionName: '', args: [] }
          : n,
      )

      const draft = compileFlowToRules(g, MOCK_EXPRESSION_VALUES)
      const { container } = render(AutomationFlowEditor, {
        props: {
          draft,
          page: DOC,
          pageTitle: 'Launch',
          canEdit: true,
          analyze: () => ({ analysis: null, problems: [], listing: '' }),
          context: contextFor,
          onsave: vi.fn(() => true),
          oncancel: vi.fn(),
        },
      })
      requireCanvasNode(container, qStep.nodeId)
      await clickCanvasNode(container, qStep.nodeId)
      await fireEvent.change(screen.getByRole('combobox', { name: 'Plugin' }), {
        target: { value: '0190f5c2-0000-7000-8000-000000000777' },
      })
      const querySelect = screen.getByRole('combobox', { name: 'Query' })
      expect(querySelect).toBeInTheDocument()
      await fireEvent.change(querySelect, { target: { value: 'second_query' } })
      expect(
        screen
          .getByRole('complementary')
          .querySelector('.flow-ref-summary')
          ?.textContent?.trim(),
      ).toBe('MultiTool.second_query')
      requireCanvasNode(container, cStep.nodeId)
      await clickCanvasNode(container, cStep.nodeId)
      await fireEvent.change(screen.getByRole('combobox', { name: 'Plugin' }), {
        target: { value: '0190f5c2-0000-7000-8000-000000000777' },
      })
      const cmdSelect = screen.getByRole('combobox', { name: 'Command' })
      expect(cmdSelect).toBeInTheDocument()
      await fireEvent.change(cmdSelect, { target: { value: 'second_cmd' } })
      expect(
        screen
          .getByRole('complementary')
          .querySelector('.flow-ref-summary')
          ?.textContent?.trim(),
      ).toBe('MultiTool.second_cmd')
    } finally {
      pluginCatalogState.catalog = prevCatalog
    }
  })
  it('displays inner Map List timing badges, visited wires, scope trace indicator, and bidirectional step selection while a trace is active', async () => {
    const TAGS_PROP = '77777777-7777-4777-8777-777777777777'
    const NORM_PROP = '88888888-8888-4888-8888-888888888888'
    const baseValues = MOCK_EXPRESSION_VALUES as unknown as ReturnType<
      typeof pageExpressionValues
    >
    const listValues: ReturnType<typeof pageExpressionValues> = {
      ...baseValues,
      variables: [
        ...baseValues.variables,
        {
          key: `prop:${TAGS_PROP}`,
          label: 'Tags',
          description: 'list of text',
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
          key: `prop:${NORM_PROP}`,
          label: 'Normalized tags',
          description: 'list of text',
          path: ['Properties'],
          name: 'Normalized tags',
          handle: {
            kind: 'property',
            name: 'Normalized tags',
            type: 'list',
            item_type: 'string',
            source: { kind: 'property', label: 'Normalized tags' },
          },
        },
      ],
      values: [
        ...baseValues.values,
        {
          node: 'value',
          key: `prop:${TAGS_PROP}`,
          name: 'Tags',
          path: ['Properties'],
          type: 'list',
          attrs: { doc: DOC, property: TAGS_PROP },
        },
        {
          node: 'value',
          key: `prop:${NORM_PROP}`,
          name: 'Normalized tags',
          path: ['Properties'],
          type: 'list',
          attrs: { doc: DOC, property: NORM_PROP },
        },
      ],
    }
    vi.mocked(pageExpressionValues).mockReturnValue(listValues)

    try {
      let g = createEmptyFlowGraph('inner-map-trace', 'rules')
      g.name = 'Normalize tags'
      g = updateNode(
        g,
        'n1',
        (n) =>
          n.kind === 'trigger'
            ? {
                ...n,
                events: [
                  {
                    kind: 'value_change',
                    attrs: { doc: DOC, property: TAGS_PROP },
                    event: 'changed',
                  },
                ],
              }
            : n,
        listValues,
      )
      const vTags = addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, property: TAGS_PROP } },
        values: listValues,
      })
      if (!vTags) throw new Error('expected vTags')
      const mapStep = addNode(vTags.graph, 'map_list', {
        afterNodeId: 'n1',
        values: listValues,
      })
      if (!mapStep) throw new Error('expected mapStep')
      g = connectPorts(
        mapStep.graph,
        vTags.nodeId,
        'out',
        mapStep.nodeId,
        'list',
        listValues,
      )
      const startNode = findLoopStartNode(g, mapStep.nodeId)
      const endNode = findLoopEndNode(g, mapStep.nodeId)
      if (!startNode || !endNode) throw new Error('expected loop anchors')
      const upper = addNode(g, 'string_op', {
        parentLoopId: mapStep.nodeId,
        transformConfig: {
          kind: 'string_op',
          op: 'upper',
          input: { kind: 'empty' },
        },
        values: listValues,
      })
      if (!upper) throw new Error('expected upper')
      g = connectPorts(
        upper.graph,
        startNode.id,
        'item',
        upper.nodeId,
        'input',
        listValues,
      )
      g = connectPorts(g, upper.nodeId, 'out', endNode.id, 'result', listValues)

      const draft = compileFlowToRules(g, listValues)
      const trace: AutomationTrace = {
        v: 1,
        run_id: 'run-inner-map-1',
        automation_id: draft.id,
        origin: 'server',
        trigger_kind: 'schedule',
        status: 'ran',
        started_at: 1_765_382_400_000,
        duration_us: 140,
        steps: [
          {
            index: 0,
            node_id: 'n1',
            kind: 'trigger',
            label: 'Schedule',
            status: 'ok',
            started_offset_us: 0,
            duration_us: 2,
          },
          {
            index: 1,
            node_id: vTags.nodeId,
            kind: 'read',
            label: 'Tags',
            status: 'ok',
            started_offset_us: 2,
            duration_us: 6,
            output: ['alpha', 'beta'],
          },
          {
            index: 2,
            node_id: mapStep.nodeId,
            kind: 'map_list',
            label: 'Map #Tags',
            status: 'ok',
            started_offset_us: 8,
            duration_us: 132,
            output: ['ALPHA', 'BETA'],
          },
          {
            index: 3,
            node_id: startNode.id,
            kind: 'read',
            label: 'Each item',
            status: 'ok',
            started_offset_us: 8,
            duration_us: 5,
            output: ['alpha', 'beta'],
          },
          {
            index: 4,
            node_id: upper.nodeId,
            kind: 'transform',
            label: 'Uppercase',
            status: 'ok',
            started_offset_us: 13,
            duration_us: 112,
            output: ['ALPHA', 'BETA'],
          },
          {
            index: 5,
            node_id: endNode.id,
            kind: 'transform',
            label: 'Mapped item',
            status: 'ok',
            started_offset_us: 125,
            duration_us: 15,
            output: ['ALPHA', 'BETA'],
          },
        ],
      }

      const traceSummary: AutomationTraceSummary = {
        automation_id: draft.id,
        last_run_at: trace.started_at,
        last_run_errored: false,
        last_status: 'ran',
        last_error: null,
        traces: [trace],
      }

      const { container, rerender } = render(AutomationFlowEditor, {
        props: {
          draft,
          page: DOC,
          pageTitle: 'Tags Page',
          canEdit: true,
          traceSummary,
          analyze: () => ({ analysis: null, problems: [], listing: '' }),
          context: contextFor,
          onsave: vi.fn(() => true),
          oncancel: vi.fn(),
        },
      })
      const runsToggle = screen.getByRole('button', {
        name: /Runs & Timeline/i,
      })
      await fireEvent.click(runsToggle)
      const runOption = within(
        screen.getByRole('listbox', { name: 'Recent runs' }),
      ).getByRole('option')
      await fireEvent.click(runOption)
      requireCanvasNode(container, mapStep.nodeId)
      await clickCanvasMapOpen(container, mapStep.nodeId)

      await waitFor(() => {
        expect(
          container.querySelector('.flow-map-scope-bar'),
        ).toBeInTheDocument()
      })
      expect(container.querySelector('.flow-inspector')).toBeNull()
      const scopeTracePill = container.querySelector('.flow-map-scope-trace')
      expect(scopeTracePill).not.toBeNull()
      expect(scopeTracePill).toHaveAttribute('data-tone', 'good')
      expect(scopeTracePill).toHaveTextContent('Ran · 132 µs')
      const upperCard = requireCanvasNode(container, upper.nodeId)
      expect(upperCard.traceVisited).toBe(true)
      expect(upperCard.traceStatus).toBe('ok')
      expect(upperCard.traceDurationUs).toBe(112)
      await clickCanvasNode(container, upper.nodeId)
      await waitFor(() => {
        const upperRow = container.querySelector<HTMLElement>(
          `[data-step-node-id="${upper.nodeId}"]`,
        )
        expect(upperRow).toHaveAttribute('aria-selected', 'true')
      })
      expect(
        screen.getByRole('region', { name: 'Step details' }),
      ).toHaveTextContent('ALPHA')
      await rerender({
        mapPath: [],
      })
      await waitFor(() => {
        expect(container.querySelector('.flow-map-scope-bar')).toBeNull()
      })
      expect(container.querySelector('.flow-inspector')).toBeNull()

      await rerender({
        mapPath: [mapStep.nodeId],
      })
      await waitFor(() => {
        expect(
          container.querySelector('.flow-map-scope-bar'),
        ).toBeInTheDocument()
      })
      expect(container.querySelector('.flow-inspector')).toBeNull()

      await fireEvent.click(screen.getByRole('button', { name: /Exit trace/i }))
      await waitFor(() => {
        expect(container.querySelector('.flow-map-scope-trace')).toBeNull()
      })
      expect(container.querySelector('.flow-inspector')).toBeNull()
      const errorAndSkippedTraces: AutomationTrace[] = [
        {
          v: 1,
          run_id: 'run-map-err',
          automation_id: 'auto-1',
          started_at: 1_797_063_065_000,
          origin: 'server',
          trigger_kind: 'schedule',
          status: 'failed',
          duration_us: 50,
          error: 'Division by zero',
          steps: [
            {
              index: 0,
              node_id: 'n1',
              kind: 'trigger',
              label: 'Schedule',
              status: 'ok',
              started_offset_us: 0,
              duration_us: 5,
            },
            {
              index: 1,
              node_id: mapStep.nodeId,
              kind: 'map_list',
              label: 'Map #Tags',
              status: 'error',
              started_offset_us: 5,
              duration_us: 45,
              error: 'Division by zero',
            },
          ],
        },
        {
          v: 1,
          run_id: 'run-map-skip',
          automation_id: 'auto-1',
          started_at: 1_797_063_064_000,
          origin: 'server',
          trigger_kind: 'schedule',
          status: 'ran',
          duration_us: 5,
          steps: [
            {
              index: 0,
              node_id: 'n1',
              kind: 'trigger',
              label: 'Schedule',
              status: 'ok',
              started_offset_us: 0,
              duration_us: 5,
            },
            {
              index: 1,
              node_id: mapStep.nodeId,
              kind: 'map_list',
              label: 'Map #Tags',
              status: 'skipped',
              started_offset_us: 5,
              duration_us: 0,
            },
          ],
        },
      ]
      await rerender({
        traceSummary: {
          ...traceSummary,
          traces: errorAndSkippedTraces,
        },
        mapPath: [mapStep.nodeId],
      })
      await fireEvent.click(
        screen.getByRole('button', { name: /Runs & Timeline/i }),
      )
      const options = within(
        screen.getByRole('listbox', { name: 'Recent runs' }),
      ).getAllByRole('option')
      await fireEvent.click(options[0])
      await waitFor(() => {
        const errPill = container.querySelector('.flow-map-scope-trace')
        expect(errPill).toHaveAttribute('data-tone', 'bad')
        expect(errPill).toHaveTextContent('Failed · 45 µs')
      })

      await fireEvent.click(options[1])
      await waitFor(() => {
        const skipPill = container.querySelector('.flow-map-scope-trace')
        expect(skipPill).toHaveAttribute('data-tone', 'neutral')
        expect(skipPill).toHaveTextContent('Skipped')
        expect(skipPill?.textContent).not.toContain('0 µs')
      })
    } finally {
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })
  it('renders Comments and Poll domain trigger selectors, payload schema, and append-only Comments write gate', async () => {
    const COMMENTS_ID = '66666666-6666-4666-8666-666666666666'
    const POLL_ID = '77777777-7777-4777-8777-777777777777'
    const baseValues = pageExpressionValues()
    const commentsHandle = {
      kind: 'list' as const,
      block: COMMENTS_ID,
      in_page: true,
      fields: {
        id: { name: '_comment_id', type: 'string' as const },
        author: { name: 'author', type: 'user' as const },
        body: { name: 'body', type: 'string' as const },
        created_at: { name: 'created_at', type: 'string' as const },
        edited_at: { name: 'edited_at', type: 'string' as const },
        resolved: { name: 'resolved', type: 'boolean' as const },
        reply_to: { name: 'reply_to', type: 'string' as const },
        likes: {
          name: 'likes',
          type: 'list' as const,
          item_type: 'user' as const,
        },
        dislikes: {
          name: 'dislikes',
          type: 'list' as const,
          item_type: 'user' as const,
        },
        like_count: { name: 'like_count', type: 'integer' as const },
        dislike_count: { name: 'dislike_count', type: 'integer' as const },
        reactions: { name: 'reactions', type: 'dict' as const },
        reaction_count: { name: 'reaction_count', type: 'integer' as const },
      },
      source: {
        kind: 'comments' as const,
        label: 'Discussion',
        block: COMMENTS_ID,
      },
    }
    const pollHandle = {
      kind: 'object' as const,
      fields: {
        question: { name: 'question', block: POLL_ID, type: 'string' as const },
        multiple: {
          name: 'multiple',
          block: POLL_ID,
          type: 'boolean' as const,
        },
        deadline: { name: 'deadline', block: POLL_ID, type: 'string' as const },
        closed: { name: 'closed', block: POLL_ID, type: 'boolean' as const },
        total_votes: {
          name: 'total_votes',
          block: POLL_ID,
          type: 'integer' as const,
        },
        voter_count: {
          name: 'voter_count',
          block: POLL_ID,
          type: 'integer' as const,
        },
        voters: {
          name: 'voters',
          block: POLL_ID,
          type: 'list' as const,
          item_type: 'user' as const,
        },
        options: {
          name: 'options',
          block: POLL_ID,
          type: 'list' as const,
          item_type: 'dict' as const,
        },
      },
      source: { kind: 'poll' as const, label: 'Lunch spot?', block: POLL_ID },
    }
    const pollClosedHandle = {
      kind: 'property' as const,
      name: 'closed',
      block: POLL_ID,
      type: 'boolean' as const,
      source: {
        kind: 'poll_field' as const,
        label: 'Lunch spot? › Closed',
        block: POLL_ID,
      },
    }
    const extendedValues: ExpressionValues = {
      values: [
        ...baseValues.values,
        {
          node: 'value',
          attrs: { doc: DOC, block: COMMENTS_ID },
          name: 'Comments: Discussion',
          path: [],
          type: 'comments',
          key: 'list:comments',
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: POLL_ID },
          name: 'Poll: Lunch spot?',
          path: [],
          type: 'poll',
          key: 'obj:poll',
        },
        {
          node: 'value',
          attrs: { doc: DOC, block: POLL_ID, field: 'closed' },
          name: 'Closed',
          path: ['Poll: Lunch spot?'],
          type: 'boolean',
          key: 'prop:poll-closed',
        },
      ],
      columns: baseValues.columns,
      variables: [
        ...baseValues.variables,
        {
          key: 'list:comments',
          label: 'Discussion',
          description: 'Comments',
          path: [],
          name: 'Comments: Discussion',
          place: { block: COMMENTS_ID },
          handle: commentsHandle,
        },
        {
          key: 'obj:poll',
          label: 'Lunch spot?',
          description: 'Poll',
          path: [],
          name: 'Poll: Lunch spot?',
          place: { block: POLL_ID },
          handle: pollHandle,
        },
        {
          key: 'prop:poll-closed',
          label: 'Lunch spot? › Closed',
          description: 'Poll field · boolean',
          path: ['Poll: Lunch spot?'],
          name: 'Closed',
          place: { block: POLL_ID, field: 'closed' },
          handle: pollClosedHandle,
        },
      ],
    }
    vi.mocked(pageExpressionValues).mockReturnValue(extendedValues)
    try {
      let g = createEmptyFlowGraph('auto-comments-poll', 'rules')
      g = updateNode(g, 'n1', (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: POLL_ID },
                  event: 'deadline',
                },
              ],
            }
          : n,
      )
      const commentsStep = addNode(g, 'value_source', {
        ref: { kind: 'page_value', attrs: { doc: DOC, block: COMMENTS_ID } },
        values: extendedValues,
      })
      if (!commentsStep) throw new Error('expected comments ref card')
      g = commentsStep.graph
      const draft = compileFlowToRules(g, extendedValues)

      const { container } = render(AutomationFlowEditor, {
        props: {
          draft,
          page: DOC,
          pageTitle: 'Launch plan',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange: vi.fn(),
          oncancel: vi.fn(),
        },
      })
      const trigCard = requireCanvasNode(container, 'n1')
      expect(trigCard.refSegments).toContainEqual({
        kind: 'ref',
        name: 'Lunch spot?',
      })
      expect(trigCard.displayTitle).toContain('#Poll: Lunch spot?')
      expect(trigCard.displayTitle).toContain('deadline reached')
      await clickCanvasNode(container, 'n1')
      const trigInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      const whenSelect = within(trigInspector).getByRole('combobox', {
        name: 'When',
      }) as HTMLSelectElement
      expect([...whenSelect.options].map((o) => o.value)).toEqual([
        'vote_added',
        'vote_removed',
        'closed',
        'deadline',
      ])
      expect(whenSelect.value).toBe('deadline')
      expect(whenSelect.getAttribute('aria-describedby')).toBeTruthy()
      expect(trigInspector.textContent ?? '').toMatch(
        /Runs once on the server/i,
      )
      expect(
        within(trigInspector).getByLabelText('Event payload output schema'),
      ).toBeInTheDocument()
      const commentsCard = requireCanvasNode(container, commentsStep.nodeId)
      expect(commentsCard.refSegments).toContainEqual({
        kind: 'ref',
        name: 'Discussion',
      })
      expect(commentsCard.displayTitle).toBe('#Comments: Discussion')
      await clickCanvasNode(container, commentsStep.nodeId)
      const commentsInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      expect(commentsInspector).toHaveTextContent('Add item')
      expect(commentsInspector).not.toHaveTextContent(
        'Not connected (read-only)',
      )
      await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
      const actionDialog = screen.getByRole('dialog', { name: 'Add step' })
      expect(actionDialog.textContent ?? '').toContain('Discussion')
      expect(actionDialog.textContent ?? '').toContain(
        'Poll: Lunch spot? › Closed',
      )
    } finally {
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })
  it('preserves "closed" inside poll names in FlowRefText and keeps stale poll event switchable when plugin call is wired', async () => {
    const baseValues = pageExpressionValues()
    const POLL_ID = '0190a000-0000-7000-8000-00000000b398'
    const pollHandle: AutomationHandle = {
      kind: 'object',
      fields: {
        question: { name: 'question', block: POLL_ID, type: 'string' },
        multiple: { name: 'multiple', block: POLL_ID, type: 'boolean' },
        deadline: { name: 'deadline', block: POLL_ID, type: 'string' },
        closed: { name: 'closed', block: POLL_ID, type: 'boolean' },
        total_votes: { name: 'total_votes', block: POLL_ID, type: 'integer' },
        voter_count: { name: 'voter_count', block: POLL_ID, type: 'integer' },
        voters: {
          name: 'voters',
          block: POLL_ID,
          type: 'list',
          item_type: 'user',
        },
        options: {
          name: 'options',
          block: POLL_ID,
          type: 'list',
          item_type: 'dict',
        },
      },
      source: {
        kind: 'poll',
        label: 'Poll: Keep office closed Friday?',
        block: POLL_ID,
      },
    }
    const extendedValues: ExpressionValues = {
      ...baseValues,
      values: [
        ...baseValues.values,
        {
          node: 'value',
          attrs: { doc: DOC, block: POLL_ID },
          name: 'Poll: Keep office closed Friday?',
          path: [],
          type: 'poll',
          key: 'prop:poll-closed-name',
        },
      ],
      variables: [
        ...baseValues.variables,
        {
          key: 'prop:poll-closed-name',
          label: 'Poll: Keep office closed Friday?',
          description: 'Poll block',
          path: [],
          name: 'Poll: Keep office closed Friday?',
          place: { block: POLL_ID },
          handle: pollHandle,
        },
      ],
    }
    const pluginCatalog: PluginCatalog = {
      plugins: [
        {
          id: '0190f5c2-0000-7000-8000-000000000599',
          name: 'Notifier',
          functions: [
            {
              name: 'send',
              wit_name: 'send',
              kind: 'command',
              about: 'Send alert',
              params: [{ name: 'text', type: { type: 'string' } }],
              returns: { type: 'nothing' },
              fields: {},
            },
          ],
          triggers: [],
        },
      ],
    }
    const prevCatalog = pluginCatalogState.catalog
    pluginCatalogState.catalog = pluginCatalog
    vi.mocked(pageExpressionValues).mockReturnValue(extendedValues)
    try {
      let g = createEmptyFlowGraph('auto-closed-name', 'rules')
      g = updateNode(g, 'n1', (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: POLL_ID },
                  event: 'deadline',
                },
              ],
            }
          : n,
      )
      const callStep = addNode(g, 'call', {
        pluginInstallationId: '0190f5c2-0000-7000-8000-000000000599',
        functionName: 'send',
        values: extendedValues,
        catalog: pluginCatalog,
      })
      if (!callStep) throw new Error('expected call node')
      g = connectPorts(
        callStep.graph,
        'n1',
        'out',
        callStep.nodeId,
        'gate',
        extendedValues,
        pluginCatalog,
      )
      g = updateNode(g, 'n1', (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, block: POLL_ID },
                  event: 'vote_added',
                },
              ],
            }
          : n,
      )
      const draft = compileFlowToRules(g, extendedValues)

      const { container } = render(AutomationFlowEditor, {
        props: {
          draft,
          page: DOC,
          pageTitle: 'Launch plan',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave: vi.fn(() => true),
          onchange: vi.fn(),
          oncancel: vi.fn(),
        },
      })

      const trigCard = requireCanvasNode(container, 'n1')
      expect(trigCard.refSegments).toContainEqual({
        kind: 'ref',
        name: 'Keep office closed Friday?',
      })
      expect(trigCard.displayTitle).toContain(
        '#Poll: Keep office closed Friday?',
      )
      expect(trigCard.displayTitle).toContain('vote added')

      await clickCanvasNode(container, 'n1')
      const trigInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      const whenSelect = within(trigInspector).getByRole('combobox', {
        name: 'When',
      }) as HTMLSelectElement
      expect(whenSelect.value).toBe('vote_added')
      expect([...whenSelect.options].map((o) => o.value)).toEqual([
        'vote_added',
        'deadline',
      ])
    } finally {
      pluginCatalogState.catalog = prevCatalog
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })

  it('decouples automation name typing from WASM analysis and shows Could not save when onsave refuses a valid flow', async () => {
    const initial: RulesDraft = {
      id: 'perf-name-and-refusal',
      name: 'Initial flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Updated&quot;</expression>',
            },
          ],
        },
      ],
    }
    const analyzeSpy = vi.fn((draft: RulesDraft) => analyzeDraft(draft))
    const onsave = vi.fn((_draft: RulesDraft) => false)
    const onchange = vi.fn()

    render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeSpy,
        context: contextFor,
        onsave,
        onchange,
        oncancel: vi.fn(),
      },
    })

    const callsAfterMount = analyzeSpy.mock.calls.length
    const nameInput = screen.getByLabelText('Name') as HTMLInputElement

    for (const nextName of [
      'R',
      'Re',
      'Ren',
      'Rena',
      'Renam',
      'Renamed flow',
    ]) {
      await fireEvent.input(nameInput, { target: { value: nextName } })
    }
    expect(analyzeSpy.mock.calls.length).toBe(callsAfterMount)
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    expect(onchange).toHaveBeenLastCalledWith(
      expect.objectContaining({ name: 'Renamed flow' }),
    )

    await fireEvent.blur(nameInput)
    expect(analyzeSpy.mock.calls.length).toBe(callsAfterMount)

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'Renamed flow' }),
    )
    expect(saveBtn).toHaveClass('save-error')
    expect(saveBtn.textContent ?? '').toContain('Could not save')
    expect(saveBtn.textContent ?? '').not.toContain('Fix 0 issues')
    expect(noticesState.announcement?.message).toBe(
      'Could not save this automation',
    )

    await fireEvent.input(nameInput, { target: { value: '   ' } })
    await fireEvent.click(saveBtn)
    expect(screen.getByText('Give it a name')).toBeInTheDocument()
  })

  it('surfaces Fix 1 issue and validation banner when multibyte automation name exceeds 200 UTF-8 bytes', async () => {
    const initial: RulesDraft = {
      id: 'utf8-name-limit',
      name: 'Valid name',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Updated&quot;</expression>',
            },
          ],
        },
      ],
    }
    const onsave = vi.fn((_draft: RulesDraft) => true)

    const { container } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave,
        oncancel: vi.fn(),
      },
    })

    const nameInput = screen.getByLabelText('Name') as HTMLInputElement
    await fireEvent.input(nameInput, { target: { value: 'é'.repeat(101) } })

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)

    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(saveBtn.textContent ?? '').toContain('Fix 1 issue')
    expect(saveBtn.textContent ?? '').not.toContain('Could not save')
    const banner = container.querySelector('.flow-global-issues')
    expect(banner).not.toBeNull()
    expect(banner?.textContent ?? '').toContain('200 bytes')
  })

  it('marks clean Save idle, confirms Cancel when dirty, and keeps Fix N issues visible until resolved', async () => {
    const initial: RulesDraft = {
      id: 'flow-cancel-fix',
      name: 'Clean flow',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: DOC, property: SUMMARY_PROP },
              value: '<expression v="1">&quot;Updated&quot;</expression>',
            },
          ],
        },
      ],
    }
    const oncancel = vi.fn()
    const onsave = vi.fn((_draft: RulesDraft) => true)

    vi.useFakeTimers()
    try {
      const rendered = render(AutomationFlowEditor, {
        props: {
          draft: initial,
          page: DOC,
          pageTitle: 'Launch plan',
          canEdit: true,
          analyze: analyzeDraft,
          context: contextFor,
          onsave,
          oncancel,
        },
      })

      const saveBtn = screen.getByRole('button', { name: 'Save automation' })
      expect(saveBtn).toHaveAttribute('data-clean', 'true')
      expect(saveBtn).toHaveClass('clean')

      const cancelBtn = screen.getByRole('button', { name: 'Cancel' })
      await fireEvent.click(cancelBtn)
      expect(oncancel).toHaveBeenCalledTimes(1)
      expect(dialogsState.confirmDialog).toBeNull()

      const nameInput = screen.getByLabelText('Name') as HTMLInputElement
      await fireEvent.input(nameInput, { target: { value: 'Edited flow' } })
      expect(saveBtn).not.toHaveAttribute('data-clean')
      expect(saveBtn).not.toHaveClass('clean')

      await fireEvent.click(cancelBtn)
      expect(oncancel).toHaveBeenCalledTimes(1)
      expect(dialogsState.confirmDialog?.title).toBe('Discard unsaved changes?')
      await dialogsState.confirmDialog?.action()
      dialogsState.confirmDialog = null
      expect(oncancel).toHaveBeenCalledTimes(2)

      await fireEvent.input(nameInput, { target: { value: '   ' } })
      await fireEvent.click(saveBtn)
      expect(saveBtn).toHaveClass('save-error')
      expect(saveBtn.textContent ?? '').toContain('Fix 1 issue')

      vi.advanceTimersByTime(3000)
      expect(saveBtn).toHaveClass('save-error')
      expect(saveBtn.textContent ?? '').toContain('Fix 1 issue')

      await fireEvent.input(nameInput, { target: { value: 'Fixed flow' } })
      await waitFor(() => {
        expect(saveBtn).not.toHaveClass('save-error')
        expect(saveBtn.textContent ?? '').toContain('Save')
      })

      rendered.unmount()
    } finally {
      dialogsState.confirmDialog = null
      vi.useRealTimers()
    }
  })

  it('enters Filter List sub-scope without auto-opening Inspector and keeps Undo scoped without teleporting', async () => {
    let g = createEmptyFlowGraph('flow-subscope-undo', 'rules')
    g = { ...g, name: 'Filter scope undo' }
    g = updateNode(
      g,
      'n1',
      (n) =>
        n.kind === 'trigger'
          ? {
              ...n,
              events: [
                {
                  kind: 'value_change',
                  attrs: { doc: DOC, property: STATUS_PROP },
                  event: 'changed',
                },
              ],
            }
          : n,
      MOCK_EXPRESSION_VALUES,
    )
    const vExpenses = addNode(g, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, block: TABLE_EXPENSES } },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!vExpenses) throw new Error('expected value_source')
    const filterRes = addNode(vExpenses.graph, 'filter_list', {
      afterNodeId: 'n1',
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!filterRes) throw new Error('expected filter_list')
    g = connectPorts(
      filterRes.graph,
      vExpenses.nodeId,
      'out',
      filterRes.nodeId,
      'list',
      MOCK_EXPRESSION_VALUES,
    )
    const countAgg = addNode(g, 'column_aggregate', {
      transformConfig: { kind: 'column_aggregate', source: null, op: 'count' },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!countAgg) throw new Error('expected count aggregate')
    g = connectPorts(
      countAgg.graph,
      filterRes.nodeId,
      'out',
      countAgg.nodeId,
      'source',
      MOCK_EXPRESSION_VALUES,
    )
    const setAct = addNode(g, 'value_source', {
      ref: { kind: 'page_value', attrs: { doc: DOC, property: SUMMARY_PROP } },
      values: MOCK_EXPRESSION_VALUES,
    })
    if (!setAct) throw new Error('expected write ref')
    g = connectPorts(
      setAct.graph,
      'n1',
      'then',
      setAct.nodeId,
      'gate',
      MOCK_EXPRESSION_VALUES,
    )
    g = connectPorts(
      g,
      countAgg.nodeId,
      'out',
      setAct.nodeId,
      'set',
      MOCK_EXPRESSION_VALUES,
    )
    const initial = compileFlowToRules(g, MOCK_EXPRESSION_VALUES)

    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: initial,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const filterCard = canvasMapNodes(container)[0]
    if (!filterCard) throw new Error('expected Filter List card')

    await clickCanvasMapOpen(container, filterCard.id)
    expect(
      screen.getByRole('navigation', { name: 'Map scope' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('complementary')).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    expect(screen.getByRole('complementary')).toBeInTheDocument()

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(
      screen.getByRole('navigation', { name: 'Map scope' }),
    ).toBeInTheDocument()
    expect(
      screen.queryByRole('complementary', { name: /Inspector: Filter List/i }),
    ).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    await fireEvent.click(
      within(screen.getByRole('navigation', { name: 'Map scope' })).getByRole(
        'button',
        { name: 'Filter scope undo' },
      ),
    )
    expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()

    unmount()
  })

  it('resets saveFeedback and triedSave when draft.id changes in place', async () => {
    const firstDraft: RulesDraft = {
      id: 'flow-id-a',
      name: '',
      enabled: true,
      rules: [],
    }
    const secondDraft: RulesDraft = {
      id: 'flow-id-b',
      name: 'Other flow',
      enabled: true,
      rules: [],
    }
    const { rerender, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: firstDraft,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        oncancel: vi.fn(),
      },
    })

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(saveBtn).toHaveClass('save-error')
    expect(saveBtn.textContent ?? '').toMatch(/Fix \d+ issues?/)

    await rerender({
      draft: secondDraft,
      page: DOC,
      pageTitle: 'Launch plan',
      canEdit: true,
      analyze: analyzeDraft,
      context: contextFor,
      onsave: vi.fn(() => true),
      oncancel: vi.fn(),
    })

    expect(saveBtn).not.toHaveClass('save-error')
    expect(saveBtn).toHaveAttribute('data-save-state', 'idle')
    expect(saveBtn.textContent?.trim()).toBe('Save')
    unmount()
  })

  it('skips recompiling and re-analyzing on drag, tidy, and position undo/redo while preserving dirty tracking and patched draft positions', async () => {
    const analyzeSpy = vi.fn(analyzeDraft)
    const onchange = vi.fn((_edited: RulesDraft | null) => {})
    const baseDraft: RulesDraft = {
      id: 'pos-only-perf',
      name: 'Position Perf Flow',
      enabled: true,
      rules: [
        {
          on: 'change(property(score))',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { property: 'summary' },
              value: '<expression>"ok"</expression>',
            },
          ],
        },
      ],
    }

    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: baseDraft,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeSpy,
        context: contextFor,
        onsave: vi.fn(() => true),
        onchange,
        oncancel: vi.fn(),
      },
    })

    const surface = getFlowSurface(container)
    const triggerCard = canvasNodesByCategory(container, 'trigger')[0]
    if (!triggerCard) {
      throw new Error('expected canvas surface and trigger card')
    }
    const triggerId = triggerCard.id
    const startPt = nodeCenterClient(container, triggerId)

    const initialAnalyzeCalls = analyzeSpy.mock.calls.length
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 41,
      pointerType: 'mouse',
      clientX: startPt.x,
      clientY: startPt.y,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 41,
      pointerType: 'mouse',
      clientX: startPt.x + 60,
      clientY: startPt.y + 40,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 41,
      pointerType: 'mouse',
      clientX: startPt.x + 120,
      clientY: startPt.y + 80,
    })

    expect(analyzeSpy.mock.calls.length).toBe(initialAnalyzeCalls)
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent.pointerUp(surface, {
      button: 0,
      buttons: 0,
      pointerId: 41,
      pointerType: 'mouse',
      clientX: startPt.x + 120,
      clientY: startPt.y + 80,
    })

    expect(analyzeSpy.mock.calls.length).toBe(initialAnalyzeCalls)
    expect(onchange).toHaveBeenCalledTimes(1)
    const afterDrag = onchange.mock.calls.at(-1)?.[0]
    expect(afterDrag?.flow?.nodes.find((n) => n.id === triggerId)?.pos).toEqual(
      { x: 160, y: 120 },
    )
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()

    await fireEvent.click(screen.getByRole('button', { name: 'Tidy layout' }))
    expect(analyzeSpy.mock.calls.length).toBe(initialAnalyzeCalls)

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(analyzeSpy.mock.calls.length).toBe(initialAnalyzeCalls)
    expect(onchange.mock.calls.at(-1)?.[0]).toBeNull()
    expect(screen.queryByText('Unsaved changes')).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: 'Redo' }))
    expect(analyzeSpy.mock.calls.length).toBe(initialAnalyzeCalls)
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()

    unmount()
  })

  it('commits undo history and fires onchange when window blur or lostpointercapture interrupts a node drag', async () => {
    const onchange = vi.fn((_edited: RulesDraft | null) => {})
    const baseDraft: RulesDraft = {
      id: 'drag-interrupt-regression',
      name: 'Drag Interrupt Flow',
      enabled: true,
      rules: [
        {
          on: 'change(property(score))',
          if: [],
          actions: [
            {
              kind: 'set',
              target: { property: 'summary' },
              value: '<expression>"ok"</expression>',
            },
          ],
        },
      ],
    }

    const { container, unmount } = render(AutomationFlowEditor, {
      props: {
        draft: baseDraft,
        page: DOC,
        pageTitle: 'Launch plan',
        canEdit: true,
        analyze: analyzeDraft,
        context: contextFor,
        onsave: vi.fn(() => true),
        onchange,
        oncancel: vi.fn(),
      },
    })

    const surface = getFlowSurface(container)
    const triggerCard = canvasNodesByCategory(container, 'trigger')[0]
    if (!triggerCard) {
      throw new Error('expected canvas surface and trigger card')
    }
    const triggerId = triggerCard.id
    const start1 = nodeCenterClient(container, triggerId)

    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 61,
      pointerType: 'mouse',
      clientX: start1.x,
      clientY: start1.y,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 61,
      pointerType: 'mouse',
      clientX: start1.x + 80,
      clientY: start1.y + 40,
    })
    expect(onchange).not.toHaveBeenCalled()

    window.dispatchEvent(new Event('blur'))
    await waitFor(() => expect(onchange).toHaveBeenCalledTimes(1))
    expect(
      onchange.mock.calls
        .at(-1)?.[0]
        ?.flow?.nodes.find((n) => n.id === triggerId)?.pos,
    ).toEqual({ x: 120, y: 80 })

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(onchange.mock.calls.at(-1)?.[0]).toBeNull()

    onchange.mockClear()
    const start2 = nodeCenterClient(container, triggerId)
    await fireEvent.pointerDown(surface, {
      button: 0,
      buttons: 1,
      pointerId: 62,
      pointerType: 'mouse',
      clientX: start2.x,
      clientY: start2.y,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 62,
      pointerType: 'mouse',
      clientX: start2.x + 100,
      clientY: start2.y + 60,
    })
    expect(onchange).not.toHaveBeenCalled()

    await fireEvent(
      surface,
      new PointerEvent('lostpointercapture', { pointerId: 62 }),
    )
    await waitFor(() => expect(onchange).toHaveBeenCalledTimes(1))
    expect(
      onchange.mock.calls
        .at(-1)?.[0]
        ?.flow?.nodes.find((n) => n.id === triggerId)?.pos,
    ).toEqual({ x: 140, y: 100 })

    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    expect(onchange.mock.calls.at(-1)?.[0]).toBeNull()

    unmount()
  })
})
