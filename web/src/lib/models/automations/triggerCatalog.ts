import type { DslType, PluginCatalog, PluginTrigger } from './automationTypes'

export type TriggerOwnerKind = 'block' | 'property' | 'automation' | 'plugin'

export type TriggerMode = 'scheduled' | 'event'

export type ExecutionLocality = 'server_only' | 'device_event'

export type SubscriptionScope = 'exact' | 'children'

export type TriggerMatchScope = 'exact' | 'children'

export interface TriggerConfigParam {
  name: string
  label: string
  type: DslType
  required: boolean
  about?: string
}

export interface TriggerKindDescriptor {
  id: string
  dsl_event: string
  label: string
  summary_label: string
  hint?: string
  mode: TriggerMode
  locality: ExecutionLocality
  supports_plugin_calls: boolean
  default_for_block: boolean
  payload: DslType
  payload_fields: Record<string, string>
  payload_about: string
  config_params: TriggerConfigParam[]
}

export interface BlockTriggerDescriptor {
  block_type: string
  display_name: string
  subscription_scope: SubscriptionScope
  child_block_types: string[]
  triggers: TriggerKindDescriptor[]
}

export interface PluginTriggerSourceDescriptor {
  installation_id: string
  name: string
  summary: string
  triggers: TriggerKindDescriptor[]
}

export interface TriggerCatalog {
  blocks: BlockTriggerDescriptor[]
  plugins: PluginTriggerSourceDescriptor[]
}

export interface AutomationTriggerSubscription {
  target_owner_kind: TriggerOwnerKind
  target_owner_id: string
  trigger_kind: string
  match_scope: TriggerMatchScope
  inputs_json?: string
}

export interface BlockEventPayloadSchema {
  payload: Extract<DslType, { type: 'record' }>
  fields: Readonly<Record<string, string>>
  about: string
}

let activeCatalog: TriggerCatalog = { blocks: [], plugins: [] }
let blocksByType = new Map<string, BlockTriggerDescriptor>()
let kindsByDslEvent = new Map<string, TriggerKindDescriptor[]>()

function rebuildIndexes(catalog: TriggerCatalog): void {
  const nextBlocks = new Map<string, BlockTriggerDescriptor>()
  const nextEvents = new Map<string, TriggerKindDescriptor[]>()
  for (const block of catalog.blocks) {
    nextBlocks.set(block.block_type, block)
    for (const trig of block.triggers) {
      const list = nextEvents.get(trig.dsl_event) ?? []
      list.push(trig)
      nextEvents.set(trig.dsl_event, list)
    }
  }
  activeCatalog = catalog
  blocksByType = nextBlocks
  kindsByDslEvent = nextEvents
}

export function setTriggerCatalog(catalog: TriggerCatalog): void {
  rebuildIndexes(catalog)
}

export function blockTriggerDescriptor(
  blockType: string | null | undefined,
): BlockTriggerDescriptor | null {
  if (!blockType) return null
  return blocksByType.get(blockType) ?? null
}

export function isTriggerCapableBlockType(
  blockType: string | null | undefined,
): boolean {
  return blockTriggerDescriptor(blockType) !== null
}

export function blockHasServerTrigger(
  blockType: string | null | undefined,
): boolean {
  const desc = blockTriggerDescriptor(blockType)
  return (
    desc?.triggers.some(
      (t) => t.locality === 'server_only' || t.supports_plugin_calls,
    ) ?? false
  )
}

export function blockTriggerKindsFor(
  blockType: string | null | undefined,
  opts?: { serverOnly?: boolean },
): TriggerKindDescriptor[] {
  const desc = blockTriggerDescriptor(blockType)
  if (!desc) return []
  if (!opts?.serverOnly) return desc.triggers
  return desc.triggers.filter(
    (t) => t.locality === 'server_only' || t.supports_plugin_calls,
  )
}

export function defaultDslEventForBlockType(
  blockType: string | null | undefined,
  opts?: { serverOnly?: boolean },
): string | null {
  const triggers = blockTriggerKindsFor(blockType, opts)
  if (triggers.length === 0) return null
  const preferred = triggers.find((t) => t.default_for_block)
  return (preferred ?? triggers[0]).dsl_event
}

