/**
 * Wire-drop-to-empty-canvas contextual node discovery and creation
 * (`FR-AUTO-233`, `DR-0077`).
 */

import type { ExpressionValues } from './expressionValues'
import type { PluginCatalog } from './automations'
import {
  type AddableNodeKind,
  compactTypeLabel,
  exprValueDisplayName,
  type FlowGraph,
  hasActiveCausalityOut,
  hasWhenGatePort,
  isConditionBearingBoolNode,
  isLoopContainerNode,
  isTypeCompatible,
  isUnwiredReadValueTriggerSource,
  type LogicGateOp,
  type NodePosition,
  resolvePortOutputType,
  targetExpectedType,
  type TransformConfig,
  type ValueRef,
  valueRefToRuleTarget,
} from './flowCatalog'
import {
  computeNodePorts,
  GATE_NODE_HEIGHT,
  GATE_NODE_WIDTH,
  NODE_PORT_Y,
  NODE_WIDTH,
  snapToFlowGrid,
  VALUE_NODE_HEIGHT,
  VALUE_NODE_WIDTH,
} from './flowLayout'
import {
  addNode,
  canAddNodeKind,
  connectPorts,
  invalidTriggerInputReason,
  updateNode,
} from './flowGraphMutations'

// ---------------------------------------------------------------------------
// Wire-drop-to-empty-canvas contextual creation (`FR-AUTO-233`, DR-0077)
// ---------------------------------------------------------------------------

export type FlowPaletteGroup =
  | 'Triggers'
  | 'Values'
  | 'Inputs & Logic'
  | 'Lists & Tables'
  | 'Objects & Composition'
  | 'Math & Branching'
  | 'Text & Dates'
  | 'Write Page Value'
  | 'Plugin Triggers'
  | 'Plugin Queries'
  | 'Plugin Calls'

/** One contextually valid block offered when dragging a wire into empty canvas space. */
export interface DroppableStep {
  id: string
  kind: AddableNodeKind
  gateOp?: LogicGateOp
  objectTransformMode?: 'object' | 'merge' | 'list' | 'extract'
  valueMode?: 'template'
  ref?: ValueRef
  pluginInstallationId?: string
  functionName?: string
  triggerName?: string
  /** Optional per-plugin section heading when grouping plugin blocks by plugin (`FR-AUTO-281`). */
  section?: string
  /** Port ID on the newly spawned node that wires to the dragged anchor port. */
  connectPortId: string
  group: FlowPaletteGroup
  category:
    | 'trigger'
    | 'value_source'
    | 'condition'
    | 'logic_gate'
    | 'transform'
    | 'action'
    | 'plugin'
  title: string
  description: string
  disabledReason: string | null
}

function pluginSectionLabel(
  plugin: { id: string; name: string },
  catalog: PluginCatalog | null | undefined,
): string {
  const dup =
    (catalog?.plugins.filter((p) => p.name === plugin.name).length ?? 0) > 1
  return dup ? `${plugin.name} (${plugin.id.slice(0, 8)})` : plugin.name
}

interface WritablePageRefEntry {
  key: string
  label: string
  ref: ValueRef
  canSet: boolean
  canAppend: boolean
}

function writablePageRefEntries(
  values: ExpressionValues | undefined,
  mode: FlowGraph['mode'],
): WritablePageRefEntry[] {
  if (!values) return []
  const seen = new Set<string>()
  const entries: WritablePageRefEntry[] = []
  for (const ev of values.values) {
    if (ev.attrs.document) continue
    if (
      ev.attrs.row ||
      ev.attrs.column ||
      (ev.attrs.field && ev.attrs.field !== 'closed')
    ) {
      continue
    }
    const ref: ValueRef = { kind: 'page_value', attrs: { ...ev.attrs } }
    const canSet = valueRefToRuleTarget(ref, 'set', values) !== null
    const canAppend =
      mode === 'rules' && valueRefToRuleTarget(ref, 'append', values) !== null
    if (!canSet && !canAppend) continue
    const key = Object.entries(ev.attrs)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join('&')
    if (!key || seen.has(key)) continue
    seen.add(key)
    const rawName = exprValueDisplayName(ev)
    entries.push({
      key,
      label: rawName.startsWith('#') ? rawName : `#${rawName}`,
      ref,
      canSet,
      canAppend,
    })
  }
  entries.sort((a, b) => a.label.localeCompare(b.label))
  return entries
}

/**
 * Returns type- and mode-filtered blocks that can be created and immediately
 * wired when dragging a wire out from `anchorNodeId:anchorPortId` and dropping
 * it in empty canvas space (`FR-AUTO-233`, DR-0077).
 */
