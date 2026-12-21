import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'
import { buildPageExpressionValues } from '@/test/automationFlowUsabilityHelpers'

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
    pageExpressionValues: vi.fn((forEach: string | null) =>
      buildPageExpressionValues(forEach),
    ),
    pageBlock: vi.fn(() => null),
  }
})
import type { PluginCatalog } from '@/lib/api/plugins'
import { checkExpressionDoc, completeExpressionDoc, expressionPmFromXml, importExpressionText, setPluginCatalog } from '@/lib/api/wasm'
import { compileFlowToRules } from '@/lib/models/automations/flowCompile'
import { addNode, connectPorts, createEmptyFlowGraph, graphProblems, MAX_EVENTS, MAX_FLOW_NODES, MAX_RULES, updateNode } from '@/lib/models/automations/flowGraph'
import type { RulesDraft } from '@/lib/models/automations/rulesDraft'

import {
  DOC,
  OTHER_DOC,
  PROP_REMOTE,
  CHECKLIST_TASKS,
  PROP_STATUS,
  PROP_SUMMARY,
  PROP_PROGRESS,
  PROP_TAGS,
  SLACK_ID,
  WEATHER_ID,
  TEST_PLUGIN_CATALOG,
  analyzeDraft,
  contextFor,
  roundTripThroughCrdt,
  pickValueInTreeDialog,
  firstTriggerId,
  clickPort,
  setupAutomationFlowUsabilityHooks
} from '@/test/automationFlowUsabilityHelpers'
import {
  canvasEdges,
  canvasErrorNodes,
  canvasMapNodes,
  canvasNodes,
  canvasNodesByCategory,
  clickCanvasEdge,
  clickCanvasMapOpen,
  clickCanvasNode,
  dragCanvasPortToWorld,
  hasCanvasNodeError,
  requireCanvasNode,
} from '@/test/flowCanvasTestHelpers'

