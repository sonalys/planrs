/**
 * Wire-drop-to-empty-canvas contextual node discovery and creation
 * (`FR-AUTO-233`, `DR-0077`).
 */

import type { ExpressionValues } from './expressionValues'
import type { PluginCatalog } from './automations'
import {
  type AddableNodeKind,
  compactTypeLabel,
  type FlowGraph,
  isTypeCompatible,
  type LogicGateOp,
  nodeHasUpstreamTrigger,
  type NodePosition,
  resolvePortOutputType,
  type TransformConfig,
} from './flowCatalog'
import {
  computeNodePorts,
  GATE_NODE_HEIGHT,
  GATE_NODE_WIDTH,
  LOOP_PORT_Y,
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
  updateNode,
} from './flowGraphMutations'

// ---------------------------------------------------------------------------
// Wire-drop-to-empty-canvas contextual creation (`FR-AUTO-233`, DR-0077)
// ---------------------------------------------------------------------------

/** One contextually valid block offered when dragging a wire into empty canvas space. */
export interface DroppableStep {
  id: string
  kind: AddableNodeKind
  gateOp?: LogicGateOp
  objectTransformMode?: 'object' | 'merge' | 'list' | 'extract'
  valueMode?: 'template'
  pluginAlias?: string
  functionName?: string
  /** Port ID on the newly spawned node that wires to the dragged anchor port. */
  connectPortId: string
  group: 'Inputs & Logic' | 'Transforms' | 'Actions' | 'Plugins'
  category:
    | 'trigger'
    | 'value_source'
    | 'condition'
    | 'logic_gate'
    | 'transform'
    | 'loop'
    | 'action'
    | 'plugin'
  title: string
  description: string
  disabledReason: string | null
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
  const inForEach = parentContainer?.kind === 'for_each'
  const inMapList = parentContainer?.kind === 'map_list'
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
      const anchorCarriesFlow =
        anchorNode.kind === 'trigger' ||
        anchorNode.kind === 'formula_source' ||
        anchorNode.kind === 'loop_start' ||
        anchorNode.kind === 'set' ||
        anchorNode.kind === 'append' ||
        anchorNode.kind === 'for_each' ||
        anchorNode.kind === 'call' ||
        nodeHasUpstreamTrigger(graph, anchorNodeId)

