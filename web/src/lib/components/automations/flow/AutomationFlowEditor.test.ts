import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'

const DOC = '11111111-1111-4111-8111-111111111111'
const STATUS_PROP = '22222222-2222-4222-8222-222222222222'
const SUMMARY_PROP = '33333333-3333-4333-8333-333333333333'
const TABLE_EXPENSES = '44444444-4444-4444-8444-444444444444'
const COL_AMOUNT = '55555555-5555-4555-8555-555555555555'

const MOCK_EXPRESSION_VALUES = {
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
    pageExpressionValues: vi.fn(() => MOCK_EXPRESSION_VALUES),
    pageBlock: vi.fn(() => null),
  }
})

import { analyzeAutomation, initWasm } from '@/lib/api/wasm'
import { pageExpressionValues } from '@/lib/app/automationValues.svelte'
import { pageDocumentState } from '@/lib/app/pageDocument.svelte'
import { pluginCatalogState } from '@/lib/app/pluginCatalog.svelte'
import { presenceState } from '@/lib/app/presence.svelte'
import {
  FLOW_POINTER_FIELD,
  FLOW_SELECTION_FIELD,
  FLOW_VIEW_FIELD,
} from '@/lib/collab/awareness'
import type { AutomationReport, DslType } from '@/lib/models/automations'
import type { UserId } from '@/lib/models/ids'
import {
  automationFromRulesDraft,
  newRulesDraft,
  type RulesDraft,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/rulesDraft'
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
  // FR-AUTO-229, FR-AUTO-230, FR-AUTO-231, FR-AUTO-233, FR-AUTO-035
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
    const onchange = vi.fn((_edited: RulesDraft) => {})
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

    // Shows live Runs offline badge from WASM analysis
    expect(screen.getByText('Runs offline')).toBeInTheDocument()

    // Select the Set Value node -> opens Inspector with NO Available Data wall and NO If/Else toggle
    const actionCell = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!actionCell) throw new Error('expected Set Value cell')
    await fireEvent.click(actionCell)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(within(inspector).queryByText('Available Data')).toBeNull()
    expect(
      within(inspector).queryByRole('button', { name: 'If / Else value' }),
    ).toBeNull()

    // Jump to the wired Value block (`"Done"`), switch to Template mode, and insert #Status
    await fireEvent.click(
      within(inspector).getByRole('button', { name: /^"?Done"? text/ }),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.change(within(valInspector).getByLabelText('Kind'), {
      target: { value: 'template' },
    })
    const insertSelect = within(valInspector).getByLabelText(
      'Insert value into Text template',
    ) as HTMLSelectElement
    const statusOpt = [...insertSelect.options].find((o) =>
      o.textContent?.includes('#Status'),
    )
    if (!statusOpt)
      throw new Error('expected #Status option in template picker')
    await fireEvent.change(insertSelect, { target: { value: statusOpt.value } })
    expect(
      within(valInspector).getByRole('button', { name: 'Remove #Status' }),
    ).toBeInTheDocument()

    // Open collapsible Rhai & Diagnostics drawer (FR-AUTO-008, FR-AUTO-230)
    const drawerToggle = screen.getByRole('button', {
      name: /Rhai & Diagnostics/,
    })
    expect(drawerToggle).toHaveAttribute('aria-expanded', 'false')
    await fireEvent.click(drawerToggle)
    expect(drawerToggle).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Generated Rhai')).toBeInTheDocument()

    // Zero redundant Tidy buttons: strictly ONE Tidy button (in bottom Canvas Controls island)
    const tidyButtons = screen.getAllByRole('button', { name: 'Tidy layout' })
    expect(tidyButtons).toHaveLength(1)
    await fireEvent.click(tidyButtons[0])

    // Save compiles cleanly and passes the WASM-checked shape-2 RulesDraft with persisted `flow`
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

  // FR-AUTO-032, FR-AUTO-234
  it('shows a focusable validation summary when Save fails', async () => {
    const empty = newRulesDraft('flow-empty')
    const onsave = vi.fn(() => true)

    render(AutomationFlowEditor, {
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

    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Name: give it a name')
  })

  // FR-AUTO-195, FR-AUTO-196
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
    // FR-AUTO-244: rules mode omits the redundant `Flow` chip next to `Enabled`
    expect(screen.queryByText('Flow')).toBeNull()
    expect(screen.queryByText('Formula')).toBeNull()
  })

  // FR-AUTO-033, FR-AUTO-234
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

  // FR-AUTO-227, FR-AUTO-229, FR-AUTO-230, FR-AUTO-233: Stage 3 Column Aggregate
  // transform + scheduled Plugin Call structured parameter form.
  it('builds a Column Aggregate transform and a scheduled Plugin Call with typed params', async () => {
    pluginCatalogState.catalog = {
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
              params: [{ name: 'message', type: { type: 'string' } }],
              returns: { type: 'boolean' },
            },
          ],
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

    const onchange = vi.fn((_edited: RulesDraft) => {})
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

    // Add a Column Aggregate transform via bottom Block Add Bar `+ Transform`
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(palette).getByRole('button', { name: /Column Aggregate/ }),
    )

    // Wire Expenses into List via `Connect a value…` -> #Amount -> Sum
    const txInspector = screen.getByRole('complementary', {
      name: /Inspector: Data Transform/,
    })
    await fireEvent.click(
      within(txInspector).getByRole('button', { name: /Connect a value/ }),
    )
    const valueDialog = screen.getByRole('dialog', { name: 'Connect a value' })
    const expenseBtn = within(valueDialog)
      .getAllByRole('button', { name: /Expenses/ })
      .find((b) => b.getAttribute('aria-disabled') !== 'true')
    if (!expenseBtn) throw new Error('expected enabled Expenses option')
    await fireEvent.click(expenseBtn)
    const colSelect = within(txInspector).getByLabelText('Column / field')
    await fireEvent.change(colSelect, {
      target: { value: `col:${COL_AMOUNT}` },
    })
    expect(within(txInspector).getByLabelText('Operation')).toHaveValue('sum')

    // Add a Plugin Call step via `+ Plugin` and connect scheduled Trigger `When` -> Plugin Call `When`
    await fireEvent.click(screen.getByRole('button', { name: 'Add Plugin' }))
    const palette2 = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(palette2).getByRole('button', { name: /Plugin Call/ }),
    )
    const callCard = container.querySelector<HTMLElement>(
      '[data-category="plugin"]',
    )
    const trigOut = container.querySelector<HTMLButtonElement>(
      '[data-category="trigger"] .flow-port-out[data-port-id="out"]',
    )
    const callGate = callCard?.querySelector<HTMLButtonElement>(
      '.flow-port-in[data-port-id="gate"]',
    )
    if (!trigOut || !callGate)
      throw new Error('expected trigger out and call gate ports')
    await fireEvent.click(trigOut)
    await fireEvent.click(callGate)
    if (callCard) await fireEvent.click(callCard)

    const callInspector = screen.getByRole('complementary', {
      name: /Inspector: Plugin Call/,
    })
    expect(within(callInspector).getByLabelText('Plugin')).toHaveValue('slack')
    expect(within(callInspector).getByLabelText('Command')).toHaveValue('post')
    await fireEvent.input(within(callInspector).getByLabelText('message'), {
      target: { value: 'Daily total ready' },
    })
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

    // Switching Plugin Call to Expression mode seeds rawXml from the compiled call
    await fireEvent.click(
      within(callInspector).getByRole('button', {
        name: 'Expression (plugin call)',
      }),
    )
    const afterToggle = onchange.mock.calls.at(-1)?.[0]
    expect(afterToggle?.rules[0].actions[0]).toMatchObject({
      kind: 'call',
      as: 'posted',
    })
    if (afterToggle?.rules[0].actions[0]?.kind === 'call') {
      expect(afterToggle.rules[0].actions[0].value).toContain('slack.post(')
    }

    pluginCatalogState.catalog = null
  })

  // FR-AUTO-033: scheduled Trigger controls inside ScheduleField are disabled in read-only mode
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

    render(AutomationFlowEditor, {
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

    expect(
      screen.getByRole('combobox', { name: 'When 1: repeats' }),
    ).toBeDisabled()
    expect(screen.getByRole('button', { name: 'When 1: Mon' })).toBeDisabled()
    expect(screen.getByLabelText('When 1: at, time')).toBeDisabled()
  })

  // FR-AUTO-194, FR-AUTO-230, FR-AUTO-234: inspector tracks moved actions & rules,
  // SlotValueField seeds Expression mode, and Date format uses Go layout `2006-01-02`.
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

    const onchange = vi.fn((_edited: RulesDraft) => {})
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

    // Select first Set action (#Summary = "First") and move it later -> immutable ID stays selected!
    const actions = [
      ...container.querySelectorAll<HTMLElement>('[data-category="action"]'),
    ]
    const firstAction = actions.find((el) => el.textContent?.includes('First'))
    if (!firstAction) throw new Error('expected first Set Value cell')
    const firstId = firstAction.dataset.nodeId
    await fireEvent.click(firstAction)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(
      within(inspector).getByRole('button', { name: /^"?First"? text/ }),
    ).toBeInTheDocument()

    await fireEvent.click(
      within(inspector).getByRole('button', { name: 'Move step later' }),
    )
    expect(
      within(inspector).getByRole('button', { name: /^"?First"? text/ }),
    ).toBeInTheDocument()
    expect(
      container.querySelector(`[data-node-id="${firstId}"]`),
    ).toHaveAttribute('aria-selected', 'true')

    // Jump to the wired Value block and switch to Expr mode -> preserves compiled literal `"First"`
    await fireEvent.click(
      within(inspector).getByRole('button', { name: /^"?First"? text/ }),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    await fireEvent.change(within(valInspector).getByLabelText('Kind'), {
      target: { value: 'expr' },
    })
    const afterSlotToggle = onchange.mock.calls.at(-1)?.[0]
    const movedAct = afterSlotToggle?.rules[0].actions[1]
    expect(movedAct?.kind).toBe('set')
    if (movedAct?.kind === 'set') {
      expect(movedAct.value).toContain('&quot;First&quot;')
    }

    // Zero "Rule 1" / "Rule 2" / "Move rule" chrome rendered
    expect(container.textContent).not.toMatch(/Rule 1|Rule 2|Move rule/i)

    // Date transform format defaults to Go layout `2006-01-02`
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

  // FR-AUTO-235: Canvas-style awareness — local publishing, remote pointers/selections,
  // presence strip + Follow/Jump-to-view + auto-unfollow + cleanup on leave & read-only.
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

      const onchange = vi.fn((_edited: RulesDraft) => {})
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

      // Local selection & view are published immediately even in read-only mode (without mutating draft)
      expect(localState[FLOW_SELECTION_FIELD]).toEqual({
        automation: 'flow-aware',
        nodeIds: ['n1'],
      })
      expect(localState[FLOW_VIEW_FIELD]).toMatchObject({
        automation: 'flow-aware',
      })
      expect(onchange).not.toHaveBeenCalled()

      // Remote pointer & selection appear on the canvas
      expect(
        container.querySelector('[data-flow-pointer="Alice"]'),
      ).toBeInTheDocument()
      const actNode = container.querySelector<HTMLElement>(
        '[data-node-id="n2"]',
      )
      expect(actNode).toHaveClass('remote-selected')
      expect(
        actNode?.querySelector('[data-flow-remote-selection="Alice"]'),
      ).toBeInTheDocument()

      // Clicking a node updates local flowSelection
      if (!actNode) throw new Error('expected n2 action node')
      await fireEvent.click(actNode)
      expect(localState[FLOW_SELECTION_FIELD]).toEqual({
        automation: 'flow-aware',
        nodeIds: ['n2'],
      })

      // Pointer move publishes flowPointer, pointer leave clears it
      const surface = screen.getByRole('grid', {
        name: 'Automation flow canvas',
      })
      await fireEvent.pointerMove(surface, { clientX: 200, clientY: 140 })
      expect(localState[FLOW_POINTER_FIELD]).toMatchObject({
        automation: 'flow-aware',
      })
      await fireEvent.pointerLeave(surface)
      expect(localState[FLOW_POINTER_FIELD]).toBeUndefined()

      // Clicking Alice's avatar starts following & jumps viewport to her view (zoom 1.5 -> 150%)
      await fireEvent.click(
        screen.getByRole('button', { name: 'Follow Alice' }),
      )
      expect(screen.getByRole('status')).toHaveTextContent('Following Alice')
      expect(
        within(
          screen.getByRole('toolbar', { name: 'Canvas controls' }),
        ).getByText('150%'),
      ).toBeInTheDocument()

      // Collaborator zooming updates followed viewer synchronously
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

      // Manual pan/zoom cancels Follow automatically
      await fireEvent.wheel(surface, { deltaX: 30, deltaY: 0 })
      expect(screen.queryByText('Following Alice')).toBeNull()

      // Re-follow Alice, then Alice leaves -> Follow clears automatically
      await fireEvent.click(
        screen.getByRole('button', { name: 'Follow Alice' }),
      )
      expect(screen.getByRole('status')).toHaveTextContent('Following Alice')
      presenceState.flowViews = {}
      await vi.waitFor(() => {
        expect(screen.queryByText('Following Alice')).toBeNull()
      })

      // Two collaborators with the same display name and distinct user IDs both appear
      // and can be followed independently via awarenessMemberKey (FR-AUTO-235).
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

      // Unmounting clears all 3 local flow awareness fields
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

  // FR-AUTO-227: For-Each over a scalar column projection (`#Table.#Col`)
  // does not expose table row `itemFields` in the inspector, whereas iterating
  // the table itself (`#Table`) does.
  it('does not expose row item fields for a For-Each over a scalar column projection', async () => {
    const mockedValues = vi.mocked(pageExpressionValues)
    const projectionDraft: RulesDraft = {
      id: 'flow-col-proj',
      name: 'Column projection loop',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${DOC}" property="${STATUS_PROP}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'for_each',
              list: `<expression v="1"><value doc="${DOC}" block="${TABLE_EXPENSES}"/>.<column id="${COL_AMOUNT}"/></expression>`,
              item: 'amt',
              actions: [
                {
                  kind: 'set',
                  target: { doc: DOC, property: SUMMARY_PROP },
                  value: '<expression v="1">&quot;done&quot;</expression>',
                },
              ],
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
    const projInner = first.container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!projInner)
      throw new Error('expected inner action inside projection loop')
    await fireEvent.click(projInner)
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
                  target: { doc: DOC, property: SUMMARY_PROP },
                  value: '<expression v="1">&quot;done&quot;</expression>',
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
    const tableInner = second.container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!tableInner) throw new Error('expected inner action inside table loop')
    await fireEvent.click(tableInner)
    expect(mockedValues).toHaveBeenCalledWith(TABLE_EXPENSES)
    second.unmount()
  })

  // FR-AUTO-230, FR-AUTO-233: unconfigured empty Condition and Transform nodes stay
  // on the canvas across closing the inspector, selecting other nodes, and reactive draft updates.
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

    const onchange = vi.fn((_edited: RulesDraft) => {})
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

    // Add an empty Condition node via bottom Block Add Bar -> selected in Inspector
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const condCard = container.querySelector<HTMLElement>(
      '[data-category="condition"]',
    )
    expect(condCard).toBeInTheDocument()
    const condId = condCard?.dataset.nodeId
    expect(
      screen.getByRole('complementary', { name: /Inspector: Condition/ }),
    ).toBeInTheDocument()

    // Closing the inspector must NOT drop the unconfigured Condition node
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    expect(screen.queryByRole('complementary')).toBeNull()
    expect(
      container.querySelector(`[data-node-id="${condId}"]`),
    ).toBeInTheDocument()

    // Add an empty Column Aggregate Transform node via `+ Transform`, then close inspector -> both stay
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
        'button',
        { name: /Column Aggregate/ },
      ),
    )
    const txCard = container.querySelector<HTMLElement>(
      '[data-category="transform"]',
    )
    expect(txCard).toBeInTheDocument()
    const txId = txCard?.dataset.nodeId
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    expect(
      container.querySelector(`[data-node-id="${condId}"]`),
    ).toBeInTheDocument()
    expect(
      container.querySelector(`[data-node-id="${txId}"]`),
    ).toBeInTheDocument()

    // Selecting another node, echoing a draft prop with `if: []`, and tidying must keep both
    const triggerCell = container.querySelector<HTMLElement>(
      '[data-category="trigger"]',
    )
    const actionCell = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!triggerCell || !actionCell) throw new Error('expected trigger and set')
    await fireEvent.click(triggerCell)
    await fireEvent.click(actionCell)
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

    expect(
      container.querySelector(`[data-node-id="${condId}"]`),
    ).toBeInTheDocument()
    expect(
      container.querySelector(`[data-node-id="${txId}"]`),
    ).toBeInTheDocument()
  })

  // FR-AUTO-234 (DR-0076 v2): Calm new-automation onboarding — Trigger inspector
  // opens on mount with zero red error badges until Save is attempted.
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

    // Trigger inspector is open immediately on mount
    expect(
      screen.getByRole('complementary', { name: /Inspector: Trigger/ }),
    ).toBeInTheDocument()

    // Zero red error badges or .has-error cards; calm neutral status instead
    expect(container.querySelectorAll('.has-error').length).toBe(0)
    expect(container.querySelectorAll('.flow-status-badge.error').length).toBe(
      0,
    )
    expect(
      container.querySelector('.flow-status-badge.neutral'),
    ).toHaveTextContent('Pick a trigger to start')

    // Attempting Save reveals full validation summary & illuminates incomplete node errors
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(
      container.querySelectorAll('.has-error').length,
    ).toBeGreaterThanOrEqual(1)
  })

  // FR-AUTO-229, FR-AUTO-230, FR-AUTO-232, FR-AUTO-236: Value Source rebind,
  // atomic Conditions + AND/OR/NOT Logic Gate switcher, bidirectional string_op
  // wire splice, math clamp controls, and shared-trigger branch gating.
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

    // 1. Exclusive single-trigger branch omits Available Data drawer and exposes old(#Status) in Connect-a-Value!
    const setNode = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!setNode) throw new Error('expected Set Value card')
    const setId = setNode.dataset.nodeId ?? ''
    await fireEvent.click(setNode)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    const setValuePort = setNode.querySelector<HTMLButtonElement>(
      '.flow-port-in[data-port-id="value"]',
    )
    if (!setValuePort) throw new Error('expected Set Value input port')
    await fireEvent.click(setValuePort)
    const valuePicker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(valuePicker).getByRole('button', { name: /old\(#Status\)/ }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })

    // 2. Far-left Value Source card for #Status is materialized; rebinding preserves ID, pos, and wires!
    const valueCard = [
      ...container.querySelectorAll<HTMLElement>(
        '[data-category="value_source"]',
      ),
    ].find((el) => el.textContent?.includes('#Status'))
    if (!valueCard) throw new Error('expected #Status Value Source card')
    const valId = valueCard.dataset.nodeId ?? ''
    const valLeftBefore = valueCard.style.left
    const valTopBefore = valueCard.style.top
    await fireEvent.click(valueCard)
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
    const reboundCard = container.querySelector<HTMLElement>(
      `[data-node-id="${valId}"]`,
    )
    expect(reboundCard).not.toBeNull()
    expect(reboundCard?.style.left).toBe(valLeftBefore)
    expect(reboundCard?.style.top).toBe(valTopBefore)
    // Rebind back to #Status for the rest of the test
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

    // 3. Bidirectional '+' wire splice on [#Status] -> [Set #Summary] offers Trim/Lowercase/Uppercase and excludes is_empty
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

    // 4. Add two atomic Conditions via bottom Block Add Bar (NO Available Data drawer on Condition inspector!)
    //    Connect via keyboard `Connect a value…`, add explicit Logic Gate, wire & switch to OR!
    const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    const cond1Card = container.querySelector<HTMLElement>(
      '[data-category="condition"]',
    )
    if (!cond1Card?.dataset.nodeId) throw new Error('expected condition 1')
    const cond1Id = cond1Card.dataset.nodeId
    const condInspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    expect(
      within(condInspector).queryByRole('button', { name: 'Match All (AND)' }),
    ).toBeNull()
    expect(within(condInspector).queryByText('Available Data')).toBeNull()
    await fireEvent.click(
      within(condInspector).getByRole('button', { name: 'Connect a value' }),
    )
    const picker1 = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker1).getByRole('button', {
        name: /#Status text Triggered value/,
      }),
    )
    await fireEvent.input(
      within(condInspector).getByRole('textbox', { name: 'Compare to' }),
      { target: { value: 'Ready' } },
    )

    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Condition' }),
    )
    const condCards = [
      ...container.querySelectorAll<HTMLElement>('[data-category="condition"]'),
    ]
    const cond2Id =
      condCards.find((c) => c.dataset.nodeId !== cond1Id)?.dataset.nodeId ?? ''
    const cond2Inspector = screen.getByRole('complementary', {
      name: /Inspector: Condition/,
    })
    await fireEvent.click(
      within(cond2Inspector).getByRole('button', { name: 'Connect a value' }),
    )
    const picker2 = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker2).getByRole('button', { name: /#Summary/ }),
    )
    await fireEvent.change(within(cond2Inspector).getByLabelText('Operator'), {
      target: { value: 'is_set' },
    })

    // Graph-First: explicitly add AND/OR Logic Gate, wire cond1 + cond2 -> gate -> Set.gate, switch to OR
    await fireEvent.click(
      within(blockBar).getByRole('button', {
        name: 'Add Logic Gate (AND / OR)',
      }),
    )
    const gateCard = container.querySelector<HTMLElement>(
      '[data-category="logic_gate"]',
    )
    if (!gateCard?.dataset.nodeId) throw new Error('expected Logic Gate card')
    const gateId = gateCard.dataset.nodeId

    const clickPort = async (nid: string, side: 'in' | 'out', pid: string) => {
      const btn = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${nid}"][data-port-side="${side}"][data-port-id="${pid}"]`,
      )
      if (!btn) throw new Error(`missing port ${nid}:${side}:${pid}`)
      await fireEvent.click(btn)
    }
    await clickPort(cond1Id, 'out', 'out')
    await clickPort(gateId, 'in', 'in:0')
    await clickPort(cond2Id, 'out', 'out')
    await clickPort(gateId, 'in', 'in:1')
    await clickPort(gateId, 'out', 'out')
    await clickPort(setId, 'in', 'gate')

    await fireEvent.click(gateCard)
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

    // 5. Save compiles cleanly with real WASM (0 errors!)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0] as RulesDraft
    expect(saved.rules[0].if[0]).toContain('||')
    expect(saved.rules[0].actions[0].kind).toBe('set')
    if (saved.rules[0].actions[0].kind === 'set') {
      expect(saved.rules[0].actions[0].value).toContain('.trim()')
    }

    // 6. Add a converging trigger on the same branch -> shared-trigger info note shown & old(#Status) hidden!
    const triggerCard = container.querySelector<HTMLElement>(
      '[data-category="trigger"]',
    )
    if (!triggerCard) throw new Error('expected trigger card')
    await fireEvent.click(triggerCard)
    await fireEvent.click(
      screen.getByRole('button', { name: /Add converging trigger/i }),
    )
    expect(screen.getByText(/Shared trigger branch:/i)).toBeInTheDocument()
    await fireEvent.click(setNode)
    const sharedSetInspector = screen.getByRole('complementary', {
      name: /Inspector: Set Value/,
    })
    expect(
      within(sharedSetInspector).queryByRole('button', {
        name: /Insert old\(#Status\)/,
      }),
    ).toBeNull()

    // 7. Add Math transform and pick clamp -> Minimum & Maximum controls appear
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
    expect(within(mathInspector).getByLabelText('Minimum')).toBeInTheDocument()
    expect(within(mathInspector).getByLabelText('Maximum')).toBeInTheDocument()

    // 8. Clicking + Value twice from Block Add Bar creates two distinct Value blocks
    const valueCountBefore = container.querySelectorAll(
      '[data-category="value_source"]',
    ).length
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    await fireEvent.click(
      within(blockBar).getByRole('button', { name: 'Add Value' }),
    )
    expect(
      container.querySelectorAll('[data-category="value_source"]').length,
    ).toBe(valueCountBefore + 2)
  })

  // DR-0073, DR-0077: First-class Plugin Query (with record field selector + fn.about) + Plugin Call
  it('builds a first-class Plugin Query with record field extraction and wires it into a scheduled flow', async () => {
    pluginCatalogState.catalog = {
      plugins: [
        {
          alias: 'weather',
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

      const onchange = vi.fn((_edited: RulesDraft) => {})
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

      // Open `+ Plugin` (8) on bottom Block Add Bar -> pick Plugin Query
      const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
      await fireEvent.click(
        within(blockBar).getByRole('button', { name: 'Add Plugin' }),
      )
      const pal = screen.getByRole('dialog', { name: 'Add step' })
      await fireEvent.click(
        within(pal).getByRole('button', { name: /Plugin Query/ }),
      )

      const pqInspector = screen.getByRole('complementary', {
        name: /Inspector: weather\.current/,
      })
      expect(
        within(pqInspector).getByText('Look up current weather for a city'),
      ).toBeInTheDocument()
      await fireEvent.input(
        within(pqInspector).getByRole('textbox', { name: /city/ }),
        {
          target: { value: 'Lisbon' },
        },
      )
      await fireEvent.change(
        within(pqInspector).getByLabelText('Field (optional)'),
        {
          target: { value: 'summary' },
        },
      )
      expect(
        within(pqInspector).getByText('Short sky description'),
      ).toBeInTheDocument()
      expect(within(pqInspector).getByText('returns text')).toBeInTheDocument()

      // Wire Plugin Query output -> Set #Summary.value
      const pqCard = container.querySelector<HTMLElement>(
        '[data-category="plugin"]',
      )
      const setCard = container.querySelector<HTMLElement>(
        '[data-category="action"]',
      )
      if (!pqCard?.dataset.nodeId || !setCard?.dataset.nodeId) {
        throw new Error('expected plugin query and set cards')
      }
      const pqOut = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${pqCard.dataset.nodeId}"][data-port-side="out"][data-port-id="out"]`,
      )
      const setVal = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${setCard.dataset.nodeId}"][data-port-side="in"][data-port-id="value"]`,
      )
      if (!pqOut || !setVal)
        throw new Error('expected pq out and set value ports')
      await fireEvent.click(pqOut)
      await fireEvent.click(setVal)

      // Compiled action contains weather.current("Lisbon").summary!
      const latest = onchange.mock.calls.at(-1)?.[0]
      expect(latest?.rules[0].actions[0]?.kind).toBe('set')
      if (latest?.rules[0].actions[0]?.kind === 'set') {
        expect(latest.rules[0].actions[0].value).toContain(
          'weather.current(&quot;Lisbon&quot;).summary',
        )
      }
    } finally {
      pluginCatalogState.catalog = null
    }
  })

  // FR-AUTO-234: Save button shows crisp Saved / Fix N issues feedback while keeping
  // accessible name stable, wire data-shape tooltip is hover-only, and hovering a
  // specific error highlights its exact blocks and arrows in red.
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

    // 1. Wire data-shape tooltip MUST NOT appear at rest (even when a card is selected!)
    const setCard = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!setCard) throw new Error('expected Set Value card')
    await fireEvent.click(setCard)
    expect(container.querySelectorAll('.flow-edge-type-tooltip')).toHaveLength(
      0,
    )

    // Hovering a data wire reveals its elevated data-shape tooltip, and leaving hides it!
    const dataHit = container.querySelector<SVGPathElement>(
      'path.flow-edge-hit[data-edge-hit-id^="data:"]',
    )
    if (!dataHit?.parentElement) throw new Error('expected data edge group')
    await fireEvent.pointerEnter(dataHit.parentElement, {
      pointerType: 'mouse',
    })
    expect(
      container.querySelectorAll('.flow-edge-type-tooltip').length,
    ).toBeGreaterThan(0)
    await fireEvent.pointerLeave(dataHit.parentElement, {
      pointerType: 'mouse',
    })

    // 2. Clicking Save shows "Saved" visual feedback while preserving aria-label="Save automation"
    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).toHaveBeenCalledOnce()
    expect(saveBtn).toHaveClass('saved')
    expect(saveBtn.textContent).toContain('Saved')

    // Editing resets the Save button back to "Save automation"
    await fireEvent.input(screen.getByLabelText('Name'), {
      target: { value: 'Feedback flow edited' },
    })
    expect(saveBtn).not.toHaveClass('saved')
    expect(saveBtn.textContent).toContain('Save automation')
    unmount()

    // 3. Specific error hover highlights the offending block AND arrow with `.has-error` & `.error-focused`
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

    // Offending data wire (`#Status -> Set #Score:value`) turns red (`has-error`)!
    expect(
      errContainer.querySelectorAll('path.flow-edge-path.has-error').length,
    ).toBeGreaterThan(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    const errSaveBtn = screen.getByRole('button', { name: 'Save automation' })
    expect(errSaveBtn).toHaveClass('save-error')
    expect(errSaveBtn.textContent).toMatch(/Fix \d+ issue/)

    // Hovering the specific error button in the validation banner focuses its block & wire!
    const bannerBtn = within(screen.getByRole('alert')).getAllByRole(
      'button',
    )[0]
    await fireEvent.pointerEnter(bannerBtn)
    expect(
      errContainer.querySelectorAll('.flow-node.error-focused').length,
    ).toBeGreaterThan(0)
    expect(
      errContainer.querySelectorAll('path.flow-edge-path.error-focused').length,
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

      // 1. Canvas cards render #Checklist: Checklist 1 as inline reference chips and compact `checklist` badges
      const chips = container.querySelectorAll<HTMLElement>(
        '.flow-ref-chip[data-ref-kind="checklist"]',
      )
      expect(chips.length).toBeGreaterThanOrEqual(2)
      expect(
        [...chips].every((c) => c.textContent?.includes('Checklist 1')),
      ).toBe(true)

      const badges = [
        ...container.querySelectorAll<HTMLElement>(
          '.flow-node .flow-type-badge',
        ),
      ]
      expect(badges.some((b) => b.textContent?.trim() === 'checklist')).toBe(
        true,
      )
      expect(badges.some((b) => b.textContent?.includes('[]{ checked:'))).toBe(
        false,
      )
      expect(
        badges.some(
          (b) =>
            b.getAttribute('title') ===
            'Type: []{ checked: boolean, label: text }',
        ),
      ).toBe(true)

      // 2. Inspector panels are simplified (Kind <select>, no Outgoing Wires wall)
      const checklistCard = [
        ...container.querySelectorAll<HTMLElement>(
          '.flow-node[data-category="value_source"]',
        ),
      ].find((el) => el.textContent?.includes('Checklist 1'))
      if (!checklistCard) throw new Error('expected checklist value card')
      await fireEvent.click(checklistCard)
      const valInspector = screen.getByRole('complementary', {
        name: /Inspector: #Checklist: Checklist 1/,
      })
      expect(within(valInspector).getByLabelText('Kind')).toHaveValue('ref')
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

      // 3. Save button turns green "Saved", survives a post-save prop refresh, and reverts after 2000ms
      const saveBtn = screen.getByRole('button', { name: 'Save automation' })
      await fireEvent.click(saveBtn)
      expect(onsave).toHaveBeenCalledOnce()
      expect(saveBtn).toHaveClass('saved')
      expect(saveBtn.textContent).toContain('Saved')

      // Simulate CRDT refreshSnapshot() updating props with equivalent content right after save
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
      expect(saveBtn).toHaveClass('saved')
      expect(saveBtn.textContent).toContain('Saved')

      await vi.advanceTimersByTimeAsync(1900)
      expect(saveBtn).toHaveClass('saved')

      await vi.advanceTimersByTimeAsync(200)
      expect(saveBtn).not.toHaveClass('saved')
      expect(saveBtn.textContent).toContain('Save automation')
    } finally {
      vi.useRealTimers()
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })
})