setupAutomationFlowUsabilityHooks()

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
    const condNode = canvasNodesByCategory(container, 'condition')[0]
    if (!condNode) throw new Error('expected condition node')
    await clickCanvasNode(container, condNode.id)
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
    expect(within(condInspector).queryByLabelText('Compare to')).toBeNull()
    await fireEvent.click(
      within(condInspector).getByRole('button', {
        name: /Connect a value to Compare to/,
      }),
    )
    const picker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(within(picker).queryByRole('option', { name: /\bStatus\b/ })).toBeNull()
    expect(within(picker).queryByRole('option', { name: /^today / })).toBeNull()
    expect(
      within(picker).getByRole('option', { name: /\bProgress\b/ }),
    ).toBeInTheDocument()
    expect(
      within(picker).getByRole('option', { name: /New int value/ }),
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
    const setNode = canvasNodesByCategory(container, 'action')[0]
    if (!setNode) throw new Error('expected action node')
    const setId = setNode.id
    await clickCanvasNode(container, setId)
    const setInspector = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    expect(within(setInspector).queryByText('Available Data')).toBeNull()
    expect(
      within(setInspector).queryByRole('button', { name: /If \/ Else/i }),
    ).toBeNull()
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
    await clickCanvasNode(container, setId)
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
    expect(
      within(picker).queryByRole('option', { name: /\bStatus\b/ }),
    ).toBeNull()
    expect(
      within(picker).getByRole('option', { name: /New int value/ }),
    ).toBeInTheDocument()
    await fireEvent.click(
      within(picker).getByRole('option', { name: /\bProgress\b/ }),
    )
    await clickCanvasNode(container, setId)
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
    await clickCanvasNode(container, setId)
    const setInspectorAfter = screen.getByRole('complementary', {
      name: /Inspector: Set #Progress/,
    })
    const wiredRow = setInspectorAfter.querySelector(
      '.flow-wired-pill-row.incompatible',
    )
    expect(wiredRow).not.toBeNull()
    expect(hasCanvasNodeError(container, setId)).toBe(true)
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
        'option',
        { name: /\bProgress\b/ },
      ),
    )
    const setCard = canvasNodesByCategory(container, 'value_source')[0]
    if (!setCard) throw new Error('expected value_source node')
    const setCardId = setCard.id
    const newSetInspector = screen.getByRole('complementary', {
      name: /Inspector: #Progress/,
    })
    await fireEvent.click(
      within(newSetInspector).getByRole('button', { name: /Connect a value/ }),
    )
    const intPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(intPicker).queryByRole('option', { name: /^today / }),
    ).toBeNull()
    expect(
      within(intPicker).queryByRole('option', { name: /^now / }),
    ).toBeNull()
    await fireEvent.click(
      within(intPicker).getByRole('option', {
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
    await clickCanvasNode(container, setCardId)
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
        'option',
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

    const setNode = canvasNodesByCategory(container, 'action')[0]
    if (!setNode) throw new Error('expected action node')
    await clickCanvasNode(container, setNode.id)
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
    expect(
      within(picker).queryByRole('option', { name: /\bStatus\b/ }),
    ).toBeNull()
    expect(
      within(picker).getByRole('option', { name: /\bProgress\b/ }),
    ).toBeInTheDocument()
    expect(
      within(picker).getByRole('option', { name: /New int value/ }),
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

    const appendNode = canvasNodesByCategory(container, 'action')[0]
    if (!appendNode) throw new Error('expected append action node')
    const appendId = appendNode.id
    await clickCanvasNode(container, appendId)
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
    expect(
      within(appendPicker).queryByRole('option', { name: /\bProgress\b/ }),
    ).toBeNull()
    expect(
      within(appendPicker).getByRole('option', { name: /New string value/ }),
    ).toBeInTheDocument()
    await fireEvent.click(
      within(appendPicker).getByRole('option', {
        name: /#Status string Triggered value/,
      }),
    )
    await clickCanvasNode(container, appendId)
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
    expect(hasCanvasNodeError(container, appendId)).toBe(true)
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

    const txNode = canvasNodesByCategory(container, 'transform')[0]
    expect(txNode).toBeDefined()
    const txSummaryText = [
      txNode.title,
      txNode.displayTitle,
      txNode.outputTypeLabel ?? '',
      ...Object.values(txNode.portTypeLabels),
    ].join(' ')
    expect(txSummaryText).toMatch(/text|string/i)

    const setNode = canvasNodesByCategory(container, 'action')[0]
    expect(setNode).toBeDefined()
    expect(hasCanvasNodeError(container, setNode.id)).toBe(true)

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

    const setNode = canvasNodesByCategory(container, 'action')[0]
    if (!setNode) throw new Error('expected action node')
    const setId = setNode.id
    expect(hasCanvasNodeError(container, setId)).toBe(false)
    await clickPort(container, setId, 'in', 'set')
    const pickerBefore = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(pickerBefore).getByRole('option', {
        name: /old\(#Status\)/,
      }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })
    const trig1Node = canvasNodesByCategory(container, 'trigger')[0]
    if (!trig1Node) throw new Error('expected trigger node')
    const trig1Id = trig1Node.id
    await clickCanvasNode(container, trig1Id)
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
    const allTriggers = canvasNodesByCategory(container, 'trigger')
    expect(allTriggers).toHaveLength(2)
    const trig2Node = allTriggers.find((n) => n.id !== trig1Id)
    if (!trig2Node) throw new Error('expected 2nd trigger node')
    await clickPort(container, trig2Node.id, 'out', 'out')
    await clickPort(container, setId, 'in', 'gate')
    expect(hasCanvasNodeError(container, setId)).toBe(true)
    expect(
      canvasNodes(container)
        .map((n) => `${n.title} ${n.displayTitle}`)
        .join(' '),
    ).toMatch(/old\(#Status\)/)
    await clickCanvasNode(container, setId)
    const setInspectorAfter = screen.getByRole('complementary', {
      name: /Inspector: Set #Summary/,
    })
    expect(setInspectorAfter.textContent ?? '').toMatch(/issues? on this step/i)
    await clickPort(container, setId, 'in', 'set')
    const pickerAfter = screen.getByRole('dialog', { name: 'Connect a value' })
    expect(
      within(pickerAfter).queryByRole('option', {
        name: /old\(#Status\)/,
      }),
    ).toBeNull()
    await fireEvent.keyDown(document, { key: 'Escape' })
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
    await clickCanvasNode(container, trig2Node.id)
    const trigInspector2 = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trigInspector2).getByRole('button', { name: 'Delete Trigger' }),
    )
    expect(hasCanvasNodeError(container, setId)).toBe(false)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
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
    const mapNode = canvasMapNodes(container)[0]
    if (!mapNode) throw new Error('expected map_list node')
    expect(hasCanvasNodeError(container, mapNode.id)).toBe(false)
    expect(container.querySelector('.flow-loop-container')).toBeNull()

    await clickPort(container, mapNode.id, 'in', 'list')
    const listPicker = screen.getByRole('dialog', { name: 'Connect a value' })
    const removedOpt = within(listPicker).getByRole('option', {
      name: /removed\(#Checklist: Tasks\)/,
    })
    await fireEvent.click(removedOpt)
    expect(hasCanvasNodeError(container, mapNode.id)).toBe(false)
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

    const mapNode = canvasMapNodes(container)[0]
    if (!mapNode) throw new Error('expected map_list node')
    await clickCanvasMapOpen(container, mapNode.id)
    expect(
      screen.getByRole('navigation', { name: 'Map scope' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add Action' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    await fireEvent.click(screen.getByRole('button', { name: 'Add Transform' }))
    const palette = screen.getByRole('dialog', { name: 'Add step' })
    const nestedMapBtn = within(palette).getByRole('button', {
      name: /^Map List/,
    })
    expect(nestedMapBtn).not.toHaveAttribute('aria-disabled', 'true')
    await fireEvent.click(nestedMapBtn)
    expect(canvasMapNodes(container)).toHaveLength(1)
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

    const mapNode = canvasMapNodes(container)[0]
    if (!mapNode) throw new Error('expected map_list node')
    await clickCanvasMapOpen(container, mapNode.id)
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

    const [set0, set1] = canvasNodesByCategory(container, 'action')
    expect(set0?.collision).toBe(true)
    expect(set1?.collision).toBe(true)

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

    const allowedTrig = canvasNodesByCategory(allowedContainer, 'trigger')[0]
    expect(allowedTrig).toBeDefined()
    expect(hasCanvasNodeError(allowedContainer, allowedTrig.id)).toBe(false)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsaveAllowed).toHaveBeenCalledTimes(1)
    unmountAllowed()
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

    const cycleTrig = canvasNodesByCategory(container, 'trigger')[0]
    expect(cycleTrig).toBeDefined()
    expect(hasCanvasNodeError(container, cycleTrig.id)).toBe(true)

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('1h. Plugin Call rules (FR-AUTO-133): blocked under value trigger, allowed & saveable under schedule, and switching trigger is guarded', async () => {
    pluginCatalogState.catalog = TEST_PLUGIN_CATALOG
    setPluginCatalog(JSON.stringify(TEST_PLUGIN_CATALOG))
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

    const valTrig = canvasNodesByCategory(valContainer, 'trigger')[0]
    if (!valTrig) throw new Error('expected value trigger node')
    await dragCanvasPortToWorld(
      valContainer,
      valTrig.id,
      'out',
      'out',
      valTrig.x + valTrig.width + 220,
      valTrig.y + 40,
    )
    const pal = screen.getByRole('dialog', { name: 'Connect new block' })
    const callOpt = within(pal).getByRole('button', { name: /Slack\.post/ })
    expect(callOpt).toHaveAttribute('aria-disabled', 'true')
    expect(callOpt.textContent ?? '').toMatch(/FR-AUTO-133|scheduled/i)
    unmount()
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
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(
      onsave,
      'Valid scheduled Plugin Call must pass real WASM analysis and Save!',
    ).toHaveBeenCalledOnce()
    const trigNode = canvasNodesByCategory(container, 'trigger')[0]
    if (!trigNode) throw new Error('expected scheduled trigger node')
    await clickCanvasNode(container, trigNode.id)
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

    expect(canvasErrorNodes(container).length).toBeGreaterThan(0)

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
    const inspector = container.querySelector('.flow-inspector')
    expect(inspector?.textContent ?? '').toMatch(/a schedule can use only/i)
  })

  it('1j. Untargeted actions, empty triggers, incomplete conditions, and empty Plugin Call params block Save with jump-to-node focus', async () => {
    pluginCatalogState.catalog = TEST_PLUGIN_CATALOG
    setPluginCatalog(JSON.stringify(TEST_PLUGIN_CATALOG))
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
    const untargetedAction = canvasNodesByCategory(container, 'action')[0]
    if (!untargetedAction) throw new Error('expected untargeted action')
    await clickCanvasNode(container, untargetedAction.id)
    expect(requireCanvasNode(container, untargetedAction.id).selected).toBe(true)
    const actInspectorA = container.querySelector('.flow-inspector')
    expect(actInspectorA?.textContent ?? '').toMatch(/pick what it writes to/i)
    unmount()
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
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const condB = canvasNodesByCategory(cB, 'condition')[0]
    const setB = canvasNodesByCategory(cB, 'action')[0]
    if (!condB || !setB) throw new Error('expected condition and action nodes')
    await clickPort(cB, condB.id, 'out', 'out')
    await clickPort(cB, setB.id, 'in', 'gate')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(
      onsaveB,
      'Save must NOT succeed and silently drop an empty Condition node!',
    ).not.toHaveBeenCalled()

    await clickCanvasNode(cB, condB.id)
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
      within(picker).getByRole('option', {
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
        'option',
        { name: /Slack\.post/ },
      ),
    )
    const schedTrigId = canvasNodesByCategory(callContainer, 'trigger')[0]?.id
    const callNodeId = canvasNodesByCategory(callContainer, 'plugin')[0]?.id
    if (!schedTrigId || !callNodeId) {
      throw new Error('expected trigger and plugin call nodes')
    }
    await clickPort(callContainer, schedTrigId, 'out', 'out')
    await clickPort(callContainer, callNodeId, 'in', 'gate')
    const callSaveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(callSaveBtn)
    expect(onsave).not.toHaveBeenCalled()
    expect(callSaveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('1j-iii. Incomplete second atomic Condition or incomplete Filter Rows predicate must NOT be silently dropped on Save', async () => {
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
    const boolEdge = canvasEdges(container).find((e) => e.kind === 'bool')
    if (!boolEdge) {
      throw new Error('expected Condition -> Set:gate wire')
    }
    await clickCanvasEdge(container, boolEdge.id)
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
    const gateCard = canvasNodesByCategory(container, 'logic_gate')[0]
    expect(gateCard).toBeDefined()
    const cond1Id = canvasNodesByCategory(container, 'condition')[0]?.id
    if (!cond1Id) throw new Error('expected 1st Condition node')
    await fireEvent.click(screen.getByRole('button', { name: 'Add Condition' }))
    const cond2Node = canvasNodesByCategory(container, 'condition').find(
      (n) => n.id !== cond1Id,
    )
    if (!cond2Node) throw new Error('expected 2nd Condition card')
    await clickPort(container, cond2Node.id, 'out', 'out')
    await clickPort(container, gateCard.id, 'in', 'in:1')

    const saveBtn = screen.getByRole('button', { name: 'Save automation' })
    await fireEvent.click(saveBtn)
    expect(
      onsave,
      'Save must NOT succeed while Condition 2 is empty/incomplete and silently drop it!',
    ).not.toHaveBeenCalled()
    expect(saveBtn).toHaveClass('save-error')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(requireCanvasNode(container, cond2Node.id).selected).toBe(true)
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

      const badAction = canvasNodesByCategory(container, 'action')[0]
      expect(badAction).toBeDefined()
      expect(hasCanvasNodeError(container, badAction.id)).toBe(true)
      expect(
        screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
      ).toBeNull()
      await fireEvent.click(
        screen.getByRole('button', { name: 'Save automation' }),
      )
      expect(onsave).not.toHaveBeenCalled()
      unmount()
    }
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
    const hugeSet = canvasNodesByCategory(hugeContainer, 'action')[0]
    if (!hugeSet) throw new Error('expected huge action node')
    await clickCanvasNode(hugeContainer, hugeSet.id)
    expect(
      screen.queryByRole('button', { name: /Rhai & Diagnostics/ }),
    ).toBeNull()
    unmountHuge()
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
    const arbSet = canvasNodesByCategory(arbContainer, 'action')[0]
    const arbTrig = canvasNodesByCategory(arbContainer, 'trigger')[0]
    if (!arbSet || !arbTrig) throw new Error('expected action and trigger')
    await clickCanvasNode(arbContainer, arbSet.id)
    await clickCanvasNode(arbContainer, arbTrig.id)
    await clickCanvasNode(arbContainer, arbSet.id)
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

    const maxTrig = canvasNodesByCategory(maxContainer, 'trigger')[0]
    if (!maxTrig) throw new Error('expected trigger node')
    await clickCanvasNode(maxContainer, maxTrig.id)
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
    expect(screen.queryByRole('button', { name: /Add rule/i })).toBeNull()
  })
})

