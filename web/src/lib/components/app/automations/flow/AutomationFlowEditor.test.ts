import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/svelte'
import { beforeAll, describe, expect, it, vi } from 'vitest'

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
    await importOriginal<typeof import('@/lib/app/plugins/pluginCatalog.svelte')>()
  return { ...actual, refreshPluginCatalog: vi.fn(async () => {}) }
})

vi.mock('@/lib/app/automations/automationValues', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@/lib/app/automations/automationValues')>()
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
import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
import { presenceState } from '@/lib/app/page/presence'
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
import type { UserId } from '@/lib/models/ids'
import {
  automationFromRulesDraft,
  newRulesDraft,
  type RulesDraft,
  untargeted,
  withTargetsOnly,
} from '@/lib/models/automations/rulesDraft'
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

    // Shows concise neutral Offline badge with device tooltip and keeps inspector closed on load (FR-AUTO-292)
    const offlinePill = screen.getByText('Offline').closest('.flow-pill-offline')
    expect(offlinePill).not.toBeNull()
    expect(offlinePill?.getAttribute('title')).toMatch(/device/i)
    expect(container.querySelector('.flow-inspector')).toBeNull()

    // Select the `#Summary` write-gate reference block -> opens Inspector with NO Available Data wall and NO If/Else toggle
    const actionCell = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!actionCell) throw new Error('expected Set #Summary cell')
    await fireEvent.click(actionCell)
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(within(inspector).queryByText('Available Data')).toBeNull()
    expect(
      within(inspector).queryByRole('button', { name: 'If / Else value' }),
    ).toBeNull()

    // Jump to the wired Value block (`"Done"`), attach `#Status` as a template input, and insert `#status` chip (FR-AUTO-258, FR-AUTO-259)
    await fireEvent.click(
      within(inspector).getByRole('button', { name: /^"?Done"? string/ }),
    )
    const valInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(within(valInspector).queryByLabelText('Insert value into Text template')).toBeNull()
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /Connect input/ }),
    )
    const valuePicker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(valuePicker).getAllByRole('button', { name: /^#Status\b/ })[0],
    )
    // Click compact quick-insert `#status` chip to insert `{ kind: 'input' }` into the rich-text template editor
    await fireEvent.click(
      within(valInspector).getByRole('button', { name: /^#status/ }),
    )
    expect(
      within(valInspector).getByRole('button', { name: 'Remove #status' }),
    ).toBeInTheDocument()

    // FR-AUTO-292: Rhai & Diagnostics tab is removed; bottom dock shows Runs & Timeline only,
    // and topbar shows Unsaved changes indicator when edits are pending.
    expect(screen.queryByRole('button', { name: /Rhai & Diagnostics/ })).toBeNull()
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument()
    const runsToggle = screen.getByRole('button', { name: /Runs & Timeline/ })
    expect(runsToggle).toHaveAttribute('aria-expanded', 'false')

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

  // FR-AUTO-032, FR-AUTO-234, FR-AUTO-255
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
    // FR-AUTO-255: no redundant top save-blocking alert banner
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByLabelText('Name')).toHaveAttribute(
      'aria-invalid',
      'true',
    )
    expect(container.querySelector('.flow-name-error')).toHaveTextContent(
      'Give it a name',
    )
    // First affected node is focused/selected with contextual error state (FR-AUTO-292: no Rhai & Diagnostics drawer)
    expect(container.querySelector('[data-category="trigger"]')).toHaveClass(
      'has-error',
    )
    expect(
      container.querySelector('[data-category="trigger"]'),
    ).toHaveAttribute('aria-selected', 'true')
    expect(screen.queryByRole('button', { name: /Rhai & Diagnostics/ })).toBeNull()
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

    // Add a Plugin Call step directly via `+ Action` -> Slack section (`Slack.post`) and connect scheduled Trigger `When` -> Plugin Call `When`
    await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
    const palette2 = screen.getByRole('dialog', { name: 'Add step' })
    await fireEvent.click(
      within(palette2).getByRole('button', { name: /Slack\.post/ }),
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
    // FR-AUTO-295: configured Plugin Call card locks its plugin/command (no sidebar type/plugin switcher)
    // and wires arguments from visible canvas blocks rather than hidden inline textboxes or Expression mode.
    expect(within(callInspector).queryByLabelText('Plugin')).toBeNull()
    expect(within(callInspector).queryByLabelText('Command')).toBeNull()
    expect(
      within(callInspector).getByText(/Slack\.post/),
    ).toBeInTheDocument()
    expect(
      within(callInspector).getByRole('button', { name: /Connect a value to message/i }),
    ).toBeInTheDocument()
    await fireEvent.click(
      within(callInspector).getByRole('button', { name: /Connect a value to message/i }),
    )
    const argPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(argPicker).getByRole('button', { name: /^#Summary\b/ }),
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
      expect(latest.rules[0].actions[0].value).toContain(`<plugin id="${slackId}"/>.post(`)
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

    // Open the scheduled Trigger card to inspect its read-only ScheduleField controls
    const trigCard = container.querySelector<HTMLElement>('[data-category="trigger"]')
    if (!trigCard) throw new Error('expected trigger card')
    await fireEvent.click(trigCard)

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

    // Select first Set action (#Summary = "First") and move it later -> immutable ID stays selected!
    const actions = [
      ...container.querySelectorAll<HTMLElement>('[data-category="action"]'),
    ]
    const firstAction = actions[0]
    if (!firstAction) throw new Error('expected first Set Value cell')
    // FR-AUTO-252: wired Set Value card shows only target (#Summary), never duplicating/clipping `= ...`
    expect(firstAction.textContent).toContain('#Summary')
    expect(firstAction.textContent).not.toContain('= "First"')
    const firstId = firstAction.dataset.nodeId
    await fireEvent.click(firstAction)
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
    expect(
      container.querySelector(`[data-node-id="${firstId}"]`),
    ).toHaveAttribute('aria-selected', 'true')

    // Jump to the wired Constant Value block -> FR-AUTO-295 locks card kind (no Kind switcher or hidden Expression mode)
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

      // Local view is published immediately even in read-only mode (without mutating draft);
      // clicking a block publishes local selection too.
      const trigNode = container.querySelector<HTMLElement>('[data-node-id="n1"]')
      if (!trigNode) throw new Error('expected trigger card n1')
      await fireEvent.click(trigNode)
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

  // FR-AUTO-227, FR-AUTO-261: Map List over a scalar column projection (`#Table.#Col`)
  // does not expose table row `itemFields` in the inspector, whereas mapping
  // the table itself (`#Table`) does when expanded.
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
    const projSet = first.container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!projSet) throw new Error('expected root Set action')
    await fireEvent.click(projSet)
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
    // Hydrated legacy for_each becomes Map List -> Set Value; opening Map List exposes table row scope!
    mockedValues.mockClear()
    const mapCard = second.container.querySelector<HTMLElement>(
      '.flow-node-map-card',
    )
    if (!mapCard) throw new Error('expected hydrated Map List card')
    await fireEvent.click(within(mapCard).getByRole('button', { name: /Open/ }))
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

    // Zero red error badges or .has-error cards; Trigger card shows calm hint instead
    expect(container.querySelectorAll('.has-error').length).toBe(0)
    expect(container.querySelectorAll('.flow-status-badge.error').length).toBe(
      0,
    )
    expect(container.textContent).toContain('Pick a trigger to start')

    // Attempting Save illuminates incomplete node errors in place without a redundant save banner
    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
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
      name: /Inspector: Set #Summary/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    const setValuePort = setNode.querySelector<HTMLButtonElement>(
      '.flow-port-in[data-port-id="set"]',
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
      within(condInspector).getByRole('button', { name: /Connect a value to Input/i }),
    )
    const picker1 = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(picker1).getByRole('button', {
        name: /#Status string Triggered value/,
      }),
    )
    // FR-AUTO-295: Compare-to input connects via visible block rather than hidden inline textbox
    expect(
      within(condInspector).getByRole('button', { name: /Connect a value to Compare to/i }),
    ).toBeInTheDocument()
    await fireEvent.click(
      within(condInspector).getByRole('button', { name: /Connect a value to Compare to/i }),
    )
    const rightPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    await fireEvent.click(
      within(rightPicker).getByRole('button', { name: /#Summary/ }),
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
      within(cond2Inspector).getByRole('button', { name: /Connect a value to Input/i }),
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

    const trimCard = container.querySelector<HTMLElement>(
      '[data-category="transform"]',
    )
    if (!trimCard?.dataset.nodeId) throw new Error('expected Trim transform card')
    const trimId = trimCard.dataset.nodeId

    const clickPort = async (nid: string, side: 'in' | 'out', pid: string) => {
      const btn = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${nid}"][data-port-side="${side}"][data-port-id="${pid}"]`,
      )
      if (!btn) throw new Error(`missing port ${nid}:${side}:${pid}`)
      await fireEvent.click(btn)
    }
    // FR-AUTO-267: thread `When` causality through Trim -> (cond1, cond2) -> OR -> Set
    // (removing the direct Trim.then -> Set.gate bypass wire via its disconnect button).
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
    // FR-AUTO-267 / DR-0096: Trim precedes (cond1, cond2) -> OR causally, so Trim emits as
    // `let` before the conditional `if` branch carrying the `||` ConditionExpr.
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

    // 6. Add a 2nd Trigger block via `+ Trigger` and wire it onto the same branch (FR-AUTO-294 removed inline Add converging trigger)
    //    -> shared-trigger info note shown & old(#Status) hidden!
    const triggerCard = container.querySelector<HTMLElement>(
      '[data-category="trigger"]',
    )
    if (!triggerCard?.dataset.nodeId) throw new Error('expected trigger card')
    const firstTrigId = triggerCard.dataset.nodeId
    await fireEvent.click(triggerCard)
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
    const allTriggers = [
      ...container.querySelectorAll<HTMLElement>('[data-category="trigger"]'),
    ]
    const trig2Id =
      allTriggers.find((el) => el.dataset.nodeId !== firstTrigId)?.dataset
        .nodeId ?? ''
    if (!trig2Id) throw new Error('expected 2nd trigger card')
    await clickPort(trig2Id, 'out', 'out')
    await clickPort(trimId, 'in', 'gate')
    await fireEvent.click(triggerCard)
    expect(screen.getByText(/Shared trigger branch:/i)).toBeInTheDocument()
    await fireEvent.click(setNode)
    const sharedSetInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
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
    // FR-AUTO-295: Clamp exposes wired Minimum and Maximum value connectors (no hidden inline inputs)
    expect(
      within(mathInspector).getByRole('button', { name: /Connect a value to Min/i }),
    ).toBeInTheDocument()
    expect(
      within(mathInspector).getByRole('button', { name: /Connect a value to Max/i }),
    ).toBeInTheDocument()

    // 8. Picking Page Value twice from `+ Value` palette creates two distinct Value blocks
    const valueCountBefore = container.querySelectorAll(
      '[data-category="value_source"]',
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
    expect(
      container.querySelectorAll('[data-category="value_source"]').length,
    ).toBe(valueCountBefore + 2)
  })

  // DR-0073, DR-0077: First-class Plugin Query (with record field selector + fn.about) + Plugin Call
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

      // Open `+ Value` (2) on bottom Block Add Bar -> pick direct installed query `weather.current` under `Weather` section (FR-AUTO-281)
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
      // FR-AUTO-293, FR-AUTO-295: Plugin Query renders formatted return schema (no Field picker)
      // and wires parameters from visible canvas blocks (`Connect a value to city`).
      expect(within(pqInspector).queryByLabelText('Field (optional)')).toBeNull()
      expect(within(pqInspector).getByText(/Short sky description/)).toBeInTheDocument()
      await fireEvent.click(
        within(pqInspector).getByRole('button', { name: /Connect a value to city/i }),
      )
      const cityPicker = screen.getByRole('dialog', { name: 'Connect a value' })
      await fireEvent.click(
        within(cityPicker).getByRole('button', { name: /^#Status\b/ }),
      )

      // Decompose returned record object via `Unpack Fields` (`FR-AUTO-293`), then wire `.summary` -> Set #Summary
      await fireEvent.click(
        within(blockBar).getByRole('button', { name: 'Add Transform' }),
      )
      await fireEvent.click(
        within(screen.getByRole('dialog', { name: 'Add step' })).getByRole(
          'button',
          { name: /Unpack Fields/ },
        ),
      )
      const pqCard = container.querySelector<HTMLElement>(
        '[data-category="plugin"]',
      )
      const unpackCard = container.querySelector<HTMLElement>(
        '[data-category="transform"]',
      )
      const setCard = container.querySelector<HTMLElement>(
        '[data-category="action"]',
      )
      if (
        !pqCard?.dataset.nodeId ||
        !unpackCard?.dataset.nodeId ||
        !setCard?.dataset.nodeId
      ) {
        throw new Error('expected plugin query, unpack, and set cards')
      }
      const pqOut = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${pqCard.dataset.nodeId}"][data-port-side="out"][data-port-id="out"]`,
      )
      const unpackIn = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${unpackCard.dataset.nodeId}"][data-port-side="in"][data-port-id="source"]`,
      )
      if (!pqOut || !unpackIn)
        throw new Error('expected pq out and unpack source ports')
      await fireEvent.click(pqOut)
      await fireEvent.click(unpackIn)

      const summaryOut = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${unpackCard.dataset.nodeId}"][data-port-side="out"][data-port-id="field_out:summary"]`,
      )
      const setVal = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${setCard.dataset.nodeId}"][data-port-side="in"][data-port-id="set"]`,
      )
      if (!summaryOut || !setVal)
        throw new Error('expected unpack summary out and set value ports')
      await fireEvent.click(summaryOut)
      await fireEvent.click(setVal)

      // Compiled rule contains `<plugin id="..."/>.current(...)` and `.summary`!
      const latest = onchange.mock.calls.at(-1)?.[0]
      expect(JSON.stringify(latest?.rules[0]?.actions ?? [])).toContain(
        `<plugin id=\\"${weatherId}\\"/>.current(`,
      )
      expect(JSON.stringify(latest?.rules[0]?.actions ?? [])).toContain('.summary')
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

    // Editing resets the Save button back to "Save"
    await fireEvent.input(screen.getByLabelText('Name'), {
      target: { value: 'Feedback flow edited' },
    })
    expect(saveBtn).not.toHaveClass('saved')
    expect(saveBtn.textContent?.trim()).toBe('Save')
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

    // Offending data wire (`#Expenses -> Set #Summary:value`) turns red (`has-error`) and marks the receiving port!
    expect(
      errContainer.querySelectorAll('path.flow-edge-path.has-error').length,
    ).toBeGreaterThan(0)
    expect(
      errContainer.querySelectorAll('.flow-port.port-error').length,
    ).toBeGreaterThan(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    const errSaveBtn = screen.getByRole('button', { name: 'Save automation' })
    expect(errSaveBtn).toHaveClass('save-error')
    expect(errSaveBtn.textContent).toMatch(/Fix \d+ issue/)
    expect(screen.queryByRole('alert')).toBeNull()

    // Hovering the contextual error item inside the affected node's inspector focuses its block & wire!
    const errInspector = errContainer.querySelector<HTMLElement>('.flow-inspector')
    if (!errInspector) throw new Error('expected inspector for errored node')
    const diagBtn =
      within(errInspector).queryAllByRole('button', {
        name: /Type mismatch|compatible|expect/i,
      })[0] ??
      errInspector.querySelector<HTMLButtonElement>('.flow-validation-item-btn')
    if (!diagBtn) throw new Error('expected contextual error button')
    await fireEvent.pointerEnter(diagBtn)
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
          '.flow-node .flow-type-badge, .flow-node .flow-port-type',
        ),
      ]
      expect(badges.some((b) => b.textContent?.trim() === 'checklist')).toBe(
        true,
      )
      expect(badges.some((b) => b.textContent?.includes('[]{ checked:'))).toBe(
        false,
      )
      // FR-AUTO-295: input/output gates and port type badges omit native `title` tooltips.
      const gateEls = [
        ...container.querySelectorAll<HTMLElement>(
          '.flow-node .flow-port, .flow-node .flow-port-type',
        ),
      ]
      expect(gateEls.length).toBeGreaterThan(0)
      expect(gateEls.every((el) => el.getAttribute('title') === null)).toBe(true)

      // 2. Inspector panels are simplified (no Kind card-type switcher, no Outgoing Wires wall)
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

      // 3. Single persistent Save button turns green "Saved", survives a post-save prop refresh,
      // holds long enough for the 1s transition in, and reverts cleanly back to idle.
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

  // FR-AUTO-251, FR-AUTO-252: Inline Object Value blocks work like the property dictionary
  // editor for arbitrary shapes (add/rename/retype/nested fields, no forced checklist lock-in),
  // and schema-seeded Place blocks expose decimal inputs + unlockable Customize fields.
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

    // Add a standalone Object Value block directly via `+ Value` -> `Object` (FR-AUTO-295: no Kind switcher)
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

    // FR-AUTO-252: field type selector uses concise technical nomenclature (string, url, int, float, bool, date, user, object)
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

    // Add `host` (string) via New field name + Enter
    const newKeyInput = within(valInspector).getByLabelText('New field name')
    await fireEvent.input(newKeyInput, { target: { value: 'host' } })
    await fireEvent.keyDown(newKeyInput, { key: 'Enter' })

    const hostVal = within(valInspector).getByLabelText('host value')
    await fireEvent.input(hostVal, { target: { value: 'api.example.com' } })

    // Add `port` (Whole number) via New field type + Add button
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

    // Switch `port` type to Decimal number -> step updates to `any`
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

    // Add a nested Object field `meta` and add a field inside it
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

    // Canvas card renders wireable `host`, `port`, and `meta` ports and omits redundant header badge (FR-AUTO-252)
    const objCard = container.querySelector<HTMLElement>(
      '.flow-node[data-category="value_source"]',
    )
    if (!objCard) throw new Error('expected Object Value card')
    expect(
      objCard.querySelector('.flow-node-header .flow-type-badge'),
    ).toBeNull()
    expect(objCard.querySelector('[data-port-id="field:host"]')).not.toBeNull()
    expect(objCard.querySelector('[data-port-id="field:port"]')).not.toBeNull()
    expect(objCard.querySelector('[data-port-id="field:meta"]')).not.toBeNull()
  })

  // FR-AUTO-250: Save button preserves a single persistent <button> and updates
  // explicit measured width across idle -> saved -> error -> idle transitions so
  // CSS transitions both color and width smoothly over 1s.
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

      // Simulate browser layout widths for Save (28px), Saved (58px), and Fix 1 issue (94px)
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

      // Idle -> Saved preserves exact DOM button & updates explicit width for 1s CSS transition
      await fireEvent.click(saveBtn)
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn).toHaveClass('saved')
      expect(saveBtn).toHaveAttribute('data-save-state', 'saved')
      const savedWidth = Number.parseInt(saveBtn.style.width, 10)
      expect(savedWidth).toBeGreaterThanOrEqual(58)

      // After hold period (2400ms), transitions back to idle width (clamped to min-width 64px)
      await vi.advanceTimersByTimeAsync(2450)
      expect(screen.getByRole('button', { name: 'Save automation' })).toBe(
        saveBtn,
      )
      expect(saveBtn).toHaveAttribute('data-save-state', 'idle')
      expect(Number.parseInt(saveBtn.style.width, 10)).toBe(64)

      // Clear Name and Save -> transitions smoothly to wider red Fix 1 issue button on same DOM node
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

  // FR-AUTO-255: contextual node/port & inspector errors, single deduplicated
  // list in Rhai & Diagnostics, no save-blocking banner, and activating Fix N issues
  // selects/focuses the first affected node (or opens Rhai & Diagnostics when unanchored).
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

    // Existing automation starts with the inspector closed (`FR-AUTO-292`);
    // clicking Save / Fix N issues selects & opens it directly on the offending Set node
    expect(container.querySelector('.flow-inspector')).toBeNull()

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(saveBtn).toHaveClass('save-error')
    expect(saveBtn.textContent).toMatch(/Fix 1 issue/)
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.textContent).not.toContain(
      'keep this automation from being saved',
    )

    // First affected node (Set Value) is selected, highlighted, has port error, and inspector shows its issue
    const actionCard = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    expect(actionCard).toHaveAttribute('aria-selected', 'true')
    expect(actionCard).toHaveClass('has-error')
    expect(actionCard?.querySelector('.flow-port.port-error')).not.toBeNull()
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #/,
    })
    expect(inspector.querySelectorAll('.flow-validation-item-btn').length).toBe(
      1,
    )

    // Close inspector, then activate the red `Fix 1 issue` button -> re-selects & focuses the affected node!
    await fireEvent.click(
      screen.getByRole('button', { name: 'Close inspector' }),
    )
    expect(container.querySelector('.flow-inspector')).toBeNull()
    await fireEvent.click(saveBtn)
    expect(actionCard).toHaveAttribute('aria-selected', 'true')
    expect(
      screen.getByRole('complementary', { name: /Inspector: Set #/ }),
    ).toBeInTheDocument()

    // FR-AUTO-292: Rhai & Diagnostics drawer is removed; errored gate label turns red in place.
    expect(screen.queryByRole('button', { name: /Rhai & Diagnostics/ })).toBeNull()
    unmount()

    // Unanchored automation-level issue (no node owns it): Save button reports deduplicated Fix 1 issue and announces it!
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

  // FR-AUTO-256: Undo/Redo history toolbar buttons, keyboard shortcuts (Ctrl/Cmd+Z,
  // Ctrl/Cmd+Shift+Z, Ctrl+Y), continuous node-drag coalescing, and text-input guard.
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

    // FR-AUTO-297: Undo/Redo controls are omitted while history is empty.
    expect(screen.queryByRole('group', { name: 'History' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Redo' })).toBeNull()

    const countNodes = () => container.querySelectorAll('.flow-node').length
    const initialCount = countNodes()

    // 1. Add a Condition node -> Undo/Redo controls appear, Undo removes it, Redo restores it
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

    // 2. Keyboard shortcuts: Ctrl+Z undoes, Ctrl+Shift+Z redoes, Cmd+Z undoes, Ctrl+Y redoes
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

    // 3. Text input focus guard: Ctrl+Z while focused inside Name <input> MUST NOT undo graph history!
    const nameInput = screen.getByLabelText('Name')
    nameInput.focus()
    await fireEvent.keyDown(nameInput, { key: 'z', ctrlKey: true })
    expect(countNodes()).toBe(initialCount + 1)

    // 4. Continuous node drag coalesces multiple pointermoves into ONE undo entry
    const actionCard = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    const actionHeader =
      actionCard?.querySelector<HTMLElement>('.flow-node-header')
    const surface = screen.getByRole('grid', { name: 'Automation flow canvas' })
    if (!actionCard || !actionHeader) throw new Error('expected action card')
    const startLeft = actionCard.style.left
    const startTop = actionCard.style.top

    await fireEvent.pointerDown(actionHeader, {
      button: 0,
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: 200,
      clientY: 200,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: 240,
      clientY: 220,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: 280,
      clientY: 260,
    })
    await fireEvent.pointerMove(surface, {
      buttons: 1,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: 320,
      clientY: 300,
    })
    await fireEvent.pointerUp(surface, {
      button: 0,
      buttons: 0,
      pointerId: 31,
      pointerType: 'mouse',
      clientX: 320,
      clientY: 300,
    })

    expect(actionCard.style.left).not.toBe(startLeft)
    // ONE single Undo restores the exact pre-drag position (all 3 pointermoves coalesced!)
    await fireEvent.click(undoBtn)
    expect(actionCard.style.left).toBe(startLeft)
    expect(actionCard.style.top).toBe(startTop)
    // And the Condition node added before the drag is STILL there (previous undo entry)
    expect(countNodes()).toBe(initialCount + 1)
  })

  // FR-AUTO-253, FR-AUTO-254: For Each anchored Loop Start/End (non-deletable,
  // dynamic column outputs, inspector navigation) and Map List container with
  // Map Start/Map End, identity wire + splice, item rename, and .map() compilation.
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

      // 1. FR-AUTO-265: Hydrated legacy For Each becomes a compact Map List card + Set Value (zero inline .flow-loop-container)
      expect(container.querySelector('.flow-loop-container')).toBeNull()
      const hydratedMapEl = container.querySelector<HTMLElement>(
        '.flow-node-map-card',
      )
      if (!hydratedMapEl?.dataset.nodeId)
        throw new Error('expected hydrated Map List card')
      const hydratedMapId = hydratedMapEl.dataset.nodeId

      // Open the hydrated Map List via its Open button -> Hero canvas with breadcrumbs + Each item / Mapped item
      await fireEvent.click(
        within(hydratedMapEl).getByRole('button', { name: /Open/ }),
      )
      const nav1 = screen.getByRole('navigation', { name: 'Map scope' })
      expect(nav1.querySelector('[aria-current="page"]')).not.toBeNull()

      const loopStartCard = container.querySelector<HTMLElement>(
        '.flow-node-anchor[data-anchor="start"]',
      )
      const loopEndCard = container.querySelector<HTMLElement>(
        '.flow-node-anchor[data-anchor="end"]',
      )
      if (!loopStartCard || !loopEndCard) {
        throw new Error('expected Each item and Mapped item anchor cards')
      }
      expect(loopStartCard.textContent).toContain('Each row')
      expect(loopEndCard.textContent).toContain('Mapped item')
      // Dynamic #Amount column output port is exposed on Each item
      expect(
        loopStartCard.querySelector(
          `[data-port-side="out"][data-port-id="col_out:${COL_AMOUNT}"]`,
        ),
      ).not.toBeNull()
      // Neither Each item nor Mapped item has a delete button or responds to Delete key
      expect(
        loopStartCard.querySelector('.flow-node-floating-delete'),
      ).toBeNull()
      expect(loopEndCard.querySelector('.flow-node-floating-delete')).toBeNull()
      await fireEvent.click(loopStartCard)
      const startInspector = screen.getByRole('complementary', {
        name: /Inspector: Each item/,
      })
      expect(
        within(startInspector).queryByRole('button', { name: /Delete/ }),
      ).toBeNull()
      expect(startInspector.textContent).toContain('Amount')
      await fireEvent.keyDown(loopStartCard, { key: 'Delete' })
      expect(
        container.querySelector('.flow-node-anchor[data-anchor="start"]'),
      ).not.toBeNull()

      // Clicking Back to Map List closes the expanded canvas and selects the enclosing Map List card
      await fireEvent.click(
        within(startInspector).getByRole('button', {
          name: 'Back to Map List',
        }),
      )
      expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()

      // 2. FR-AUTO-261, FR-AUTO-262, FR-AUTO-263: Add a fresh Map List from + Transform palette ->
      // compact card starts with Open aria-disabled="true" until wired to #Tags!
      await fireEvent.click(
        screen.getByRole('button', { name: 'Add Transform' }),
      )
      const palette = screen.getByRole('dialog', { name: 'Add step' })
      await fireEvent.click(
        within(palette).getByRole('button', { name: /Map List/ }),
      )

      const mapCards = [
        ...container.querySelectorAll<HTMLElement>('.flow-node-map-card'),
      ]
      const mapEl = mapCards.find((el) => el.dataset.nodeId !== hydratedMapId)
      if (!mapEl?.dataset.nodeId) throw new Error('expected new Map List card')
      const mapId = mapEl.dataset.nodeId
      expect(mapEl).toHaveAttribute('data-category', 'transform')
      expect(mapEl.textContent).toContain('Connect a list first')
      expect(
        within(mapEl).getByRole('button', { name: /Open/ }),
      ).toHaveAttribute('aria-disabled', 'true')

      const mapInspector = screen.getByRole('complementary', {
        name: /Inspector: Map List/,
      })
      // Connect #Tags list to Map List:list via inspector Connect a value -> unlocks Open!
      await fireEvent.click(
        within(mapInspector).getByRole('button', { name: /Connect a value/ }),
      )
      const valueDialog = screen.getByRole('dialog', {
        name: 'Connect a value',
      })
      const tagsOpt = within(valueDialog)
        .getAllByRole('button', { name: /Tags/ })
        .find((b) => b.getAttribute('aria-disabled') !== 'true')
      if (!tagsOpt) throw new Error('expected Tags list option')
      await fireEvent.click(tagsOpt)

      // Rename item variable to `tag`, then open Hero canvas
      const itemNameInput =
        within(mapInspector).getByLabelText('Item variable name')
      await fireEvent.input(itemNameInput, { target: { value: 'tag' } })
      const openBtn = within(mapEl).getByRole('button', { name: /Open/ })
      expect(openBtn).not.toHaveAttribute('aria-disabled', 'true')
      await fireEvent.click(openBtn)

      const mapStart = container.querySelector<HTMLElement>(
        '.flow-node-anchor[data-anchor="start"]',
      )
      const mapEnd = container.querySelector<HTMLElement>(
        '.flow-node-anchor[data-anchor="end"]',
      )
      if (!mapStart || !mapEnd) {
        throw new Error('expected Each item and Mapped item cards')
      }
      expect(mapStart.textContent).toContain('tag')
      expect(mapStart.querySelector('[data-port-id="run"]')).toBeNull()
      expect(mapStart.querySelector('.flow-node-floating-delete')).toBeNull()
      expect(mapEnd.querySelector('.flow-node-floating-delete')).toBeNull()

      // Click `+` wire splice on `Each item:item -> Mapped item:result` and insert Text Transform (Uppercase)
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

      // Mapped item inspector shows wired Output; pressing Escape inside a nested canvas
      // closes the open inspector first, then a second Escape closes the nested canvas.
      await fireEvent.click(mapEnd)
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
      expect(
        container.querySelector(`[data-node-id="${mapId}"]`),
      ).toHaveAttribute('aria-selected', 'true')
    } finally {
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })

  // FR-AUTO-257, FR-AUTO-258, FR-AUTO-259, FR-AUTO-260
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
                value: '<expression v="1"><template>Hello</template></expression>',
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

      // 1. Add direct Plugin Query `weather.current` from `+ Value` and connect Schedule Trigger -> Plugin Query.When
      await fireEvent.click(screen.getByRole('button', { name: 'Add Value' }))
      const valueMenu = screen.getByRole('dialog', { name: 'Add step' })
      await fireEvent.click(
        within(valueMenu).getByRole('button', { name: /Weather\.current/ }),
      )
      const pqCard = container.querySelector<HTMLElement>(
        '[data-category="plugin"]',
      )
      if (!pqCard) throw new Error('expected Plugin Query card')
      const pqId = pqCard.dataset.nodeId
      const trigCard = container.querySelector<HTMLElement>(
        '[data-category="trigger"]',
      )
      const trigId = trigCard?.dataset.nodeId
      if (!pqId || !trigId) throw new Error('expected pqId and trigId')

      const trigOut = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${trigId}"][data-port-side="out"][data-port-id="out"]`,
      )
      const pqGate = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${pqId}"][data-port-side="in"][data-port-id="gate"]`,
      )
      if (!trigOut || !pqGate) throw new Error('expected Trigger out and PQ gate')

      await fireEvent.click(trigOut)
      await fireEvent.click(pqGate)

      // Plugin Query inspector lists the connected When trigger
      await fireEvent.click(pqCard)
      const pqInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      expect(
        within(pqInspector).getByRole('list', {
          name: 'When triggers and conditions',
        }),
      ).toBeInTheDocument()

      // 2. Select Template block, connect #Status, insert #status chip, rename inline on card -> chip updates live!
      const tplCard = [
        ...container.querySelectorAll<HTMLElement>(
          '[data-category="value_source"]',
        ),
      ].find((el) => el.textContent?.includes('Hello'))
      const tplId = tplCard?.dataset.nodeId
      if (!tplCard || !tplId) throw new Error('expected Template card')
      await fireEvent.click(tplCard)
      const tplInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      await fireEvent.click(
        within(tplInspector).getByRole('button', { name: /Connect input/ }),
      )
      const picker = screen.getByRole('dialog', { name: 'Connect a value' })
      await fireEvent.click(
        within(picker).getByRole('button', { name: /^#Status\b/ }),
      )
      await fireEvent.click(
        within(tplInspector).getByRole('button', { name: /^#status/ }),
      )
      expect(
        within(tplInspector).getByRole('button', { name: 'Remove #status' }),
      ).toBeInTheDocument()

      const inlinePortName = within(tplCard).getByLabelText(
        /Input name for status/i,
      )
      await fireEvent.input(inlinePortName, { target: { value: 'stage' } })
      expect(
        within(tplInspector).getByRole('button', { name: 'Remove #stage' }),
      ).toBeInTheDocument()

      // 3. Re-connecting the same status source onto `input:__add__` is a silent no-op (no undo push, no extra port)
      const statusNode = [
        ...container.querySelectorAll<HTMLElement>(
          '[data-category="value_source"]',
        ),
      ].find(
        (el) =>
          el.dataset.nodeId !== tplId && el.textContent?.includes('Status'),
      )
      const statusId = statusNode?.dataset.nodeId
      if (!statusId) throw new Error('expected spawned #Status value block')
      const statusOut = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${statusId}"][data-port-side="out"][data-port-id="out"]`,
      )
      const tplAdd = container.querySelector<HTMLButtonElement>(
        `[data-port-node-id="${tplId}"][data-port-side="in"][data-port-id="input:__add__"]`,
      )
      if (!statusOut || !tplAdd) throw new Error('expected statusOut & tplAdd')

      const edgeCountBefore = container.querySelectorAll('path.flow-edge-path').length
      const undoBtn = screen.getByRole('button', { name: /^Undo/ })
      const wasUndoDisabled = undoBtn.hasAttribute('disabled')

      await fireEvent.click(statusOut)
      await fireEvent.click(tplAdd)

      expect(container.querySelectorAll('path.flow-edge-path')).toHaveLength(
        edgeCountBefore,
      )
      expect(container.querySelector('.flow-wire-notice')).toBeNull()
      expect(undoBtn.hasAttribute('disabled')).toBe(wasUndoDisabled)
      // Clicking Undo once undoes the rename (`stage` -> `status`), proving the duplicate wire did NOT push an undo entry!
      await fireEvent.click(undoBtn)
      expect(
        within(tplInspector).getByRole('button', { name: 'Remove #status' }),
      ).toBeInTheDocument()
    } finally {
      pluginCatalogState.catalog = prevCatalog
    }
  })

  // FR-NAV-010, FR-NAV-011, FR-AUTO-266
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

      // 1. Direct deep link with a trailing invalid child map falls back to `[mapId]` and canonicalizes with `{ push: false }`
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

      // 2. FR-AUTO-266: legacy inline `checked: true` materialized as a visible wired boolean `true` block on the inner canvas
      const valueCards = [
        ...container.querySelectorAll<HTMLElement>(
          '[data-category="value_source"]',
        ),
      ]
      expect(
        valueCards.some((card) => card.textContent?.includes('true')),
      ).toBe(true)

      // Disconnecting `checked` prunes the dropped field; adding a new field shows `+ Connect or create value` (never an inline literal input)
      const updateCard = container.querySelector<HTMLElement>(
        '[data-node-id="n8"]',
      )
      if (!updateCard) throw new Error('expected Update Object card n8')
      await fireEvent.click(updateCard)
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

      // 3. External route change (`rerender` with `mapPath: []`, e.g. browser Back or topbar breadcrumb click)
      //    exits to root canvas WITHOUT pushing a duplicate history entry!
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
        expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()
      })
      expect(onmappathchange).not.toHaveBeenCalled()
      expect(onbreadcrumbtrail).toHaveBeenLastCalledWith('Checklist deep map', [])

      // 4. External forward navigation (`mapPath: [mapId]`) re-opens the map canvas without pushing history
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

      // 5. Clicking in-app Back button pushes `[]` (`{ push: true }`)
      await fireEvent.click(
        screen.getByRole('button', { name: /Back to Checklist deep map/i }),
      )
      expect(onmappathchange).toHaveBeenCalledWith([], { push: true })
    } finally {
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })

  // FR-AUTO-267 (DR-0089): Root-canvas `If / Else` inspector shows `Condition` for its
  // predicate section (distinct from causality `When`), and `+ Add new condition` on a
  // root-canvas `AND` gate inherits the sibling condition's upstream `When` wire.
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

    // 1. Add root-canvas `If / Else` via Add Transform -> inspector labels predicate port `Condition`
    await fireEvent.click(
      screen.getByRole('button', { name: 'Add Transform' }),
    )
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

    // 2. Splice `Match All (AND)` onto `Condition -> Set Value`, then click `+ Add new condition`
    //    in the Logic Gate inspector -> new Condition inherits `Trigger -> Condition.When` automatically!
    const setCard = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    const trigCard = container.querySelector<HTMLElement>(
      '[data-category="trigger"]',
    )
    if (!setCard?.dataset.nodeId || !trigCard?.dataset.nodeId) {
      throw new Error('expected trigger and set cards')
    }
    const plusBtn = container.querySelector<HTMLButtonElement>(
      `.flow-edge-insert-btn[data-edge-kind="bool"][data-to-node="${setCard.dataset.nodeId}"][data-to-port="gate"]`,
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
    const condCards = [
      ...container.querySelectorAll<HTMLElement>('[data-category="condition"]'),
    ]
    expect(condCards).toHaveLength(2)
    for (const cc of condCards) {
      expect(
        container.querySelector(
          `[data-edge-id*="bool:${trigCard.dataset.nodeId}:out->${cc.dataset.nodeId}:gate"]`,
        ),
        `expected Trigger -> ${cc.dataset.nodeId}:gate`,
      ).not.toBeNull()
    }
  })

  // FR-AUTO-270: Full keyboard-only node editing (Enter focuses Inspector control, Escape returns to canvas card for Arrow nav)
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

    const trigCard = container.querySelector<HTMLElement>(
      '[data-category="trigger"]',
    )
    const actionCard = container.querySelector<HTMLElement>(
      '[data-category="action"]',
    )
    if (!trigCard || !actionCard) throw new Error('expected trigger and action cards')

    // 1. Focus the action card and press Enter -> selects card and moves focus INTO FlowInspector's first control!
    actionCard.focus()
    expect(document.activeElement).toBe(actionCard)
    await fireEvent.keyDown(actionCard, { key: 'Enter' })
    const inspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(inspector.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(actionCard)

    // 2. Press Escape inside FlowInspector -> returns keyboard focus to the selected card on the canvas (keeping inspector docked)!
    const activeControl = document.activeElement as HTMLElement
    await fireEvent.keyDown(activeControl, { key: 'Escape' })
    expect(document.activeElement).toBe(actionCard)
    expect(
      screen.getByRole('complementary', { name: /Inspector: Set #Summary/ }),
    ).toBeInTheDocument()

    // 3. ArrowLeft moves forth to the neighboring card on the canvas, and Enter focuses THAT card's inspector!
    await fireEvent.keyDown(actionCard, { key: 'ArrowLeft' })
    expect(document.activeElement).not.toBe(actionCard)
    const movedCard = document.activeElement as HTMLElement
    expect(movedCard.getAttribute('role')).toBe('gridcell')
    await fireEvent.keyDown(movedCard, { key: 'Enter' })
    const nextInspector = screen.getByRole('complementary', {
      name: /Inspector:/,
    })
    expect(nextInspector.contains(document.activeElement)).toBe(true)
  })

  // FR-AUTO-035: Never marks untouched existing or brand-new automations as unsaved on mount,
  // clears unsaved state on Undo-to-baseline and after Save.
  it('never fires onchange on untouched mount (existing or new), emits edited draft on change, and clears with null on undo-to-baseline and Save (FR-AUTO-035)', async () => {
    // 1. Existing legacy flow (migrated on mount) must NOT emit onchange before user edits!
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

    // Editing Name emits non-null draft; reverting Name back to original emits `null`!
    const nameInput = screen.getByRole('textbox', { name: 'Name' })
    await fireEvent.input(nameInput, { target: { value: 'Clean existing edited' } })
    expect(onchangeExisting).toHaveBeenCalled()
    expect(onchangeExisting.mock.calls.at(-1)?.[0]).not.toBeNull()

    await fireEvent.input(nameInput, { target: { value: 'Clean existing' } })
    expect(onchangeExisting.mock.calls.at(-1)?.[0]).toBeNull()

    // Edit again and Save -> emits `null` and stays clean across prop rerender!
    await fireEvent.input(nameInput, { target: { value: 'Saved name' } })
    expect(onchangeExisting.mock.calls.at(-1)?.[0]?.name).toBe('Saved name')
    await fireEvent.click(screen.getByRole('button', { name: 'Save automation' }))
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

    // 2. Brand-new automation (`creating: true`) must NOT emit onchange on mount!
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

  // FR-AUTO-272, FR-AUTO-273, FR-AUTO-274 (DR-0091):
  // - Map List & Filter List cards omit duplicated Map/Filter words in card headings
  // - Read-mode Value cards show the `Read Value` eyebrow
  // - Filter List opens its Hero sub-canvas with `Each item` and `Keep or Discard`
  //   (`Keep` / `Discard` ports) and supports 1-click `Switch to Discard`
  // - Topbar `Parallelism` selector configures `single` / `parallel` / `abort_previous`
  //   with dirty tracking, Undo/Redo, and Save persistence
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

    // 1. FR-AUTO-272: Read-mode Value card eyebrow reads `Read Value`, Map List & Filter List cards omit duplicate words
    const readValCard = container.querySelector<HTMLElement>(
      `[data-node-id="${vExpenses.nodeId}"]`,
    )
    expect(readValCard?.querySelector('.flow-node-kind')?.textContent?.trim()).toBe(
      'Read Value',
    )
    const mapCard = container.querySelector<HTMLElement>(
      `[data-node-id="${mapRes.nodeId}"]`,
    )
    expect(mapCard?.querySelector('.flow-node-kind')?.textContent?.trim()).toBe(
      'Map List',
    )
    const mapTitle = mapCard?.querySelector('.flow-node-title')?.textContent?.trim() ?? ''
    expect(mapTitle).toContain('Expenses')
    expect(mapTitle).not.toMatch(/^Map\b/i)
    const filterCard = container.querySelector<HTMLElement>(
      `[data-node-id="${filterRes.nodeId}"]`,
    )
    expect(filterCard?.querySelector('.flow-node-kind')?.textContent?.trim()).toBe(
      'Filter List',
    )
    const filterTitle =
      filterCard?.querySelector('.flow-node-title')?.textContent?.trim() ?? ''
    expect(filterTitle).toContain('Expenses')
    expect(filterTitle).not.toMatch(/^Filter\b/i)

    // 2. FR-AUTO-273: Open Filter List Hero canvas, verify single contextual Back button, inspect `Keep or Discard`, and flip to Discard
    const openFilterBtn = filterCard?.querySelector<HTMLButtonElement>(
      '.flow-map-open-btn',
    )
    if (!openFilterBtn) throw new Error('expected Filter List open button')
    await fireEvent.click(openFilterBtn)
    expect(container.querySelector('.flow-map-scope-back')).toBeNull()
    expect(
      container.querySelectorAll(
        '.flow-topbar button[aria-label^="Back"], .flow-map-scope-bar button[aria-label^="Back"]',
      ),
    ).toHaveLength(1)
    const backToParentBtn = screen.getByRole('button', {
      name: 'Back to Filter & Concurrency',
    })
    expect(backToParentBtn).toBeInTheDocument()
    const endCard = container.querySelector<HTMLElement>(
      `[data-node-id="${fEnd.id}"]`,
    )
    expect(endCard).not.toBeNull()
    expect(endCard?.querySelector('.flow-node-kind')?.textContent?.trim()).toBe(
      'Filter Output',
    )
    expect(endCard?.textContent).toContain('Keep')
    expect(endCard?.textContent).toContain('Discard')
    if (endCard) await fireEvent.click(endCard)
    await fireEvent.click(screen.getByRole('button', { name: 'Switch to Discard' }))
    expect(screen.getByRole('button', { name: 'Switch to Keep' })).toBeInTheDocument()

    // Clicking the single contextual Back button returns to the root canvas without closing the editor
    await fireEvent.click(backToParentBtn)
    expect(screen.queryByRole('navigation', { name: 'Map scope' })).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Back to the automations' }),
    ).toBeInTheDocument()

    // 3. FR-AUTO-274: Topbar Parallelism select defaults to `single`, updates draft, supports Undo, and saves
    const parallelismSelect = screen.getByRole('combobox', {
      name: 'Parallelism',
    }) as HTMLSelectElement
    expect(parallelismSelect.value).toBe('single')
    await fireEvent.change(parallelismSelect, { target: { value: 'abort_previous' } })
    expect(parallelismSelect.value).toBe('abort_previous')
    expect(onchange.mock.calls.at(-1)?.[0]?.concurrency).toBe('abort_previous')

    await fireEvent.click(screen.getByRole('button', { name: 'Save automation' }))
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

  // FR-AUTO-278, FR-AUTO-280, FR-AUTO-281: Authoring a parameterized plugin trigger
  // visually via TriggerNodeForm and concept-first `+ Trigger` / `+ Value` / `+ Action`
  // palettes separated by plugin section (with no standalone `+ Plugin` button).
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
      const draft = compileFlowToRules({ ...g, name: 'Healthcheck Alert' }, MOCK_EXPRESSION_VALUES)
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

      // FR-AUTO-281: No standalone `+ Plugin` button in the toolbar
      const blockBar = screen.getByRole('toolbar', { name: 'Add blocks' })
      expect(within(blockBar).queryByRole('button', { name: 'Add Plugin' })).toBeNull()

      // Select Trigger n1 -> switch to Plugin trigger -> verify param input, payload fields & card ports
      const trigCard = container.querySelector<HTMLElement>('[data-node-id="n1"]')
      if (!trigCard) throw new Error('expected trigger card n1')
      await fireEvent.click(trigCard)

      // FR-AUTO-293: selecting Plugin trigger enters draft state without prematurely
      // auto-selecting a parameterized trigger or showing an immediate error.
      const pluginTrigBtn = screen.getByRole('button', { name: /Plugin trigger/ })
      await fireEvent.click(pluginTrigBtn)

      const select = screen.getByRole('combobox', { name: 'Plugin trigger' }) as HTMLSelectElement
      expect(select.value).toBe('')
      expect(trigCard).not.toHaveClass('has-error')

      await fireEvent.change(select, { target: { value: `${hcId}.health_changed` } })
      expect(select.value).toBe(`${hcId}.health_changed`)
      expect(
        screen.getByText('Emitted when an endpoint changes health status.'),
      ).toBeInTheDocument()
      // FR-AUTO-293: formatted schema block displays payload fields cleanly; card exposes single `trigger` object port.
      expect(screen.getByText(/healthy/)).toBeInTheDocument()
      expect(
        screen.getByRole('button', { name: /Connect a value to target/i }),
      ).toBeInTheDocument()
      expect(
        trigCard.querySelector('[data-port-side="in"][data-port-id="arg:0"]'),
      ).not.toBeNull()
      expect(trigCard.textContent).toContain('Healthcheck Monitor.health_changed')
      expect(trigCard.textContent).toContain('trigger')
      expect(trigCard.textContent).toContain('target')

      // FR-AUTO-281: `+ Trigger` shows `Triggers` + `Healthcheck Monitor` section
      await fireEvent.click(within(blockBar).getByRole('button', { name: 'Add Trigger' }))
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

      // FR-AUTO-281: `+ Value` shows `Values` + `Healthcheck Monitor` query section
      await fireEvent.click(within(blockBar).getByRole('button', { name: 'Add Value' }))
      const valDialog = screen.getByRole('dialog', { name: 'Add step' })
      expect(
        within(valDialog)
          .getAllByRole('group')
          .map((el) => el.getAttribute('aria-label')),
      ).toEqual(['Values', 'Healthcheck Monitor'])
      expect(
        within(valDialog).getByRole('button', { name: /Healthcheck Monitor\.check_now/ }),
      ).toBeInTheDocument()
      await fireEvent.keyDown(document, { key: 'Escape' })

      // FR-AUTO-281: `+ Action` shows `Write Page Value` + `Slack` command section
      await fireEvent.click(within(blockBar).getByRole('button', { name: 'Add Action' }))
      const actDialog = screen.getByRole('dialog', { name: 'Add step' })
      expect(
        within(actDialog)
          .getAllByRole('group')
          .map((el) => el.getAttribute('aria-label')),
      ).toEqual(['Write Page Value', 'Slack'])
      expect(
        within(actDialog).getByRole('button', { name: /Slack\.post/ }),
      ).toBeInTheDocument()
      await fireEvent.keyDown(document, { key: 'Escape' })

      // FR-AUTO-282: Renaming the plugin in the catalog updates card titles live without breaking the trigger.
      pluginCatalogState.catalog = {
        plugins: pluginCatalogState.catalog.plugins.map((p) =>
          p.id === hcId ? { ...p, name: 'Uptime Watcher' } : p,
        ),
      }
      await waitFor(() => {
        expect(trigCard.textContent).toContain('Uptime Watcher.health_changed')
      })
    } finally {
      pluginCatalogState.catalog = prevCatalog
    }
  })

  // FR-AUTO-288, FR-AUTO-290, FR-AUTO-291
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
                ref: { kind: 'page_value', attrs: { doc: DOC, property: STATUS_PROP } },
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

    // FR-AUTO-292, FR-AUTO-296: Topbar omits the last-run chip; bottom dock holds
    // Runs & Timeline (with Failed badge + run count) and expands without auto-entering a trace.
    expect(container.querySelector('.flow-pill-lastrun')).toBeNull()
    const runsToggle = screen.getByRole('button', { name: /Runs & Timeline/i })
    expect(screen.queryByRole('button', { name: /Rhai & Diagnostics/i })).toBeNull()
    expect(runsToggle.textContent).toContain('Failed')
    expect(runsToggle).toHaveAttribute('aria-expanded', 'false')
    expect(runsToggle.querySelector('.flow-dock-chevron')).not.toBeNull()
    await fireEvent.click(runsToggle)
    expect(runsToggle).toHaveAttribute('aria-expanded', 'true')
    // Expanding the tab does not auto-enter a trace until a run is clicked
    expect(screen.queryByRole('button', { name: 'Exit trace' })).toBeNull()

    const latestRunBtn = container.querySelector<HTMLElement>(
      `[data-run-id="${latestRun.run_id}"]`,
    )
    if (!latestRunBtn) throw new Error('expected latest failed run item')
    await fireEvent.click(latestRunBtn)

    const separator = screen.getByRole('separator', { name: 'Resize bottom panel' })
    expect(separator).toHaveAttribute('aria-valuenow', '280')
    await fireEvent.keyDown(separator, { key: 'ArrowUp' })
    expect(Number(separator.getAttribute('aria-valuenow'))).toBeGreaterThan(280)
    await fireEvent.keyDown(separator, { key: 'Home' })
    expect(separator).toHaveAttribute('aria-valuenow', '180')
    await fireEvent.keyDown(separator, { key: 'Enter' })
    expect(separator).toHaveAttribute('aria-valuenow', '280')

    // FR-AUTO-290, FR-AUTO-296: Latest failed run highlights visited/errored nodes & dims untaken else node
    const thenCard = container.querySelector<HTMLElement>(
      `[data-node-id="${setThen.nodeId}"]`,
    )
    const elseCard = container.querySelector<HTMLElement>(
      `[data-node-id="${setElse.nodeId}"]`,
    )
    const condCard = container.querySelector<HTMLElement>(
      `[data-node-id="${cond.nodeId}"]`,
    )
    expect(thenCard).toHaveClass('trace-visited', 'trace-error', 'trace-focused')
    expect(elseCard).toHaveClass('trace-dimmed')

    // FR-AUTO-296: clicking visited canvas node jumps timeline selection without opening inspector or delete tray
    if (!condCard) throw new Error('expected condition card')
    await fireEvent.click(condCard)
    const condStepRow = container.querySelector('[data-step-index="1"]')
    expect(condStepRow).toHaveAttribute('aria-selected', 'true')
    expect(condCard).toHaveClass('trace-focused')
    expect(container.querySelector('.flow-inspector')).toBeNull()
    expect(condCard.querySelector('.flow-node-hover-tray')).toBeNull()

    // Switching to older run flips path highlighting to the else branch
    const olderRunBtn = container.querySelector<HTMLElement>(
      `[data-run-id="${olderRun.run_id}"]`,
    )
    if (!olderRunBtn) throw new Error('expected older run item')
    await fireEvent.click(olderRunBtn)
    expect(elseCard).toHaveClass('trace-visited', 'trace-ok')
    expect(thenCard).toHaveClass('trace-dimmed')

    // Exit trace clears overlay and minimizes the trace dock
    await fireEvent.click(screen.getByRole('button', { name: 'Exit trace' }))
    expect(elseCard).not.toHaveClass('trace-visited')
    expect(thenCard).not.toHaveClass('trace-dimmed')
    expect(container.querySelector('.flow-dock-collapse')).not.toHaveClass(
      'expanded',
    )
    expect(container.querySelector('.flow-pill-lastrun')).toBeNull()
  })

  // FR-AUTO-290: selecting a timeline step whose block lives inside a nested Map List opens that sub-canvas and focuses the block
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

    // Open Runs & Timeline dock and pick the run -> initially on root canvas
    await fireEvent.click(screen.getByRole('button', { name: /Runs & Timeline/i }))
    const runItem = container.querySelector<HTMLElement>('[data-run-id="run-map-1"]')
    if (!runItem) throw new Error('expected map run item')
    await fireEvent.click(runItem)
    expect(
      container.querySelector(`[data-node-id="${innerTx.nodeId}"]`),
    ).toBeNull()

    // Click the nested Map List step row -> automatically enters Map List sub-canvas and focuses inner block
    const nestedStepRow = container.querySelector<HTMLButtonElement>(
      '[data-step-index="1"]',
    )
    if (!nestedStepRow) throw new Error('expected nested step row')
    await fireEvent.click(nestedStepRow)
    const focusedInner = container.querySelector<HTMLElement>(
      `[data-node-id="${innerTx.nodeId}"]`,
    )
    expect(focusedInner).not.toBeNull()
    expect(focusedInner).toHaveClass('trace-focused')
  })

  // FR-AUTO-293: selecting a plugin with >= 2 commands or queries keeps the
  // Command / Query picker open so authors can pick any function before locking in.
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

      // 1. Select the Plugin Query card -> pick MultiTool -> Query selector remains visible -> pick second_query
      const qCard = container.querySelector<HTMLElement>(`[data-node-id="${qStep.nodeId}"]`)
      if (!qCard) throw new Error('expected query card')
      await fireEvent.click(qCard)
      await fireEvent.change(screen.getByRole('combobox', { name: 'Plugin' }), {
        target: { value: '0190f5c2-0000-7000-8000-000000000777' },
      })
      const querySelect = screen.getByRole('combobox', { name: 'Query' })
      expect(querySelect).toBeInTheDocument()
      await fireEvent.change(querySelect, { target: { value: 'second_query' } })
      expect(
        screen.getByRole('complementary').querySelector('.flow-ref-summary')
          ?.textContent?.trim(),
      ).toBe('MultiTool.second_query')

      // 2. Select the Plugin Call card -> pick MultiTool -> Command selector remains visible -> pick second_cmd
      const cCard = container.querySelector<HTMLElement>(`[data-node-id="${cStep.nodeId}"]`)
      if (!cCard) throw new Error('expected call card')
      await fireEvent.click(cCard)
      await fireEvent.change(screen.getByRole('combobox', { name: 'Plugin' }), {
        target: { value: '0190f5c2-0000-7000-8000-000000000777' },
      })
      const cmdSelect = screen.getByRole('combobox', { name: 'Command' })
      expect(cmdSelect).toBeInTheDocument()
      await fireEvent.change(cmdSelect, { target: { value: 'second_cmd' } })
      expect(
        screen.getByRole('complementary').querySelector('.flow-ref-summary')
          ?.textContent?.trim(),
      ).toBe('MultiTool.second_cmd')
    } finally {
      pluginCatalogState.catalog = prevCatalog
    }
  })

  // FR-AUTO-299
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

    // Expand Runs & Timeline dock and select the recorded run.
    const runsToggle = screen.getByRole('button', { name: /Runs & Timeline/i })
    await fireEvent.click(runsToggle)
    const runOption = within(
      screen.getByRole('listbox', { name: 'Recent runs' }),
    ).getByRole('option')
    await fireEvent.click(runOption)

    // Open the Map #Tags inner flow canvas while trace is active.
    const openMapBtn = container.querySelector<HTMLButtonElement>(
      `[data-node-id="${mapStep.nodeId}"] .flow-map-open-btn`,
    )
    if (!openMapBtn) throw new Error('expected Open map button')
    await fireEvent.click(openMapBtn)

    await waitFor(() => {
      expect(
        container.querySelector('.flow-map-scope-bar'),
      ).toBeInTheDocument()
    })

    // Opening inner scope while tracing must NOT open the node editor inspector.
    expect(container.querySelector('.flow-inspector')).toBeNull()

    // Scope bar shows the parent Map List's trace timing pill via shared Chip
    // with accessible "Ran · " status prefix.
    const scopeTracePill = container.querySelector('.flow-map-scope-trace')
    expect(scopeTracePill).not.toBeNull()
    expect(scopeTracePill).toHaveAttribute('data-tone', 'good')
    expect(scopeTracePill).toHaveTextContent('Ran · 132 µs')

    // Inner blocks render green visited styling and their per-block duration badges.
    const upperCard = container.querySelector<HTMLElement>(
      `[data-node-id="${upper.nodeId}"]`,
    )
    if (!upperCard) throw new Error('expected inner Uppercase card')
    expect(upperCard).toHaveClass('trace-visited')
    expect(upperCard).toHaveClass('trace-ok')
    expect(upperCard.querySelector('.flow-trace-badge')).toHaveTextContent(
      '112 µs',
    )

    // Clicking the inner Uppercase card synchronizes the timeline & Step Detail inspector.
    await fireEvent.click(upperCard)
    await waitFor(() => {
      const upperRow = container.querySelector<HTMLElement>(
        `[data-step-node-id="${upper.nodeId}"]`,
      )
      expect(upperRow).toHaveAttribute('aria-selected', 'true')
    })
    expect(
      screen.getByRole('region', { name: 'Step details' }),
    ).toHaveTextContent('ALPHA')

    // External `mapPath` route-sync (browser Back/Forward or global topbar
    // breadcrumb) during an active trace must NOT set `selectedNodeId` or pop
    // open FlowInspector when exiting trace.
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

    // Verify `.flow-map-scope-trace` displays explicit non-color status text
    // for `error` (with duration) and `skipped` (even with `duration_us: 0`).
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
    await fireEvent.click(screen.getByRole('button', { name: /Runs & Timeline/i }))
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

  // FR-AUTO-301, FR-AUTO-302, FR-AUTO-303, FR-AUTO-306, FR-AUTO-308:
  // Inspector renders Comments/Poll domain trigger selectors, payload schema preview,
  // poll deadline server hint (`aria-describedby`), and append-only Comments write gate.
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
        likes: { name: 'likes', type: 'list' as const, item_type: 'user' as const },
        dislikes: { name: 'dislikes', type: 'list' as const, item_type: 'user' as const },
        like_count: { name: 'like_count', type: 'integer' as const },
        dislike_count: { name: 'dislike_count', type: 'integer' as const },
        reactions: { name: 'reactions', type: 'dict' as const },
        reaction_count: { name: 'reaction_count', type: 'integer' as const },
      },
      source: { kind: 'comments' as const, label: 'Discussion', block: COMMENTS_ID },
    }
    const pollHandle = {
      kind: 'object' as const,
      fields: {
        question: { name: 'question', block: POLL_ID, type: 'string' as const },
        multiple: { name: 'multiple', block: POLL_ID, type: 'boolean' as const },
        deadline: { name: 'deadline', block: POLL_ID, type: 'string' as const },
        closed: { name: 'closed', block: POLL_ID, type: 'boolean' as const },
        total_votes: { name: 'total_votes', block: POLL_ID, type: 'integer' as const },
        voter_count: { name: 'voter_count', block: POLL_ID, type: 'integer' as const },
        voters: { name: 'voters', block: POLL_ID, type: 'list' as const, item_type: 'user' as const },
        options: { name: 'options', block: POLL_ID, type: 'list' as const, item_type: 'dict' as const },
      },
      source: { kind: 'poll' as const, label: 'Lunch spot?', block: POLL_ID },
    }
    const pollClosedHandle = {
      kind: 'property' as const,
      name: 'closed',
      block: POLL_ID,
      type: 'boolean' as const,
      source: { kind: 'poll_field' as const, label: 'Lunch spot? › Closed', block: POLL_ID },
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

      // 1. Poll trigger card renders a poll ref chip cleanly separated from its event suffix,
      // and its inspector shows all 4 poll domain events, server deadline hint via aria-describedby,
      // and payload schema (`FR-AUTO-304`, `FR-AUTO-305`, `FR-AUTO-308`).
      const trigCard = container.querySelector<HTMLElement>(
        '[data-node-id="n1"]',
      )
      if (!trigCard) throw new Error('expected trigger card')
      const pollChip = trigCard.querySelector<HTMLElement>(
        '[data-ref-kind="poll"]',
      )
      expect(pollChip).toBeInTheDocument()
      expect(pollChip?.textContent?.trim()).toBe('#Poll: Lunch spot?')
      expect(trigCard.textContent ?? '').toContain('deadline reached')
      await fireEvent.click(trigCard)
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
      expect(trigInspector.textContent ?? '').toMatch(/Runs once on the server/i)
      expect(
        within(trigInspector).getByLabelText('Event payload output schema'),
      ).toBeInTheDocument()

      // 2. Comments ref card renders a comments ref chip and inspector exposes `Add item` (append) and hides `Set`.
      const commentsCard = container.querySelector<HTMLElement>(
        `[data-node-id="${commentsStep.nodeId}"]`,
      )
      if (!commentsCard) throw new Error('expected comments ref card')
      const commentsChip = commentsCard.querySelector<HTMLElement>(
        '[data-ref-kind="comments"]',
      )
      expect(commentsChip).toBeInTheDocument()
      expect(commentsChip?.textContent?.trim()).toBe('#Comments: Discussion')
      await fireEvent.click(commentsCard)
      const commentsInspector = screen.getByRole('complementary', {
        name: /Inspector:/,
      })
      expect(commentsInspector).toHaveTextContent('Add item')
      expect(commentsInspector).not.toHaveTextContent('Not connected (read-only)')

      // 3. `+ Action` palette exposes BOTH append-only `#Comments` and settable `Poll › Closed` under Write Page Value.
      await fireEvent.click(screen.getByRole('button', { name: 'Add Action' }))
      const actionDialog = screen.getByRole('dialog', { name: 'Add step' })
      expect(actionDialog.textContent ?? '').toContain('Discussion')
      expect(actionDialog.textContent ?? '').toContain('Poll: Lunch spot? › Closed')
    } finally {
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })

  // FR-AUTO-308: `FlowRefText` keeps `"closed"` inside poll names unless at event-suffix boundary,
  // and `TriggerNodeForm` keeps a stored device poll event visible when a plugin call narrows valid kinds.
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
        voters: { name: 'voters', block: POLL_ID, type: 'list', item_type: 'user' },
        options: { name: 'options', block: POLL_ID, type: 'list', item_type: 'dict' },
      },
      source: { kind: 'poll', label: 'Poll: Keep office closed Friday?', block: POLL_ID },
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
      // Switch the poll trigger back to a device event while the plugin call stays wired downstream.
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

      const trigCard = container.querySelector<HTMLElement>('[data-node-id="n1"]')
      if (!trigCard) throw new Error('expected trigger card')
      const pollChip = trigCard.querySelector<HTMLElement>('[data-ref-kind="poll"]')
      expect(pollChip?.textContent?.trim()).toBe('#Poll: Keep office closed Friday?')
      expect(trigCard.textContent ?? '').toContain('vote added')

      await fireEvent.click(trigCard)
      const trigInspector = screen.getByRole('complementary', { name: /Inspector:/ })
      const whenSelect = within(trigInspector).getByRole('combobox', {
        name: 'When',
      }) as HTMLSelectElement
      // Stored `vote_added` stays visible alongside `deadline` so the author can switch cleanly.
      expect(whenSelect.value).toBe('vote_added')
      expect([...whenSelect.options].map((o) => o.value)).toEqual(['vote_added', 'deadline'])
    } finally {
      pluginCatalogState.catalog = prevCatalog
      vi.mocked(pageExpressionValues).mockReturnValue(baseValues)
    }
  })
})