export function droppableStepsForPort(
  graph: FlowGraph,
  anchorNodeId: string,
  anchorPortId: string,
  direction: 'out' | 'in',
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): DroppableStep[] {
  const anchorNode = graph.nodes[anchorNodeId]
  if (!anchorNode) return []
  const port = computeNodePorts(anchorNode, graph, values, catalog).find(
    (p) => p.side === direction && p.id === anchorPortId,
  )
  if (!port) return []

  const parentLoopId = anchorNode.parentLoopId
  const parentContainer = parentLoopId ? graph.nodes[parentLoopId] : undefined
  const inMapList = isLoopContainerNode(parentContainer)
  const outSteps: DroppableStep[] = []
  const addKindOption = (
    spec: Omit<DroppableStep, 'disabledReason'>,
    opts?: { afterNodeId?: string },
  ) => {
    const check = canAddNodeKind(graph, spec.kind, {
      parentLoopId,
      afterNodeId: opts?.afterNodeId,
      catalog,
    })
    outSteps.push({
      ...spec,
      disabledReason: check.allowed ? null : check.reason,
    })
  }

  if (direction === 'out') {
    if (port.kind === 'bool') {
      if (anchorNode.kind === 'loop_start' && port.id === 'always') {
        return []
      }
      const anchorIsConditionBearing = isConditionBearingBoolNode(
        graph,
        anchorNodeId,
      )

      if (graph.mode === 'rules' || inMapList) {
        if (!inMapList && graph.mode === 'rules') {
          addKindOption({
            id: 'drop:condition:gate',
            kind: 'condition',
            connectPortId: 'gate',
            group: 'Inputs & Logic',
            category: 'condition',
            title: 'Condition',
            description: 'Filter this branch with a value comparison.',
          })
        }
        addKindOption({
          id: 'drop:gate:and',
          kind: 'logic_gate',
          gateOp: 'and',
          connectPortId: 'in:0',
          group: 'Inputs & Logic',
          category: 'logic_gate',
          title: 'Match All (AND)',
          description: 'Require every connected input to hold.',
        })
        addKindOption({
          id: 'drop:gate:or',
          kind: 'logic_gate',
          gateOp: 'or',
          connectPortId: 'in:0',
          group: 'Inputs & Logic',
          category: 'logic_gate',
          title: 'Match Any (OR)',
          description: 'Pass when any connected input holds.',
        })
        if (anchorIsConditionBearing) {
          addKindOption({
            id: 'drop:gate:not',
            kind: 'logic_gate',
            gateOp: 'not',
            connectPortId: 'in:0',
            group: 'Inputs & Logic',
            category: 'logic_gate',
            title: 'NOT',
            description: 'Invert the connected condition.',
          })
          addKindOption({
            id: 'drop:conditional:when',
            kind: 'conditional',
            connectPortId: 'when',
            group: 'Math & Branching',
            category: 'transform',
            title: inMapList ? 'If / Else' : 'If / Else (Condition)',
            description:
              'Return the Then value when true, or Else when false.',
          })
        }
      }
      if (!inMapList) {
        // FR-AUTO-267 (DR-0089) & FR-AUTO-271 (DR-0090): categorized root-canvas
        // operations, writable page references, and direct plugin queries/calls.
        addKindOption(
          {
            id: 'drop:column_aggregate:gate',
            kind: 'column_aggregate',
            connectPortId: 'gate',
            group: 'Lists & Tables',
            category: 'transform',
            title: 'Column Aggregate',
            description: 'Sum, average, count, min, max, unique, or join a list.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:filter_list:gate',
            kind: 'filter_list',
            connectPortId: 'gate',
            group: 'Lists & Tables',
            category: 'transform',
            title: 'Filter List',
            description:
              'Keep or discard items in a list inside an expandable sub-canvas.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:list_item:gate',
            kind: 'list_item',
            connectPortId: 'gate',
            group: 'Lists & Tables',
            category: 'transform',
            title: 'Get List Item',
            description:
              'Read the first, last, or indexed item/object from a list.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:map_list:gate',
            kind: 'map_list',
            connectPortId: 'gate',
            group: 'Lists & Tables',
            category: 'transform',
            title: 'Map List',
            description:
              'Transform every item in a list inside an expandable sub-canvas.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:compose:list:gate',
            kind: 'compose',
            objectTransformMode: 'list',
            connectPortId: 'gate',
            group: 'Objects & Composition',
            category: 'transform',
            title: 'Compose List',
            description: 'Build a list from wired item blocks.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:compose:object:gate',
            kind: 'compose',
            objectTransformMode: 'object',
            connectPortId: 'gate',
            group: 'Objects & Composition',
            category: 'transform',
            title: 'Compose Object',
            description: 'Build an object from wired field blocks.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:object_transform:gate',
            kind: 'object_transform',
            objectTransformMode: 'extract',
            connectPortId: 'gate',
            group: 'Objects & Composition',
            category: 'transform',
            title: 'Unpack Fields',
            description:
              'Expose an output port for each field or column of an object or list.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:conditional:gate',
            kind: 'conditional',
            connectPortId: 'gate',
            group: 'Math & Branching',
            category: 'transform',
            title: 'If / Else',
            description:
              'Return the Then value when a condition holds, or Else otherwise.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:math:gate',
            kind: 'math',
            connectPortId: 'gate',
            group: 'Math & Branching',
            category: 'transform',
            title: 'Math',
            description:
              'Add, subtract, multiply, divide, round, abs, or clamp.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:date_calc:gate',
            kind: 'date_calc',
            connectPortId: 'gate',
            group: 'Text & Dates',
            category: 'transform',
            title: 'Date / Time',
            description: 'Offset a date by days or hours, or format it.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:string_op:gate',
            kind: 'string_op',
            connectPortId: 'gate',
            group: 'Text & Dates',
            category: 'transform',
            title: 'Text Transform',
            description:
              'Trim whitespace, lowercase, uppercase, or measure length.',
          },
          { afterNodeId: anchorNodeId },
        )

        // FR-AUTO-268: writable page reference blocks act directly as Set / Add item gates.
        const writableRefs = writablePageRefEntries(values, graph.mode)
        if (writableRefs.length > 0) {
          for (const entry of writableRefs) {
            addKindOption(
              {
                id: `drop:ref:${entry.key}:gate`,
                kind: 'value_source',
                ref: entry.ref,
                connectPortId: 'gate',
                group: 'Write Page Value',
                category: 'action',
                title: !entry.canSet
                  ? `Add to ${entry.label}`
                  : entry.canAppend
                    ? `Set / Add to ${entry.label}`
                    : `Set ${entry.label}`,
                description: !entry.canSet
                  ? `Place ${entry.label} as a causal Add item gate.`
                  : entry.canAppend
                    ? `Place ${entry.label} as a causal Set or Add item gate.`
                    : `Place ${entry.label} as a causal Set gate.`,
              },
              { afterNodeId: anchorNodeId },
            )
          }
        } else {
          addKindOption(
            {
              id: 'drop:ref:generic:gate',
              kind: 'value_source',
              connectPortId: 'gate',
              group: 'Write Page Value',
              category: 'action',
              title: 'Set Page Value',
              description:
                'Place a page reference block and wire its Set port.',
            },
            { afterNodeId: anchorNodeId },
          )
        }

        const convertingReadValueTrigger =
          port.id === 'then' &&
          isUnwiredReadValueTriggerSource(graph, anchorNode, values)
        if (graph.mode === 'rules' && !convertingReadValueTrigger) {
          const queries = (catalog?.plugins ?? [])
            .flatMap((plugin) =>
              plugin.functions
                .filter((fn) => fn.kind === 'query')
                .map((fn) => ({ plugin, fn })),
            )
            .sort((a, b) =>
              a.plugin.name.localeCompare(b.plugin.name) ||
              a.plugin.id.localeCompare(b.plugin.id) ||
              a.fn.name.localeCompare(b.fn.name),
            )
          for (const { plugin, fn } of queries) {
            addKindOption(
              {
                id: `drop:pq:${plugin.id}.${fn.name}:gate`,
                kind: 'plugin_query',
                pluginInstallationId: plugin.id,
                functionName: fn.name,
                section: pluginSectionLabel(plugin, catalog),
                connectPortId: 'gate',
                group: 'Plugin Queries',
                category: 'plugin',
                title: `${plugin.name}.${fn.name}`,
                description:
                  fn.about ||
                  `Query ${plugin.name} (${compactTypeLabel(fn.returns)}).`,
              },
              { afterNodeId: anchorNodeId },
            )
          }
          const commands = (catalog?.plugins ?? [])
            .flatMap((plugin) =>
              plugin.functions
                .filter((fn) => fn.kind === 'command')
                .map((fn) => ({ plugin, fn })),
            )
            .sort((a, b) =>
              a.plugin.name.localeCompare(b.plugin.name) ||
              a.plugin.id.localeCompare(b.plugin.id) ||
              a.fn.name.localeCompare(b.fn.name),
            )
          for (const { plugin, fn } of commands) {
            addKindOption(
              {
                id: `drop:call:${plugin.id}.${fn.name}:gate`,
                kind: 'call',
                pluginInstallationId: plugin.id,
                functionName: fn.name,
                section: pluginSectionLabel(plugin, catalog),
                connectPortId: 'gate',
                group: 'Plugin Calls',
                category: 'plugin',
                title: `${plugin.name}.${fn.name}`,
                description:
                  fn.about || `Run ${plugin.name} command (scheduled flows).`,
              },
              { afterNodeId: anchorNodeId },
            )
          }
        }
      }
      return outSteps
    }

    // `data` output -> offer type-compatible Conditions, categorized Transforms,
    // writable Page Value gates, and installed Plugin Queries & Calls.
    const outType = resolvePortOutputType(
      anchorNode,
      anchorPortId,
      graph,
      values,
      catalog,
    )
    const isAny = !outType || outType.type === 'any'

    if (graph.mode === 'rules' || inMapList) {
      addKindOption({
        id: 'drop:condition',
        kind: 'condition',
        connectPortId: 'left',
        group: 'Inputs & Logic',
        category: 'condition',
        title: 'Condition',
        description: 'Compare this value and output a boolean check.',
      })
    }

    if (isAny || outType.type === 'list') {
      const listHasStructuredItems =
        isAny ||
        (outType.type === 'list' &&
          (!outType.item ||
            outType.item.type === 'any' ||
            outType.item.type === 'record' ||
            outType.item.type === 'dict' ||
            outType.item.type === 'coordinates'))
      addKindOption({
        id: 'drop:column_aggregate',
        kind: 'column_aggregate',
        connectPortId: 'source',
        group: 'Lists & Tables',
        category: 'transform',
        title: 'Column Aggregate',
        description: 'Sum, average, count, min, max, unique, or join a list.',
      })
      addKindOption({
        id: 'drop:filter_list',
        kind: 'filter_list',
        connectPortId: 'list',
        group: 'Lists & Tables',
        category: 'transform',
        title: 'Filter List',
        description:
          'Keep or discard items in this list inside a filter sub-canvas (list.filter).',
      })
      addKindOption({
        id: 'drop:list_item',
        kind: 'list_item',
        connectPortId: 'source',
        group: 'Lists & Tables',
        category: 'transform',
        title: 'Get List Item',
        description:
          'Read the first, last, or indexed item/object from this list.',
      })
      addKindOption({
        id: 'drop:map_list',
        kind: 'map_list',
        connectPortId: 'list',
        group: 'Lists & Tables',
        category: 'transform',
        title: 'Map List',
        description:
          'Transform every item in this list into a new value (list.map).',
      })
      if (listHasStructuredItems) {
        addKindOption({
          id: 'drop:object_transform',
          kind: 'object_transform',
          objectTransformMode: 'extract',
          connectPortId: 'source',
          group: 'Objects & Composition',
          category: 'transform',
          title: 'Unpack Fields',
          description:
            'Expose an output port for every field or column in this list.',
        })
        addKindOption({
          id: 'drop:object_transform:merge',
          kind: 'object_transform',
          objectTransformMode: 'merge',
          connectPortId: 'source',
          group: 'Objects & Composition',
          category: 'transform',
          title: 'Update Object',
          description:
            'Override fields on every object in this list (e.g. check all entries).',
        })
      }
    } else if (
      outType.type === 'record' ||
      outType.type === 'dict' ||
      outType.type === 'coordinates'
    ) {
      addKindOption({
        id: 'drop:object_transform',
        kind: 'object_transform',
        objectTransformMode: 'extract',
        connectPortId: 'source',
        group: 'Objects & Composition',
        category: 'transform',
        title: 'Unpack Fields',
        description: 'Expose an output port for every field on this object.',
      })
      addKindOption({
        id: 'drop:object_transform:merge',
        kind: 'object_transform',
        objectTransformMode: 'merge',
        connectPortId: 'source',
        group: 'Objects & Composition',
        category: 'transform',
        title: 'Update Object',
        description: 'Override or add fields on this object.',
      })
    }
    addKindOption({
      id: 'drop:compose:list',
      kind: 'compose',
      objectTransformMode: 'list',
      connectPortId: 'field:__add__',
      group: 'Objects & Composition',
      category: 'transform',
      title: 'Compose List',
      description:
        'Drop values into input dots to build a single list output.',
    })
    addKindOption({
      id: 'drop:compose:object',
      kind: 'compose',
      objectTransformMode: 'object',
      connectPortId: 'field:__add__',
      group: 'Objects & Composition',
      category: 'transform',
      title: 'Compose Object',
      description:
        'Drop values into named input dots to build a single object output.',
    })
    addKindOption({
      id: 'drop:conditional:then',
      kind: 'conditional',
      connectPortId: 'then',
      group: 'Math & Branching',
      category: 'transform',
      title: 'If / Else',
      description: 'Return this value when a condition holds, or an Else value.',
    })
    if (
      isAny ||
      outType.type === 'integer' ||
      outType.type === 'float' ||
      outType.type === 'duration'
    ) {
      addKindOption({
        id: 'drop:math',
        kind: 'math',
        connectPortId: 'left',
        group: 'Math & Branching',
        category: 'transform',
        title: 'Math',
        description: 'Add, subtract, multiply, divide, round, abs, or clamp.',
      })
    }
    if (isAny || outType.type === 'time') {
      addKindOption({
        id: 'drop:date_calc',
        kind: 'date_calc',
        connectPortId: 'base',
        group: 'Text & Dates',
        category: 'transform',
        title: 'Date / Time',
        description: 'Offset a date by days or hours, or format it.',
      })
    }
    addKindOption({
      id: 'drop:template',
      kind: 'value_source',
      valueMode: 'template',
      connectPortId: 'input:__add__',
      group: 'Text & Dates',
      category: 'value_source',
      title: 'Text Template',
      description:
        'Attach inputs and compose text with inline #references.',
    })
    if (
      isAny ||
      outType.type === 'string' ||
      outType.type === 'url' ||
      outType.type === 'color'
    ) {
      addKindOption({
        id: 'drop:string_op',
        kind: 'string_op',
        connectPortId: 'input',
        group: 'Text & Dates',
        category: 'transform',
        title: 'Text Transform',
        description: 'Trim whitespace, lowercase, uppercase, or length.',
      })
    }

    // FR-AUTO-268: type-compatible writable page reference blocks as Set / Add item gates.
    if (!inMapList) {
      const writableRefs = writablePageRefEntries(values, graph.mode)
      for (const entry of writableRefs) {
        if (values) {
          if (entry.canSet) {
            const setTarget = valueRefToRuleTarget(entry.ref, 'set', values)
            const setExpected = targetExpectedType(setTarget, 'set', values)
            const setOk =
              isAny ||
              outType.type === 'nothing' ||
              !setExpected ||
              isTypeCompatible(outType, setExpected)
            if (setOk) {
              addKindOption({
                id: `drop:ref:set:${entry.key}`,
                kind: 'value_source',
                ref: entry.ref,
                connectPortId: 'set',
                group: 'Write Page Value',
                category: 'action',
                title: `Set ${entry.label}`,
                description: `Write this value into ${entry.label}.`,
              })
            }
          }
          if (entry.canAppend) {
            const appendTarget = valueRefToRuleTarget(
              entry.ref,
              'append',
              values,
            )
            const appendExpected = targetExpectedType(
              appendTarget,
              'append',
              values,
            )
            const appendOk =
              isAny ||
              !appendExpected ||
              isTypeCompatible(outType, appendExpected)
            if (appendOk) {
              addKindOption({
                id: `drop:ref:append:${entry.key}`,
                kind: 'value_source',
                ref: entry.ref,
                connectPortId: 'append',
                group: 'Write Page Value',
                category: 'action',
                title: `Add to ${entry.label}`,
                description: `Append this item onto ${entry.label}.`,
              })
            }
          }
        }
      }
    }

    // Compatible installed Plugin Triggers, Queries & Commands accepting `outType` as param 0
    if (catalog && graph.mode === 'rules') {
      const trigCheck = canAddNodeKind(graph, 'trigger', {
        parentLoopId,
        catalog,
      })
      const canFeedTrigger =
        !parentLoopId && invalidTriggerInputReason(graph, anchorNodeId) === null
      const pqCheck = canAddNodeKind(graph, 'plugin_query', {
        parentLoopId,
        catalog,
      })
      const callCheck = canAddNodeKind(graph, 'call', { catalog })
      const pluginTriggers: DroppableStep[] = []
      const pluginQueries: DroppableStep[] = []
      const pluginCalls: DroppableStep[] = []
      for (const plugin of catalog.plugins) {
        const section = pluginSectionLabel(plugin, catalog)
        if (canFeedTrigger) {
          for (const trigger of plugin.triggers) {
            const params = trigger.params
            if (params.length === 0) continue
            const p0 = params[0]
            if (!isAny && !isTypeCompatible(outType, p0.type)) continue
            pluginTriggers.push({
              id: `drop:trig:${plugin.id}.${trigger.name}`,
              kind: 'trigger',
              pluginInstallationId: plugin.id,
              triggerName: trigger.name,
              section,
              connectPortId: 'arg:0',
              group: 'Plugin Triggers',
              category: 'trigger',
              title: `${plugin.name}.${trigger.name}(${p0.name})`,
              description:
                trigger.about ||
                `Trigger when ${plugin.name} emits ${trigger.name}.`,
              disabledReason: trigCheck.allowed ? null : trigCheck.reason,
            })
          }
        }
        for (const fn of plugin.functions) {
          if (fn.params.length === 0) continue
          const p0 = fn.params[0]
          if (!isAny && !isTypeCompatible(outType, p0.type)) continue
          if (fn.kind === 'query') {
            pluginQueries.push({
              id: `drop:pq:${plugin.id}.${fn.name}`,
              kind: 'plugin_query',
              pluginInstallationId: plugin.id,
              functionName: fn.name,
              section,
              connectPortId: 'arg:0',
              group: 'Plugin Queries',
              category: 'plugin',
              title: `${plugin.name}.${fn.name}(${p0.name})`,
              description:
                fn.about ||
                `Query ${plugin.name} and use its ${compactTypeLabel(fn.returns)} result.`,
              disabledReason: pqCheck.allowed ? null : pqCheck.reason,
            })
          } else if (fn.kind === 'command' && !parentLoopId) {
            pluginCalls.push({
              id: `drop:call:${plugin.id}.${fn.name}`,
              kind: 'call',
              pluginInstallationId: plugin.id,
              functionName: fn.name,
              section,
              connectPortId: 'arg:0',
              group: 'Plugin Calls',
              category: 'plugin',
              title: `${plugin.name}.${fn.name}(${p0.name})`,
              description:
                fn.about || `Run ${plugin.name} command (scheduled flows).`,
              disabledReason: callCheck.allowed ? null : callCheck.reason,
            })
          }
        }
      }
      const sortBySectionAndTitle = (a: DroppableStep, b: DroppableStep) =>
        (a.section ?? '').localeCompare(b.section ?? '') ||
        a.title.localeCompare(b.title)
      pluginTriggers.sort(sortBySectionAndTitle)
      pluginQueries.sort(sortBySectionAndTitle)
      pluginCalls.sort(sortBySectionAndTitle)
      outSteps.push(...pluginTriggers, ...pluginQueries, ...pluginCalls)
    }
    return outSteps
  }

  // `direction === 'in'`: dragging backward from a `bool` (`When`) input port
  if (port.kind === 'bool') {
    const isNotGate =
      anchorNode.kind === 'logic_gate' && anchorNode.op === 'not'
    const isConditionalWhen =
      anchorNode.kind === 'transform' &&
      anchorNode.config.kind === 'conditional' &&
      anchorPortId === 'when'
    if (graph.mode === 'rules' || inMapList) {
      if (!inMapList && !isNotGate && !isConditionalWhen) {
        addKindOption({
          id: 'drop:in:trigger',
          kind: 'trigger',
          connectPortId: 'out',
          group: 'Inputs & Logic',
          category: 'trigger',
          title: 'Trigger',
          description: 'Start this branch from a value change or schedule.',
        })
      }
      addKindOption({
        id: 'drop:in:condition',
        kind: 'condition',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'condition',
        title: 'Condition',
        description: 'Compare a value and wire its match into this port.',
      })
      addKindOption({
        id: 'drop:in:gate:and',
        kind: 'logic_gate',
        gateOp: 'and',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'logic_gate',
        title: 'Match All (AND)',
        description: 'Combine multiple inputs with AND.',
      })
      addKindOption({
        id: 'drop:in:gate:or',
        kind: 'logic_gate',
        gateOp: 'or',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'logic_gate',
        title: 'Match Any (OR)',
        description: 'Combine multiple inputs with OR.',
      })
      addKindOption({
        id: 'drop:in:gate:not',
        kind: 'logic_gate',
        gateOp: 'not',
        connectPortId: 'out',
        group: 'Inputs & Logic',
        category: 'logic_gate',
        title: 'NOT',
        description: 'Invert a condition before wiring here.',
      })
    }
    if (
      !inMapList &&
      !isNotGate &&
      !isConditionalWhen &&
      anchorNode.kind !== 'logic_gate'
    ) {
      addKindOption({
        id: 'drop:in:filter_list',
        kind: 'filter_list',
        connectPortId: 'then',
        group: 'Lists & Tables',
        category: 'transform',
        title: 'Filter List',
        description: 'Run a Filter List transform right before this block.',
      })
      addKindOption({
        id: 'drop:in:map_list',
        kind: 'map_list',
        connectPortId: 'then',
        group: 'Lists & Tables',
        category: 'transform',
        title: 'Map List',
        description: 'Run a Map List transform right before this block.',
      })
      addKindOption({
        id: 'drop:in:math',
        kind: 'math',
        connectPortId: 'then',
        group: 'Math & Branching',
        category: 'transform',
        title: 'Math',
        description: 'Run a Math transform right before this block.',
      })
      for (const entry of writablePageRefEntries(values, graph.mode)) {
        addKindOption({
          id: `drop:in:ref:${entry.key}`,
          kind: 'value_source',
          ref: entry.ref,
          connectPortId: 'then',
          group: 'Write Page Value',
          category: 'action',
          title: entry.canAppend
            ? `Set / Add to ${entry.label}`
            : `Set ${entry.label}`,
          description: `Run ${entry.label} write gate right before this block.`,
        })
      }
      if (graph.mode === 'rules') {
        const queries = (catalog?.plugins ?? [])
          .flatMap((plugin) =>
            plugin.functions
              .filter((fn) => fn.kind === 'query')
              .map((fn) => ({ plugin, fn })),
          )
          .sort((a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.fn.name.localeCompare(b.fn.name),
          )
        for (const { plugin, fn } of queries) {
          addKindOption({
            id: `drop:in:pq:${plugin.id}.${fn.name}`,
            kind: 'plugin_query',
            pluginInstallationId: plugin.id,
            functionName: fn.name,
            section: pluginSectionLabel(plugin, catalog),
            connectPortId: 'then',
            group: 'Plugin Queries',
            category: 'plugin',
            title: `${plugin.name}.${fn.name}`,
            description:
              fn.about || `Run ${plugin.name} query right before this block.`,
          })
        }
        const commands = (catalog?.plugins ?? [])
          .flatMap((plugin) =>
            plugin.functions
              .filter((fn) => fn.kind === 'command')
              .map((fn) => ({ plugin, fn })),
          )
          .sort((a, b) =>
            a.plugin.name.localeCompare(b.plugin.name) ||
            a.plugin.id.localeCompare(b.plugin.id) ||
            a.fn.name.localeCompare(b.fn.name),
          )
        for (const { plugin, fn } of commands) {
          addKindOption({
            id: `drop:in:call:${plugin.id}.${fn.name}`,
            kind: 'call',
            pluginInstallationId: plugin.id,
            functionName: fn.name,
            section: pluginSectionLabel(plugin, catalog),
            connectPortId: 'then',
            group: 'Plugin Calls',
            category: 'plugin',
            title: `${plugin.name}.${fn.name}`,
            description:
              fn.about || `Run ${plugin.name} command right before this block.`,
          })
        }
      }
    }
    return outSteps
  }

  return outSteps
}

/**
 * Spawns a new block from `step` at grid-snapped `dropPos` and immediately
 * wires it to `anchorNodeId:anchorPortId` without shifting any existing cards.
 */
export function createNodeFromWireDrop(
  graph: FlowGraph,
  anchorNodeId: string,
  anchorPortId: string,
  direction: 'out' | 'in',
  step: DroppableStep,
  dropPos: NodePosition,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): { graph: FlowGraph; nodeId: string } | null {
  const anchorNode = graph.nodes[anchorNodeId]
  if (!anchorNode || step.disabledReason) return null

  const isCompactValue =
    step.kind === 'value_source' &&
    step.valueMode !== 'template' &&
    !step.ref
  const cardWidth =
    step.kind === 'logic_gate'
      ? GATE_NODE_WIDTH
      : isCompactValue
        ? VALUE_NODE_WIDTH
        : NODE_WIDTH
  const portY =
    step.kind === 'logic_gate'
      ? Math.round(GATE_NODE_HEIGHT / 2)
      : isCompactValue
        ? Math.round(VALUE_NODE_HEIGHT / 2)
        : NODE_PORT_Y
  const preferredPos = snapToFlowGrid({
    x: direction === 'out' ? dropPos.x : dropPos.x - cardWidth,
    y: dropPos.y - portY,
  })

  let transformConfig: TransformConfig | undefined
  if (
    (step.kind === 'compose' || step.kind === 'object_transform') &&
    step.objectTransformMode
  ) {
    transformConfig = {
      kind: 'object_transform',
      source: null,
      itemName: 'entry',
      mode: step.objectTransformMode,
      fields: [],
    }
  } else if (
    step.kind === 'plugin_query' &&
    step.pluginInstallationId &&
    step.functionName
  ) {
    const fn = catalog?.plugins
      .find((p) => p.id === step.pluginInstallationId)
      ?.functions.find(
        (f) => f.name === step.functionName && f.kind === 'query',
      )
    transformConfig = {
      kind: 'plugin_query',
      pluginInstallationId: step.pluginInstallationId,
      functionName: step.functionName,
      args: Array.from({ length: fn?.params.length ?? 1 }, () => ({
        kind: 'empty' as const,
      })),
    }
  }

  const created = addNode(graph, step.kind, {
    pos: preferredPos,
    gateOp: step.gateOp,
    ref: step.ref,
    pluginInstallationId: step.pluginInstallationId,
    functionName: step.functionName,
    triggerName: step.triggerName,
    parentLoopId: anchorNode.parentLoopId,
    ...(anchorNode.kind === 'loop_start' && direction === 'out'
      ? { afterNodeId: anchorNodeId }
      : {}),
    ...(step.valueMode === 'template'
      ? {
          value: {
            kind: 'template' as const,
            segments: [{ kind: 'text' as const, text: '' }],
            inputs: [],
          },
        }
      : {}),
    transformConfig,
    values,
    catalog,
  })
  if (!created) return null

  let next = created.graph
  if (
    step.kind === 'value_source' &&
    !step.ref &&
    (step.connectPortId === 'gate' || step.connectPortId === 'set')
  ) {
    next = updateNode(
      next,
      created.nodeId,
      (n) =>
        n.kind === 'value_source'
          ? { ...n, ref: { kind: 'page_value', attrs: {} }, writeOp: 'set' }
          : n,
      values,
      catalog,
    )
  }
  if (step.kind === 'call' && step.pluginInstallationId && step.functionName) {
    const fn = catalog?.plugins
      .find((p) => p.id === step.pluginInstallationId)
      ?.functions.find((f) => f.name === step.functionName)
    next = updateNode(
      next,
      created.nodeId,
      (n) =>
        n.kind === 'call'
          ? {
              ...n,
              pluginInstallationId: step.pluginInstallationId ?? '',
              functionName: step.functionName ?? '',
              args: Array.from({ length: fn?.params.length ?? 1 }, () => ({
                kind: 'empty' as const,
              })),
            }
          : n,
      values,
      catalog,
    )
  }

  // FR-AUTO-267 / FR-AUTO-269: when dragging a wire from/to a root-canvas
  // causal block to spawn another causal block (including writable reference
  // Set / Add item gates), wire `Then -> When` automatically so causality stays
  // connected without extra manual dragging.
  const createdNode = next.nodes[created.nodeId]
  const createdAcceptsGate =
    hasWhenGatePort(createdNode, next.mode, values) &&
    (createdNode?.kind !== 'value_source' ||
      step.connectPortId === 'set' ||
      step.connectPortId === 'append')
  const anchorAcceptsGate =
    hasWhenGatePort(anchorNode, next.mode, values) &&
    (anchorNode.kind !== 'value_source' ||
      anchorPortId === 'set' ||
      anchorPortId === 'append' ||
      anchorPortId === 'gate')
  if (
    direction === 'out' &&
    step.connectPortId !== 'gate' &&
    hasActiveCausalityOut(next, anchorNode, values) &&
    createdAcceptsGate
  ) {
    next = connectPorts(
      next,
      anchorNodeId,
      'then',
      created.nodeId,
      'gate',
      values,
      catalog,
    )
  } else if (
    direction === 'in' &&
    step.connectPortId !== 'then' &&
    hasActiveCausalityOut(next, createdNode, values) &&
    anchorAcceptsGate
  ) {
    next = connectPorts(
      next,
      created.nodeId,
      'then',
      anchorNodeId,
      'gate',
      values,
      catalog,
    )
  }

  const wired =
    direction === 'out'
      ? connectPorts(
          next,
          anchorNodeId,
          anchorPortId,
          created.nodeId,
          step.connectPortId,
          values,
          catalog,
        )
      : connectPorts(
          next,
          created.nodeId,
          step.connectPortId,
          anchorNodeId,
          anchorPortId,
          values,
          catalog,
          step.kind === 'value_source' && step.connectPortId === 'then'
            ? { convertReadValueToTrigger: false }
            : undefined,
        )

  return { graph: wired, nodeId: created.nodeId }
}
