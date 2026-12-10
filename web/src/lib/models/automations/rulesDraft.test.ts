import { describe, expect, it } from 'vitest'
import {
  formatTraceDuration,
  formatTraceOffset,
  parseAutomationTraces,
  safeIsoTimestamp,
} from './automations'
import {
  automationFromRulesDraft,
  newAction,
  newRulesDraft,
  rulesDraftFromAutomation,
  untargeted,
  withTargetsOnly,
} from './rulesDraft'

const DOC = '0190a000-0000-7000-8000-00000000d0c1'
const STATUS = '0190a000-0000-7000-8000-00000000a001'
const header = `<expression v="1"><value doc="${DOC}" property="${STATUS}"/>.changed</expression>`
const value = '<expression v="1"><template>Done</template></expression>'

describe('rulesDraft (DR-0074 package P3)', () => {
  it('stores only shape 2 keys, a rule with no header without one, and no empty condition', () => {
    const draft = newRulesDraft('a')
    draft.name = 'Close when done'
    const rule = draft.rules[0]
    if (!rule) throw new Error('a new draft holds one rule')
    rule.if = ['', header]
    rule.actions = [
      { kind: 'set', target: { doc: DOC, property: STATUS }, value },
    ]
    draft.rules.push({ on: header, if: [], actions: [newAction('for_each')] })
    const stored = automationFromRulesDraft(draft) as unknown as Record<
      string,
      unknown
    >
    expect(Object.keys(stored).sort()).toEqual(['enabled', 'name', 'rules'])
    expect(stored.rules).toEqual([
      {
        if: [header],
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0071); a stored rule is no thenable.
        then: [
          {
            kind: 'set',
            target: { value: { doc: DOC, property: STATUS } },
            value,
          },
        ],
      },
      {
        on: header,
        if: [],
        // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0071); a stored rule is no thenable.
        then: [
          {
            kind: 'for_each',
            list: '<expression v="1"/>',
            item: 'item',
            // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0071); a stored rule is no thenable.
            then: [],
          },
        ],
      },
    ])
  })

  it('reads what it stores back, empty expressions as empty fields', () => {
    const draft = newRulesDraft('a')
    draft.name = 'Copy'
    draft.enabled = false
    draft.rules = [
      {
        on: header,
        if: [header],
        actions: [
          {
            kind: 'for_each',
            list: '',
            item: 't',
            actions: [
              {
                kind: 'append',
                target: { item: { field: 'label' } },
                value: '',
              },
            ],
          },
          { kind: 'set', target: null, value },
        ],
      },
    ]
    const back = rulesDraftFromAutomation('a', automationFromRulesDraft(draft))
    expect(back).toEqual(draft)
  })

  it('leaves out the writes whose target is not picked, and says where they are', () => {
    const draft = newRulesDraft('a')
    draft.rules = [
      {
        on: header,
        if: [],
        actions: [
          { kind: 'set', target: { doc: DOC, property: STATUS }, value },
          {
            kind: 'for_each',
            list: '',
            item: 't',
            actions: [{ kind: 'set', target: null, value }],
          },
          { kind: 'append', target: null, value },
        ],
      },
    ]
    expect(untargeted(draft)).toEqual([
      { rule: 0, index: 1 },
      { rule: 0, index: 2 },
    ])
    expect(withTargetsOnly(draft).rules[0]?.actions).toEqual([
      { kind: 'set', target: { doc: DOC, property: STATUS }, value },
      { kind: 'for_each', list: '', item: 't', actions: [] },
    ])
  })

  // FR-AUTO-240, FR-AUTO-241: round-trip structured `if`/`else`, `invoke`, and `functions[]`
  // plus `withTargetsOnly` / `untargeted` filtering across nested branches and helper functions.
  it('stores, reads back, and filters targets inside structured if/else actions and helper functions', () => {
    const cond = `<expression v="1"><value doc="${DOC}" property="${STATUS}"/> == &quot;Open&quot;</expression>`
    const draft = newRulesDraft('dag')
    draft.name = 'DAG helpers'
    draft.functions = [
      {
        name: 'branch_ok',
        actions: [
          { kind: 'set', target: { doc: DOC, property: STATUS }, value },
        ],
      },
      {
        name: 'branch_missing',
        actions: [{ kind: 'set', target: null, value }],
      },
    ]
    draft.rules = [
      {
        on: header,
        if: [],
        actions: [
          {
            kind: 'if',
            condition: cond,
            actions: [{ kind: 'invoke', function: 'branch_ok' }],
            elseActions: [{ kind: 'invoke', function: 'branch_missing' }],
          },
        ],
      },
    ]

    const stored = automationFromRulesDraft(draft)
    expect(rulesDraftFromAutomation('dag', stored)).toEqual(draft)
    expect(untargeted(draft)).toEqual([{ rule: 0, index: 0 }])

    const filtered = withTargetsOnly(draft)
    expect(filtered.functions?.map((f) => f.name)).toEqual(['branch_ok'])
    expect(filtered.rules[0]?.actions).toEqual([
      {
        kind: 'if',
        condition: cond,
        actions: [{ kind: 'invoke', function: 'branch_ok' }],
      },
    ])
  })

  // FR-AUTO-288, FR-AUTO-289 (DR-0096): round-trip `let`, `trace`, `trigger_nodes`,
  // `condition_nodes`, and structured `ConditionExpr` (`leaf`/`and`/`or`/`not`),
  // plus `withTargetsOnly` / `untargeted` handling of `let` bindings.
  it('round-trips let actions, trace metadata, triggerNodes, and structured ConditionExpr trees', () => {
    const condA = `<expression v="1"><value doc="${DOC}" property="${STATUS}"/> == &quot;Open&quot;</expression>`
    const condB = `<expression v="1"><value doc="${DOC}" property="${STATUS}"/> != &quot;Closed&quot;</expression>`
    const draft = newRulesDraft('traced')
    draft.name = 'Traced rules'
    draft.functions = [
      {
        name: 'branch_only_let',
        actions: [
          {
            kind: 'let',
            as: '_n9',
            value,
            trace: { node_id: 'n9', kind: 'transform', label: 'Temp' },
          },
          { kind: 'set', target: null, value: '<expression v="1">_n9</expression>' },
        ],
      },
    ]
    draft.rules = [
      {
        on: header,
        triggerNodes: [{ node_id: 'n1', kind: 'trigger' }],
        if: [
          {
            op: 'and',
            node_id: 'n4',
            label: 'AND',
            items: [
              { op: 'leaf', node_id: 'n2', expr: condA, label: 'Is Open' },
              {
                op: 'not',
                node_id: 'n3',
                label: 'NOT',
                item: { op: 'leaf', node_id: 'n5', expr: condB },
              },
            ],
          },
        ],
        actions: [
          {
            kind: 'let',
            as: '_n6',
            value,
            trace: { node_id: 'n6', kind: 'transform', label: 'Format' },
          },
          {
            kind: 'set',
            target: { doc: DOC, property: STATUS },
            value: '<expression v="1">_n6</expression>',
            trace: { node_id: 'n7', kind: 'set' },
          },
          {
            kind: 'invoke',
            function: 'branch_only_let',
            trace: { node_id: 'n8', kind: 'invoke' },
          },
        ],
      },
    ]

    const stored = automationFromRulesDraft(draft)
    expect(rulesDraftFromAutomation('traced', stored)).toEqual(draft)
    // `let` actions are never flagged as untargeted; only the invoke into `branch_only_let` is.
    expect(untargeted(draft)).toEqual([{ rule: 0, index: 2 }])

    const filtered = withTargetsOnly(draft)
    // Helper function whose only write was untargeted is dropped even though it had a `let`.
    expect(filtered.functions).toBeUndefined()
    expect(filtered.rules[0]?.actions.map((a) => a.kind)).toEqual(['let', 'set'])
  })

  it('keeps condition_nodes 1:1 aligned with if when empty conditions are filtered (FR-AUTO-288)', () => {
    const draft = newRulesDraft('aligned')
    draft.name = 'Aligned conditions'
    draft.rules = [
      {
        on: header,
        if: [
          '',
          '',
          { op: 'leaf', node_id: 'c2', expr: header },
          '<expression v="1">true</expression>',
        ],
        conditionNodes: [
          { node_id: 'empty_0' },
          null,
          { node_id: 'c2', label: 'Cond 2' },
          { node_id: 'c3', label: 'Cond 3' },
        ],
        actions: [{ kind: 'set', target: { doc: DOC, property: STATUS }, value }],
      },
    ]

    const stored = automationFromRulesDraft(draft) as unknown as {
      rules: Array<{
        if: unknown[]
        condition_nodes?: Array<{ node_id: string; label?: string } | null>
      }>
    }
    expect(stored.rules[0]?.if).toHaveLength(2)
    expect(stored.rules[0]?.condition_nodes).toEqual([
      { node_id: 'c2', label: 'Cond 2' },
      { node_id: 'c3', label: 'Cond 3' },
    ])

    // When all remaining entries have null metadata, condition_nodes is omitted cleanly.
    draft.rules[0].conditionNodes = [{ node_id: 'empty_only' }, null, null, null]
    const storedWithoutMeta = automationFromRulesDraft(draft) as unknown as {
      rules: Array<{ condition_nodes?: unknown }>
    }
    expect(storedWithoutMeta.rules[0]?.condition_nodes).toBeUndefined()
  })

  it('bounds out-of-range trace timestamps and formats zero durations/offsets cleanly (NFR-AUTO-003)', () => {
    const parsed = parseAutomationTraces(
      JSON.stringify({
        a1: {
          automation_id: 'a1',
          last_run_at: 9_000_000_000_000_000,
          last_status: 'ran',
          last_run_errored: false,
          traces: [
            {
              v: 1,
              run_id: 'r1',
              automation_id: 'a1',
              origin: 'client',
              trigger_kind: 'change',
              status: 'ran',
              started_at: 9_000_000_000_000_000,
              duration_us: 0,
              steps: [],
            },
            {
              v: 1,
              run_id: 'r2',
              automation_id: 'a1',
              origin: 'server',
              trigger_kind: 'schedule',
              status: 'ran',
              started_at: -9_000_000_000_000_000,
              duration_us: 1,
              steps: [],
            },
          ],
        },
      }),
    )
    expect(parsed.a1?.traces[0]?.started_at).toBe(0)
    expect(parsed.a1?.traces[1]?.started_at).toBe(0)
    expect(parsed.a1?.last_run_at).toBe(0)

    expect(safeIsoTimestamp(9_000_000_000_000_000)).toBe('')
    expect(safeIsoTimestamp(-9_000_000_000_000_000)).toBe('')
    expect(safeIsoTimestamp(Number.NaN)).toBe('')
    expect(safeIsoTimestamp(Number.POSITIVE_INFINITY)).toBe('')
    expect(safeIsoTimestamp(1_700_000_000_000)).toBe('2023-11-14T22:13:20.000Z')

    expect(formatTraceDuration(0)).toBe('0 µs')
    expect(formatTraceDuration(-5)).toBe('0 µs')
    expect(formatTraceDuration(1)).toBe('1 µs')
    expect(formatTraceDuration(420)).toBe('420 µs')
    expect(formatTraceDuration(1_500)).toBe('1.5 ms')
    expect(formatTraceOffset(0)).toBe('+0 µs')
    expect(formatTraceOffset(-10)).toBe('+0 µs')
    expect(formatTraceOffset(150)).toBe('+150 µs')
    expect(formatTraceOffset(12_000)).toBe('+12 ms')
  })
})
