import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import {
  initWasm,
  reconcileTriggersJson,
  resolvePollDeadlineJson,
  setPluginCatalog,
  triggerCatalog,
  WasmCrdtDocument,
} from '@/lib/api/wasm'
import {
  blockHasServerTrigger,
  blockTriggerDescriptor,
  blockTriggerKindsFor,
  blockTriggerPayloadSchema,
  defaultDslEventForBlockType,
  isKnownBlockDslEvent,
  isServerOnlyBlockDslEvent,
  pluginTriggerEntries,
  triggerSubscriptionSummary,
} from './triggerCatalog'

const PAGE_ID = '11111111-1111-4111-8111-111111111111'
const POLL_ID = '22222222-2222-4222-8222-222222222222'
const CHECKLIST_ID = '33333333-3333-4333-8333-333333333333'
const COMMENTS_ID = '44444444-4444-4444-8444-444444444444'

describe('WASM-backed unified triggerCatalog', () => {
  beforeAll(async () => {
    await initWasm()
  })

  afterEach(() => {
    setPluginCatalog(JSON.stringify({ plugins: [] }))
  })

  it('loads all block trigger providers and localities from Rust WASM', () => {
    const catalog = triggerCatalog()
    const blockTypes = catalog.blocks.map((b) => b.block_type).sort()
    expect(blockTypes).toEqual([
      'comments',
      'poll',
      'recurring',
      'recurring_task',
    ])

    expect(blockHasServerTrigger('poll')).toBe(true)
    expect(blockHasServerTrigger('recurring')).toBe(true)
    expect(blockHasServerTrigger('recurring_task')).toBe(true)
    expect(blockHasServerTrigger('comments')).toBe(false)
    expect(blockHasServerTrigger('checklist')).toBe(false)

    expect(defaultDslEventForBlockType('poll')).toBe('vote_added')
    expect(defaultDslEventForBlockType('poll', { serverOnly: true })).toBe(
      'deadline',
    )
    expect(defaultDslEventForBlockType('recurring')).toBe('task_completed')
    expect(defaultDslEventForBlockType('recurring', { serverOnly: true })).toBe(
      'task_due',
    )
    expect(defaultDslEventForBlockType('comments')).toBe('comment_added')

    expect(isKnownBlockDslEvent('deadline')).toBe(true)
    expect(isKnownBlockDslEvent('task_due')).toBe(true)
    expect(isKnownBlockDslEvent('nonexistent_trigger')).toBe(false)
    expect(isServerOnlyBlockDslEvent('deadline')).toBe(true)
    expect(isServerOnlyBlockDslEvent('task_due')).toBe(true)
    expect(isServerOnlyBlockDslEvent('vote_added')).toBe(false)
    expect(isServerOnlyBlockDslEvent('comment_added')).toBe(false)

    const pollServerKinds = blockTriggerKindsFor('poll', { serverOnly: true })
    expect(pollServerKinds.map((k) => k.id)).toEqual(['poll.deadline'])
    expect(blockTriggerDescriptor('poll')?.display_name).toBe('Poll')
    expect(blockTriggerPayloadSchema('deadline')?.payload.fields).toMatchObject(
      {
        deadline: { type: 'string' },
        question: { type: 'string' },
      },
    )
  })

  it('unifies installed WASM plugin triggers into triggerCatalog on setPluginCatalog', () => {
    setPluginCatalog(
      JSON.stringify({
        plugins: [
          {
            id: 'aaaa1111-1111-4111-8111-111111111111',
            name: 'Weather',
            summary: 'Weather alerts',
            functions: [],
            triggers: [
              {
                name: 'alert',
                wit_name: 'alert',
                about: 'Fires on severe weather',
                params: [
                  {
                    name: 'city',
                    type: { type: 'string' },
                    about: 'City name',
                  },
                ],
                payload: {
                  type: 'record',
                  fields: { severity: { type: 'string' } },
                },
                fields: { severity: 'Alert severity' },
              },
            ],
          },
        ],
      }),
    )

    const catalog = triggerCatalog()
    expect(catalog.plugins).toHaveLength(1)
    expect(catalog.plugins[0].name).toBe('Weather')
    expect(catalog.plugins[0].triggers[0]).toMatchObject({
      id: 'plugin.aaaa1111-1111-4111-8111-111111111111.alert',
      dsl_event: 'alert',
      locality: 'server_only',
      supports_plugin_calls: true,
    })

    const entries = pluginTriggerEntries(null)
    expect(entries).toHaveLength(1)
    expect(entries[0].pluginName).toBe('Weather')
    expect(entries[0].trigger.name).toBe('alert')
    expect(entries[0].trigger.params).toHaveLength(1)
  })

  it('formats block and plugin trigger subscriptions generically', () => {
    expect(
      triggerSubscriptionSummary([
        {
          target_owner_kind: 'block',
          target_owner_id: POLL_ID,
          trigger_kind: 'poll.deadline',
          match_scope: 'exact',
        },
      ]),
    ).toBe('on poll deadline')

    expect(
      triggerSubscriptionSummary([
        {
          target_owner_kind: 'block',
          target_owner_id: 'rec-1',
          trigger_kind: 'recurring.task_due',
          match_scope: 'children',
        },
      ]),
    ).toBe('on recurring task due')

    expect(
      triggerSubscriptionSummary([
        {
          target_owner_kind: 'plugin',
          target_owner_id: 'inst-1',
          trigger_kind: 'alert',
          match_scope: 'exact',
          inputs_json: '{}',
        },
      ]),
    ).toBe('on plugin trigger')
  })

  it('derives, discovers, evaluates, reconciles triggers and resolves deadlines through WASM', () => {
    const doc = new WasmCrdtDocument()
    doc.setPageId(PAGE_ID)
    doc.setPageBlocks(
      JSON.stringify([
        {
          id: POLL_ID,
          type: 'poll',
          poll: { question: 'Ship?', deadline: '2026-12-20T12:00:00Z' },
        },
        { id: CHECKLIST_ID, type: 'checklist' },
        { id: COMMENTS_ID, type: 'comments', comments: {} },
      ]),
    )

    const capable = JSON.parse(doc.triggerCapableBlocksJson()) as Array<{
      id: string
      block_type: string
    }>
    expect(capable.map((b) => b.id).sort()).toEqual(
      [COMMENTS_ID, POLL_ID].sort(),
    )

    const derivedJson = doc.deriveTriggersJson(
      JSON.stringify({ now_ms: 1_790_000_000_000, document_id: PAGE_ID }),
    )
    const derived = JSON.parse(derivedJson) as {
      owners: Array<{ id: string; owner_type: string }>
      triggers: Array<{
        owner: { id: string }
        trigger_kind: string
        fire_at_ms: number
        occurrence_key: string
      }>
    }
    expect(derived.owners).toHaveLength(1)
    expect(derived.triggers).toHaveLength(1)
    expect(derived.triggers[0].trigger_kind).toBe('poll.deadline')

    const dueMs = derived.triggers[0].fire_at_ms
    const fired = JSON.parse(
      doc.evaluateDueTriggerJson(
        JSON.stringify({
          owner_kind: 'block',
          owner_id: POLL_ID,
          trigger_kind: 'poll.deadline',
          slot_key: '',
        }),
        dueMs + 1000,
        JSON.stringify({
          document_id: PAGE_ID,
          expected_occurrence_key: derived.triggers[0].occurrence_key,
        }),
      ),
    ) as { trigger_kind: string; payload: { question: string } } | null
    expect(fired?.trigger_kind).toBe('poll.deadline')
    expect(fired?.payload.question).toBe('Ship?')

    const plan = JSON.parse(
      reconcileTriggersJson('[]', '[]', derivedJson, 1_790_000_000_000, true),
    ) as { upsert_owners: unknown[]; upsert_triggers: unknown[] }
    expect(plan.upsert_owners).toHaveLength(1)
    expect(plan.upsert_triggers).toHaveLength(1)

    const resolvedIso = JSON.parse(
      resolvePollDeadlineJson(
        JSON.stringify({
          deadlineRef: { $ref: PAGE_ID, property: 'launch.cutoff' },
        }),
        JSON.stringify({
          [PAGE_ID]: {
            launch: {
              type: 'dict',
              value: { cutoff: { type: 'date', value: '2026-12-25' } },
            },
          },
        }),
      ),
    ) as string | null
    expect(resolvedIso).toBe('2026-12-26T00:00:00.000Z')
    doc.free()
  })
})