      if (!parentLoopId && graph.mode === 'rules') {
        addKindOption({
          id: 'drop:condition:gate',
          kind: 'condition',
          connectPortId: 'gate',
          group: 'Inputs & Logic',
          category: 'condition',
          title: 'Condition',
          description: 'Filter this branch with a value comparison.',
        })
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
        if (!anchorCarriesFlow) {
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
        }
      }
      addKindOption(
        {
          id: 'drop:set:gate',
          kind: 'set',
          connectPortId: 'gate',
          group: 'Actions',
          category: 'action',
          title: 'Set Value',
          description: 'Write a literal, wired value, text template, or clear.',
        },
        { afterNodeId: anchorNodeId },
      )
      if (graph.mode === 'rules') {
        addKindOption(
          {
            id: 'drop:append:gate',
            kind: 'append',
            connectPortId: 'gate',
            group: 'Actions',
            category: 'action',
            title: 'Add to List',
            description: 'Append a typed item to a list property or cell.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:for_each:gate',
            kind: 'for_each',
            connectPortId: 'gate',
            group: 'Actions',
            category: 'loop',
            title: 'For Each Loop',
            description: 'Run actions for every row or entry in a list.',
          },
          { afterNodeId: anchorNodeId },
        )
        addKindOption(
          {
            id: 'drop:call:gate',
            kind: 'call',
            connectPortId: 'gate',
            group: 'Plugins',
            category: 'plugin',
            title: 'Plugin Call',
            description: 'Run an installed plugin command (scheduled flows).',
          },
          { afterNodeId: anchorNodeId },
        )
        if (
          !parentLoopId &&
          (catalog?.plugins ?? []).some((p) =>
            p.functions.some((f) => f.kind === 'query'),
          )
        ) {
          addKindOption(
            {
              id: 'drop:plugin_query:gate',
              kind: 'plugin_query',
              connectPortId: 'gate',
              group: 'Plugins',
              category: 'plugin',
              title: 'Plugin Query',
              description:
                'Fetch data from an installed plugin when this trigger or condition holds.',
            },
            { afterNodeId: anchorNodeId },
          )
        }
      }
      return outSteps
    }

    // `data` output -> offer type-compatible Conditions, Transforms, Actions, and Plugins
    const outType = resolvePortOutputType(
      anchorNode,
      anchorPortId,
      graph,
      values,
      catalog,
    )
    const isAny = !outType || outType.type === 'any'

    if ((!parentLoopId || inMapList) && graph.mode === 'rules') {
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

    if (!inForEach) {
      if (isAny || outType.type === 'list') {
        const listHasStructuredItems =
          isAny ||
          (outType.type === 'list' &&
            (!outType.item ||
              outType.item.type === 'any' ||
              outType.item.type === 'record' ||
              outType.item.type === 'dict' ||
              outType.item.type === 'coordinates'))
        if (!inMapList) {
          addKindOption({
            id: 'drop:map_list',
            kind: 'map_list',
            connectPortId: 'list',
            group: 'Transforms',
            category: 'transform',
            title: 'Map List',
            description:
              'Transform every item in this list into a new value (list.map).',
          })
        }
        addKindOption({
          id: 'drop:list_item',
          kind: 'list_item',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Get List Item',
          description:
            'Read the first, last, or indexed item/object from this list.',
        })
        if (listHasStructuredItems) {
          addKindOption({
            id: 'drop:object_transform',
            kind: 'object_transform',
            objectTransformMode: 'extract',
            connectPortId: 'source',
            group: 'Transforms',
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
            group: 'Transforms',
            category: 'transform',
            title: 'Update Object',
            description:
              'Override fields on every object in this list (e.g. check all entries).',
          })
        }
        addKindOption({
          id: 'drop:filter_rows',
          kind: 'filter_rows',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Filter Rows / Entries',
          description:
            'Keep table rows or checklist items matching a predicate.',
        })
        addKindOption({
          id: 'drop:column_aggregate',
          kind: 'column_aggregate',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Column Aggregate',
          description: 'Sum, average, count, min, max, unique, or join a list.',
        })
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
          group: 'Transforms',
          category: 'transform',
          title: 'Unpack Fields',
          description: 'Expose an output port for every field on this object.',
        })
        addKindOption({
          id: 'drop:object_transform:merge',
          kind: 'object_transform',
          objectTransformMode: 'merge',
          connectPortId: 'source',
          group: 'Transforms',
          category: 'transform',
          title: 'Update Object',
          description: 'Override or add fields on this object.',
        })
      }
      addKindOption({
        id: 'drop:compose:object',
        kind: 'compose',
        objectTransformMode: 'object',
        connectPortId: 'field:__add__',
        group: 'Transforms',
        category: 'transform',
        title: 'Compose Object',
        description:
          'Drop values into named input dots to build a single object output.',
      })
      addKindOption({
        id: 'drop:compose:list',
        kind: 'compose',
        objectTransformMode: 'list',
        connectPortId: 'field:__add__',
        group: 'Transforms',
        category: 'transform',
        title: 'Compose List',
        description:
          'Drop values into input dots to build a single list output.',
      })
      addKindOption({
        id: 'drop:template',
        kind: 'value_source',
        valueMode: 'template',
        connectPortId: 'input:__add__',
        group: 'Transforms',
        category: 'value_source',
        title: 'Text Template',
        description:
          'Attach inputs and compose text with inline #references.',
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
          group: 'Transforms',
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
          group: 'Transforms',
          category: 'transform',
          title: 'Date / Time',
          description: 'Offset a date by days or hours, or format it.',
        })
      }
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
          group: 'Transforms',
          category: 'transform',
          title: 'Text Transform',
          description: 'Trim whitespace, lowercase, uppercase, or length.',
        })
      }
    }

    if (!inMapList) {
      addKindOption({
        id: 'drop:set:val',
        kind: 'set',
        connectPortId: 'value',
        group: 'Actions',
        category: 'action',
        title: 'Set Value',
        description: 'Write this value into a page property or cell.',
      })
      if (graph.mode === 'rules') {
        addKindOption({
          id: 'drop:append:val',
          kind: 'append',
          connectPortId: 'value',
          group: 'Actions',
          category: 'action',
          title: 'Add to List',
          description: 'Append this value onto a list property or cell.',
        })
      }
      if (
        !parentLoopId &&
        graph.mode === 'rules' &&
        (isAny || outType.type === 'list')
      ) {
        addKindOption({
          id: 'drop:for_each:list',
          kind: 'for_each',
          connectPortId: 'list',
          group: 'Actions',
          category: 'loop',
          title: 'For Each Loop',
          description: 'Loop over every item in this list.',
        })
      }
    }

    // Compatible installed Plugin Queries & Commands accepting `outType` as param 0
    if (catalog && graph.mode === 'rules' && !inForEach) {
      const pqCheck = canAddNodeKind(graph, 'plugin_query', {
        parentLoopId,
        catalog,
      })
      const callCheck = canAddNodeKind(graph, 'call', { catalog })
      for (const plugin of catalog.plugins) {
        for (const fn of plugin.functions) {
          if (fn.params.length === 0) continue
          const p0 = fn.params[0]
          if (!isAny && !isTypeCompatible(outType, p0.type)) continue
          if (fn.kind === 'query') {
            outSteps.push({
              id: `drop:pq:${plugin.alias}.${fn.name}`,
              kind: 'plugin_query',
              pluginAlias: plugin.alias,
              functionName: fn.name,
              connectPortId: 'arg:0',
              group: 'Plugins',
              category: 'plugin',
              title: `${plugin.name}: ${fn.name}(${p0.name})`,
              description:
                fn.about ||
                `Call ${plugin.alias}.${fn.name} and use its ${compactTypeLabel(fn.returns)} result.`,
              disabledReason: pqCheck.allowed ? null : pqCheck.reason,
            })
          } else if (fn.kind === 'command' && !parentLoopId) {
            outSteps.push({
              id: `drop:call:${plugin.alias}.${fn.name}`,
              kind: 'call',
              pluginAlias: plugin.alias,
              functionName: fn.name,
              connectPortId: 'arg:0',
              group: 'Plugins',
              category: 'plugin',
              title: `${plugin.name}: ${fn.name}(${p0.name})`,
              description:
                fn.about || `Run ${plugin.alias}.${fn.name} command.`,
              disabledReason: callCheck.allowed ? null : callCheck.reason,
            })
          }
        }
      }
    }
    return outSteps
  }

  // `direction === 'in'`: dragging backward from a `bool` (`When`) input port
  if (port.kind === 'bool') {
    const isNotGate =
      anchorNode.kind === 'logic_gate' && anchorNode.op === 'not'
    if (!parentLoopId && graph.mode === 'rules') {
      if (!isNotGate) {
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
    if (!isNotGate && anchorNode.kind !== 'logic_gate') {
      addKindOption({
        id: 'drop:in:set',
        kind: 'set',
        connectPortId: 'then',
        group: 'Actions',
        category: 'action',
        title: 'Set Value',
        description: 'Run a Set Value step right before this block.',
      })
      if (graph.mode === 'rules') {
        addKindOption({
          id: 'drop:in:append',
          kind: 'append',
          connectPortId: 'then',
          group: 'Actions',
          category: 'action',
          title: 'Add to List',
          description: 'Run an Add to List step right before this block.',
        })
        addKindOption({
          id: 'drop:in:for_each',
          kind: 'for_each',
          connectPortId: 'then',
          group: 'Actions',
          category: 'loop',
          title: 'For Each Loop',
          description: 'Run a For Each Loop right before this block.',
        })
        addKindOption({
          id: 'drop:in:call',
          kind: 'call',
          connectPortId: 'then',
          group: 'Plugins',
          category: 'plugin',
          title: 'Plugin Call',
          description: 'Run a Plugin Call step right before this block.',
        })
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

  const cardWidth =
    step.kind === 'logic_gate'
      ? GATE_NODE_WIDTH
      : step.kind === 'value_source' && step.valueMode !== 'template'
        ? VALUE_NODE_WIDTH
        : step.kind === 'for_each' || step.kind === 'map_list'
          ? 480
          : NODE_WIDTH
  const portY =
    step.kind === 'logic_gate'
      ? Math.round(GATE_NODE_HEIGHT / 2)
      : step.kind === 'value_source' && step.valueMode !== 'template'
        ? Math.round(VALUE_NODE_HEIGHT / 2)
        : step.kind === 'for_each' || step.kind === 'map_list'
          ? LOOP_PORT_Y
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
    step.pluginAlias &&
    step.functionName
  ) {
    const fn = catalog?.plugins
      .find((p) => p.alias === step.pluginAlias)
      ?.functions.find(
        (f) => f.name === step.functionName && f.kind === 'query',
      )
    transformConfig = {
      kind: 'plugin_query',
      pluginAlias: step.pluginAlias,
      functionName: step.functionName,
      args: Array.from({ length: fn?.params.length ?? 1 }, () => ({
        kind: 'empty' as const,
      })),
    }
  }

  const created = addNode(graph, step.kind, {
    pos: preferredPos,
    gateOp: step.gateOp,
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
  if (step.kind === 'call' && step.pluginAlias && step.functionName) {
    const fn = catalog?.plugins
      .find((p) => p.alias === step.pluginAlias)
      ?.functions.find((f) => f.name === step.functionName)
    next = updateNode(
      next,
      created.nodeId,
      (n) =>
        n.kind === 'call'
          ? {
              ...n,
              pluginAlias: step.pluginAlias ?? '',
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
        )

  return { graph: wired, nodeId: created.nodeId }
}
