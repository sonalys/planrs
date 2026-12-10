import { beforeAll, describe, expect, it } from 'vitest'
import {
  analyzeAutomation,
  checkExpression,
  completeExpression,
  initWasm,
  setPluginCatalog,
} from '@/lib/api/wasm'
import type { PluginCatalog } from '@/lib/api/plugins'
import {
  type Automation,
  type AutomationDraft,
  type Checked,
  type Completion,
  actionExpectedType,
  automationFromDraft,
  draftFromAutomation,
  newAutomationDraft,
  renameVariable,
} from './automations'

/*
 * Requirements (DR-0073): a Call action calls a plugin's command once its
 * turn comes, and the actions after it read its answer by its `as` name
 * (FR-AUTO-131, FR-AUTO-132); the catalog the device holds types and
 * completes calls of plugins (FR-AUTO-130). The catalog is set once per
 * module, so these run apart from the other automation tests.
 */

const catalog: PluginCatalog = {
  plugins: [
    {
      alias: 'weather',
      name: 'Weather',
      functions: [
        {
          name: 'current',
          wit_name: 'current',
          kind: 'query',
          params: [{ name: 'place', type: { type: 'string' } }],
          returns: { type: 'record', fields: { temperature: { type: 'float' } } },
        },
      ],
      triggers: [],
    },
    {
      alias: 'chat',
      name: 'Chat',
      functions: [
        {
          name: 'post',
          wit_name: 'post',
          kind: 'command',
          params: [{ name: 'message', type: { type: 'string' } }],
          returns: { type: 'string' },
        },
      ],
      triggers: [],
    },
  ],
}

beforeAll(async () => {
  await initWasm()
  setPluginCatalog(JSON.stringify(catalog))
})

function check(expression: string, call = false): Checked {
  return JSON.parse(checkExpression(expression, JSON.stringify({}), 'null', call)) as Checked
}

describe('Call actions in the model', () => {
  const stored: Automation = {
    name: 'Post the weather',
    enabled: true,
    context: { note: { kind: 'property', name: 'Note', type: 'string' } },
    when: [{ kind: 'schedule', every_minutes: 60 }],
    if: [],
    // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062).
    then: [
      { kind: 'call', value: 'chat.post(note)', as: 'posted' },
      { kind: 'call', value: 'chat.post("again")' },
      { kind: 'set', handle: 'note', value: 'posted' },
    ],
  }

  // FR-AUTO-131, FR-AUTO-132
  it('reads and writes a Call with and without its answer name', () => {
    const draft = draftFromAutomation('a', stored)
    expect(draft.actions[0]).toEqual({ kind: 'call', value: 'chat.post(note)', as: 'posted' })
    expect(draft.actions[1]).toEqual({ kind: 'call', value: 'chat.post("again")', as: '' })
    expect(automationFromDraft(draft)).toEqual(stored)
  })

  // FR-AUTO-131: a Call writes no value, so nothing is expected of it.
  it('expects no type of a Call', () => {
    const draft: AutomationDraft = newAutomationDraft('a')
    expect(actionExpectedType(draft, { kind: 'call', value: '', as: '' })).toBeNull()
  })

  // FR-AUTO-052
  it('renames a variable inside a Call', () => {
    const draft = draftFromAutomation('a', stored)
    expect(renameVariable(draft, 0, 'text')).toBeNull()
    expect(draft.actions[0]).toEqual({ kind: 'call', value: 'chat.post(text)', as: 'posted' })
  })
})

describe('plugin calls in the core', () => {
  // FR-AUTO-130
  it('types a query by the catalog and completes an alias', () => {
    const checked = check('weather.current("Lisbon").temperature')
    expect(checked.diagnostics).toEqual([])
    expect(checked.type).toEqual({ type: 'float' })
    const completions = JSON.parse(
      completeExpression('weather.', 8, '{}', 'null'),
    ) as Completion[]
    expect(completions.map((entry) => entry.label)).toContain('current')
  })

  // FR-AUTO-131, FR-AUTO-132
  it('takes a command only as a Call value, typed as its result', () => {
    const asCall = check('chat.post("hi")', true)
    expect(asCall.diagnostics).toEqual([])
    expect(asCall.type).toEqual({ type: 'string' })
    expect(check('chat.post("hi")').diagnostics.length).toBeGreaterThan(0)
  })

  // FR-AUTO-133
  it('marks an automation with a Call as needing the server', () => {
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify({
          name: 'Post',
          enabled: true,
          context: {},
          when: [{ kind: 'schedule', every_minutes: 60 }],
          if: [],
          // biome-ignore lint/suspicious/noThenProperty: the stored THEN list (DR-0062).
          then: [{ kind: 'call', value: 'chat.post("hi")' }],
        }), '', '{}', '{}',
      ),
    ) as { analysis: { needs_server: boolean } | null; problems: unknown[] }
    expect(report.problems).toEqual([])
    expect(report.analysis?.needs_server).toBe(true)
  })
})