export function triggerKindByDslEvent(
  dslEvent: string,
  blockType?: string | null,
): TriggerKindDescriptor | null {
  if (blockType) {
    const desc = blocksByType.get(blockType)
    const found = desc?.triggers.find((t) => t.dsl_event === dslEvent)
    if (found) return found
  }
  const candidates = kindsByDslEvent.get(dslEvent)
  return candidates?.[0] ?? null
}

export function isKnownBlockDslEvent(dslEvent: string): boolean {
  return kindsByDslEvent.has(dslEvent)
}

export function isServerOnlyBlockDslEvent(
  dslEvent: string,
  blockType?: string | null,
): boolean {
  const desc = triggerKindByDslEvent(dslEvent, blockType)
  return desc?.locality === 'server_only'
}

export function blockTriggerPayloadSchema(
  dslEvent: string,
  blockType?: string | null,
): BlockEventPayloadSchema | null {
  const desc = triggerKindByDslEvent(dslEvent, blockType)
  if (!desc || desc.payload.type !== 'record') return null
  return {
    payload: desc.payload,
    fields: desc.payload_fields,
    about: desc.payload_about,
  }
}

function formatBlockTriggerSubscription(triggerKindId: string): string {
  for (const block of activeCatalog.blocks) {
    const trig = block.triggers.find((t) => t.id === triggerKindId)
    if (trig) {
      const blockWords = block.display_name
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
      const eventWords = trig.dsl_event
        .replaceAll('_', ' ')
        .split(/\s+/)
        .filter(Boolean)
      const lastBlock = blockWords[blockWords.length - 1]
      const firstEvent = eventWords[0]
      const overlap =
        Boolean(lastBlock && firstEvent) &&
        (lastBlock === firstEvent || lastBlock.replace(/s$/, '') === firstEvent)
      const combined = overlap
        ? [...blockWords.slice(0, -1), ...eventWords]
        : [...blockWords, ...eventWords]
      return `on ${combined.join(' ')}`
    }
  }
  const suffix = triggerKindId.includes('.')
    ? triggerKindId.slice(triggerKindId.indexOf('.') + 1)
    : triggerKindId
  return `on ${suffix.replaceAll('_', ' ')}`
}

export function triggerSubscriptionSummary(
  subscriptions: readonly AutomationTriggerSubscription[] | undefined,
): string | null {
  if (!subscriptions || subscriptions.length === 0) return null
  const labels = new Set<string>()
  for (const sub of subscriptions) {
    if (sub.target_owner_kind === 'plugin') {
      labels.add('on plugin trigger')
      continue
    }
    if (sub.trigger_kind) {
      labels.add(formatBlockTriggerSubscription(sub.trigger_kind))
    }
  }
  if (labels.size === 0) return null
  return [...labels].join(', ')
}

export function pluginTriggerEntries(catalog?: PluginCatalog | null): Array<{
  pluginInstallationId: string
  pluginName: string
  trigger: PluginTrigger
}> {
  if (catalog) {
    return catalog.plugins
      .flatMap((plugin) =>
        plugin.triggers.map((trigger) => ({
          pluginInstallationId: plugin.id,
          pluginName: plugin.name,
          trigger,
        })),
      )
      .sort(
        (a, b) =>
          a.pluginName.localeCompare(b.pluginName) ||
          a.pluginInstallationId.localeCompare(b.pluginInstallationId) ||
          a.trigger.name.localeCompare(b.trigger.name),
      )
  }
  return activeCatalog.plugins
    .flatMap((plugin) =>
      plugin.triggers.map((trig) => ({
        pluginInstallationId: plugin.installation_id,
        pluginName: plugin.name,
        trigger: {
          name: trig.dsl_event,
          wit_name: trig.dsl_event,
          about: trig.hint,
          params: trig.config_params.map((param) => ({
            name: param.name,
            type: param.type,
            about: param.about,
          })),
          payload: trig.payload,
          fields: trig.payload_fields,
        },
      })),
    )
    .sort(
      (a, b) =>
        a.pluginName.localeCompare(b.pluginName) ||
        a.pluginInstallationId.localeCompare(b.pluginInstallationId) ||
        a.trigger.name.localeCompare(b.trigger.name),
    )
}
