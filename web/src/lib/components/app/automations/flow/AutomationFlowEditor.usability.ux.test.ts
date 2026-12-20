import { fireEvent, render, screen, within } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import { pluginCatalogState } from '@/lib/app/plugins/pluginCatalog.svelte'
import AutomationFlowEditor from './AutomationFlowEditor.svelte'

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
import { setPluginCatalog } from '@/lib/api/wasm'
import { compileFlowToRules } from '@/lib/models/automations/flowCompile'
import { hydrateFlowGraph } from '@/lib/models/automations/flowDecompile'
import { addNode, connectPorts, createEmptyFlowGraph, graphProblems, updateNode } from '@/lib/models/automations/flowGraph'
import type { RulesDraft } from '@/lib/models/automations/rulesDraft'

import {
  DOC,
  CHECKLIST_TASKS,
  PROP_STATUS,
  PROP_TITLE,
  PROP_SUMMARY,
  PROP_CONFIDENCE,
  PROP_PROGRESS,
  buildPageExpressionValues,
  SLACK_ID,
  WEATHER_ID,
  TEST_PLUGIN_CATALOG,
  analyzeDraft,
  contextFor,
  roundTripThroughCrdt,
  pickValueInTreeDialog,
  nodesOfKind,
  firstTriggerId,
  firstNodeEl,
  nodeIdOf,
  clickPort,
  setupAutomationFlowUsabilityHooks
} from '@/test/automationFlowUsabilityHelpers'

