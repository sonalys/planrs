import { describe, expect, it } from 'vitest'
import {
  automationFromRulesDraft,
  newAction,
  newRulesDraft,
  rulesDraftFromAutomation,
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
    rule.actions = [{ kind: 'set', target: { doc: DOC, property: STATUS }, value }]
    draft.rules.push({ on: header, if: [], actions: [newAction('for_each')] })
    const stored = automationFromRulesDraft(draft) as unknown as Record<string, unknown>
    expect(Object.keys(stored).sort()).toEqual(['enabled', 'name', 'rules'])
    expect(stored.rules).toEqual([
      {
        if: [header],
        then: [{ kind: 'set', target: { doc: DOC, property: STATUS }, value }],
      },
      {
        on: header,
        if: [],
        then: [
          { kind: 'for_each', list: '<expression v="1"/>', item: 'item', then: [] },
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
            actions: [{ kind: 'append', target: { item: { field: 'label' } }, value: '' }],
          },
          { kind: 'set', target: null, value },
        ],
      },
    ]
    const back = rulesDraftFromAutomation('a', automationFromRulesDraft(draft))
    expect(back).toEqual(draft)
  })
})
