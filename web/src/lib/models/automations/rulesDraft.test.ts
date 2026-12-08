import { describe, expect, it } from 'vitest'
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
})