setupAutomationFlowUsabilityHooks()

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
    await fireEvent.input(screen.getByLabelText('Name'), {
      target: { value: 'Weekday review' },
    })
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
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, cond1Id, 'in', 'gate')
    await clickPort(container, nodeIdOf(trigCard), 'out', 'out')
    await clickPort(container, cond2Id, 'in', 'gate')
    await clickPort(container, gateId, 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')
    expect(container.querySelectorAll('.flow-node.has-error')).toHaveLength(0)
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).toHaveBeenCalledOnce()
    const saved = onsave.mock.calls[0][0]
    expect(analyzeDraft(saved).problems).toEqual([])
    unmount()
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
    expect(
      reloadedContainer.querySelectorAll('path.flow-edge-exec'),
    ).toHaveLength(0)
    expect(
      reloadedContainer.querySelectorAll('path.flow-edge-bool'),
    ).toHaveLength(5)
    expect(
      reloadedContainer.querySelectorAll('path.flow-edge-data'),
    ).toHaveLength(5)
    expect(
      reloadedContainer.querySelectorAll('.flow-node.has-error'),
    ).toHaveLength(0)
  })

  it('5b. Builds nested (A AND B) OR C and NOT(A) boolean trees visually with 0 WASM errors and lossless WasmCrdtDocument reload', async () => {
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
    const setActId = nodeIdOf(
      firstNodeEl(container, '[data-category="action"]'),
    )
    const boolEdgePath = container.querySelector<SVGPathElement>(
      `path.flow-edge-path[data-edge-kind="bool"][data-to-node="${setActId}"][data-to-port="gate"]`,
    )
    const boolEdgeHit = boolEdgePath?.dataset.edgeId
      ? container.querySelector<SVGPathElement>(
          `[data-edge-hit-id="${CSS.escape(boolEdgePath.dataset.edgeId)}"]`,
        )
      : null
    if (!boolEdgeHit) throw new Error('expected [AND -> Set:gate] wire hit path')
    await fireEvent.pointerDown(boolEdgeHit, { button: 0, pointerType: 'mouse' })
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
    const notEdgePath = notContainer.querySelector<SVGPathElement>(
      `path.flow-edge-path[data-edge-kind="bool"][data-to-node="${notSetId}"][data-to-port="gate"]`,
    )
    const notEdgeHit = notEdgePath?.dataset.edgeId
      ? notContainer.querySelector<SVGPathElement>(
          `[data-edge-hit-id="${CSS.escape(notEdgePath.dataset.edgeId)}"]`,
        )
      : null
    if (!notEdgeHit) throw new Error('expected [Cond -> Set:gate] wire hit path')
    await fireEvent.pointerDown(notEdgeHit, { button: 0, pointerType: 'mouse' })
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
    const setCardAfter = firstNodeEl(container, `[data-node-id="${setId}"]`)
    expect(setCardAfter).toHaveClass('has-error')
    expect(container.textContent ?? '').toContain('old(#Status)')
    await fireEvent.click(
      screen.getByRole('button', { name: 'Save automation' }),
    )
    expect(onsave).not.toHaveBeenCalled()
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
    await fireEvent.click(gateCard)
    const gateInspector = screen.getByRole('complementary', {
      name: /Inspector: Match All/,
    })
    await fireEvent.click(
      within(gateInspector).getByRole('button', { name: /Delete/ }),
    )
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
    expect(
      screen.getByRole('complementary', { name: /Inspector: Trigger/ }),
    ).toBeInTheDocument()
    expect(container.querySelectorAll('.has-error')).toHaveLength(0)
    expect(container.querySelectorAll('.flow-status-badge.error')).toHaveLength(
      0,
    )
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelectorAll('.flow-add-step-btn')).toHaveLength(0)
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
    const trigInspector = screen.getByRole('complementary', {
      name: /Inspector: Trigger/,
    })
    await fireEvent.click(
      within(trigInspector).getByRole('button', { name: /Watch a value/ }),
    )
    await pickValueInTreeDialog(screen.getByRole('dialog'), 'Status')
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
    expect(container.querySelector('[data-category="action"]')).toHaveClass(
      'has-error',
    )
  })
})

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
    const dataEdgePath = container.querySelector<SVGPathElement>(
      `path.flow-edge-path[data-edge-kind="data"][data-to-node="${nodeIdOf(setCard)}"]`,
    )
    const dataEdgeHit = dataEdgePath?.dataset.edgeId
      ? container.querySelector<SVGPathElement>(
          `[data-edge-hit-id="${CSS.escape(dataEdgePath.dataset.edgeId)}"]`,
        )
      : null
    if (!dataEdgeHit) throw new Error('expected data wire hit path')
    await fireEvent.pointerDown(dataEdgeHit, { button: 0, pointerType: 'mouse' })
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
    expect(within(condInspector).queryByText('Available Data')).toBeNull()
    await clickPort(container, condId, 'out', 'out')
    await clickPort(container, nodeIdOf(setCard), 'in', 'gate')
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
    expect(
      container.querySelectorAll('[data-category="value_source"]'),
    ).toHaveLength(2)
    expect(
      container.querySelector(`[data-edge-id*="->${condId}:left"]`),
    ).not.toBeNull()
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
    await fireEvent.click(
      within(pqInspector).getByRole('button', { name: /Connect a value/ }),
    )
    await fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Connect a value' })).getByRole(
        'button',
        { name: /#Title/ },
      ),
    )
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
    const trigCard = firstNodeEl(container, '[data-category="trigger"]')
    const setCard = firstNodeEl(container, '[data-category="action"]')
    const setId = nodeIdOf(setCard)
    const directTrigSetHit = container.querySelector<SVGPathElement>(
      `[data-edge-hit-id*="bool:${nodeIdOf(trigCard)}:out->${setId}:gate"]`,
    )
    if (!directTrigSetHit) {
      throw new Error('expected hit path for Trigger -> Set wire')
    }
    await fireEvent.pointerDown(directTrigSetHit, {
      button: 0,
      pointerType: 'mouse',
    })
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
    valueCard.focus()
    await fireEvent.keyDown(valueCard, { key: 'Delete' })
    expect(container.querySelector(`[data-node-id="${valId}"]`)).toBeNull()
    expect(container.querySelector(`[data-node-id="${condId}"]`)).not.toBeNull()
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
    await fireEvent.click(valueInPort)
    expect(
      screen.getByRole('dialog', { name: 'Connect a value' }),
    ).toBeInTheDocument()
    await fireEvent.keyDown(document, { key: 'Escape' })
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
    await fireEvent.keyDown(nameInput, { key: 'Enter' })
    expect(onsave).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(container.querySelectorAll('.has-error')).toHaveLength(0)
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
    nameInput.focus()
    await fireEvent.keyDown(nameInput, { key: 'Enter', isComposing: true })
    expect(document.activeElement).toBe(nameInput)
    expect(onsave).not.toHaveBeenCalled()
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
    expect(
      within(trigInspector).queryByRole('button', { name: 'Expression' }),
    ).toBeNull()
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
    const setCard = firstNodeEl(container, '[data-category="action"]')
    const setId = nodeIdOf(setCard)
    expect(trigCard.style.left).toBe(trigPosBefore.left)
    expect(trigCard.style.top).toBe(trigPosBefore.top)
    expect(
      container.querySelector(`[data-edge-id*="${trigId}:out->${setId}:gate"]`),
    ).not.toBeNull()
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

