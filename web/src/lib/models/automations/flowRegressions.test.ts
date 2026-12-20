import { beforeAll, describe, expect, it } from 'vitest'
import type { PluginCatalog } from '@/lib/api/plugins'
import {
  analyzeAutomation,
  initWasm,
  type RunAutomationReport,
  runAutomation,
  setPluginCatalog,
} from '@/lib/api/wasm'
import {
  type AutomationReport,
  flattenConditionExprToXml,
  isValidRhaiBindingName,
  isValidRhaiIdentifier,
} from './automations'
import { scheduleProblem } from './automationSchedule'
import { expressionValues } from './expressionValues'
import type { ExpressionValues } from './expressionValues'
import { computeTidyPositions } from './flowAutoLayout'
import { compileFlowToRules, compileFlowWithMap } from './flowCompile'
import { compileSlotInner, compileSlotToXml } from './flowCompileCodec'
import { decompileHeader } from './flowDecompileCodec'
import {
  graphProblems,
  mapProblemsToNodes,
  normalizeFlowRuleProblems,
} from './flowDiagnostics'
import {
  addNode,
  connectPorts,
  createEmptyFlowGraph,
  removeNode,
  updateNode,
} from './flowGraphMutations'
import { findLoopEndNode } from './flowCatalog'
import { hydrateFlowGraph } from './flowLegacyHydrator'
import { aggregateOpsForType } from './flowOperators'
import {
  deserializeFlowGraph,
  migrateLegacyCausality,
  serializeFlowGraph,
} from './flowSerialization'
import { decompileSlotXml } from './flowSlotDecoder'
import {
  loopItemFieldOutputs,
  mapInputFieldOutputs,
  resolveSlotValueType,
  transformFieldOutputs,
} from './flowTypeResolver'
import type {
  FlowGraph,
  FlowNode,
  MapListNode,
  TransformNode,
} from './flowTypes'
import {
  automationFromRulesDraft,
  type RulesDraft,
  type StoredFlowEdge,
  sanitizeFlowGraph,
} from './rulesDraft'

const EMPTY_VALUES: ExpressionValues = {
  values: [],
  columns: [],
  variables: [],
}

describe('automation flow wave 1 regressions', () => {
  it('uses field_out: prefix when synthesizing object_transform field wires', () => {
    const graph = deserializeFlowGraph(
      {
        v: 1,
        mode: 'rules',
        nodes: [
          {
            id: 'n1',
            kind: 'trigger',
            pos: { x: 0, y: 0 },
            data: { events: [] },
          },
          {
            id: 'n2',
            kind: 'map_list',
            pos: { x: 200, y: 0 },
            data: {
              list: { kind: 'empty' },
              itemName: 'item',
              bodyNodeIds: ['n3', 'n4', 'n5', 'n6'],
            },
          },
          {
            id: 'n3',
            kind: 'loop_start',
            pos: { x: 0, y: 0 },
            parentLoopId: 'n2',
            data: {},
          },
          {
            id: 'n4',
            kind: 'loop_end',
            pos: { x: 400, y: 0 },
            parentLoopId: 'n2',
            data: { result: { kind: 'empty' } },
          },
          {
            id: 'n5',
            kind: 'transform',
            pos: { x: 100, y: 0 },
            parentLoopId: 'n2',
            data: {
              config: {
                kind: 'object_transform',
                source: null,
                itemName: 'item',
                mode: 'object',
                fields: [],
              },
            },
          },
          {
            id: 'n6',
            kind: 'transform',
            pos: { x: 250, y: 0 },
            parentLoopId: 'n2',
            data: {
              config: {
                kind: 'object_transform',
                source: null,
                itemName: 'item',
                mode: 'object',
                fields: [
                  {
                    id: 'f1',
                    key: 'fromTx',
                    value: {
                      kind: 'ref',
                      ref: {
                        kind: 'transform_output',
                        nodeId: 'n5',
                        field: 'foo',
                      },
                    },
                  },
                  {
                    id: 'f2',
                    key: 'fromItem',
                    value: {
                      kind: 'ref',
                      ref: {
                        kind: 'item_field',
                        item: 'item',
                        field: 'bar',
                      },
                    },
                  },
                ],
              },
            },
          },
        ],
        edges: [],
      },
      'a1',
      'Synth ports',
      true,
    )
    const txEdge = graph.edges.find(
      (e) => e.fromNodeId === 'n5' && e.toNodeId === 'n6',
    )
    const itemEdge = graph.edges.find(
      (e) => e.fromNodeId === 'n3' && e.toNodeId === 'n6',
    )
    expect(txEdge?.fromPortId).toBe('field_out:foo')
    expect(itemEdge?.fromPortId).toBe('field_out:bar')
  })

  it('strips trace_plan within the 256 KiB buffer window instead of dropping flow', () => {
    const makeGraph = (pad: string): FlowGraph => ({
      id: 'a_big',
      name: 'Big flow',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { property: 'p1' },
              event: 'changed',
            },
          ],
        },
        n2: {
          id: 'n2',
          category: 'transform',
          kind: 'map_list',
          pos: { x: 200, y: 0 },
          list: {
            kind: 'ref',
            ref: { kind: 'page_value', attrs: { property: 'items' } },
          },
          itemName: 'item',
          bodyNodeIds: ['n3', 'n4', 'n7'],
        },
        n3: {
          id: 'n3',
          category: 'trigger',
          kind: 'loop_start',
          pos: { x: 40, y: 80 },
          parentLoopId: 'n2',
        },
        n4: {
          id: 'n4',
          category: 'transform',
          kind: 'loop_end',
          pos: { x: 300, y: 80 },
          parentLoopId: 'n2',
          result: { kind: 'empty' },
        },
        n7: {
          id: 'n7',
          category: 'transform',
          kind: 'transform',
          pos: { x: 170, y: 80 },
          parentLoopId: 'n2',
          config: {
            kind: 'string_op',
            op: 'trim',
            input: { kind: 'literal', valueType: 'string', value: 'ok' },
          },
        },
        n5: {
          id: 'n5',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 400, y: 0 },
          ref: { kind: 'page_value', attrs: { property: 'out' } },
          writeOp: 'set',
        },
        n6: {
          id: 'n6',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 0, y: 200 },
          ref: { kind: 'clock', which: 'today' },
          value: { kind: 'literal', valueType: 'string', value: pad },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n2',
          fromPortId: 'then',
          toNodeId: 'n5',
          toPortId: 'gate',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n5',
          toPortId: 'set',
        },
        {
          id: 'e4',
          kind: 'data',
          fromNodeId: 'n7',
          fromPortId: 'out',
          toNodeId: 'n4',
          toPortId: 'result',
        },
      ],
    })
    const probeDraft = compileFlowWithMap(makeGraph('')).draft
    expect(probeDraft.flow).toBeDefined()
    const probeMap = probeDraft.flow?.nodes.find((n) => n.id === 'n2')
    expect(probeMap?.data.trace_plan).toBeDefined()
    const withPlanLen = new TextEncoder().encode(
      JSON.stringify(probeDraft.flow),
    ).length
    const nodeCount = probeDraft.flow?.nodes.length ?? 0
    const padLen = 256 * 1024 - withPlanLen - Math.floor((nodeCount * 4) / 2)
    expect(withPlanLen + padLen).toBeGreaterThan(256 * 1024 - nodeCount * 4)
    expect(withPlanLen + padLen).toBeLessThanOrEqual(256 * 1024)
    const graph = makeGraph('x'.repeat(padLen))
    const { draft } = compileFlowWithMap(graph)
    expect(draft.flow).toBeDefined()
    expect(sanitizeFlowGraph(draft.flow)).toBeDefined()
    const mapStored = draft.flow?.nodes.find((n) => n.id === 'n2')
    expect(mapStored?.data.trace_plan).toBeUndefined()
  })

  it('preserves elseActions when hydrating an if action with a logic_gate condition', () => {
    const draft: RulesDraft = {
      id: 'a_else',
      name: 'Else gate',
      enabled: true,
      rules: [
        {
          on: '<expression v="1"><value property="status"/>.changed</expression>',
          if: [],
          actions: [
            {
              kind: 'if',
              condition: {
                op: 'or',
                node_id: 'g1',
                items: [
                  '<expression v="1"><value property="status"/> == "a"</expression>',
                  '<expression v="1"><value property="status"/> == "b"</expression>',
                ],
              },
              actions: [
                {
                  kind: 'set',
                  target: { property: 'out' },
                  value: '<expression v="1">"yes"</expression>',
                },
              ],
              elseActions: [
                {
                  kind: 'set',
                  target: { property: 'out' },
                  value: '<expression v="1">"no"</expression>',
                },
              ],
            },
          ],
        },
      ],
      functions: [],
    }
    const hydrated = hydrateFlowGraph(draft)
    const notGates = Object.values(hydrated.nodes).filter(
      (n) => n.kind === 'logic_gate' && n.op === 'not',
    )
    expect(notGates).toHaveLength(1)
    const compiled = compileFlowWithMap(hydrated)
    const json = JSON.stringify(compiled.draft.rules)
    expect(json).toContain('yes')
    expect(json).toContain('no')
  })

  it('tracks notify action_label and link inline refs and let-bound plugin_query mentions', () => {
    const buildGuardGraph = (slotField: 'actionLabel' | 'link'): FlowGraph => ({
      id: `a_inline_${slotField}`,
      name: 'Inline notify guard',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { property: 'p1' },
              event: 'changed',
            },
          ],
        },
        n2: {
          id: 'n2',
          category: 'condition',
          kind: 'condition',
          pos: { x: 160, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            operator: 'eq',
            left: {
              kind: 'ref',
              ref: { kind: 'page_value', attrs: { property: 'ready' } },
            },
            right: { kind: 'literal', valueType: 'boolean', value: true },
          },
        },
        n3: {
          id: 'n3',
          category: 'plugin',
          kind: 'transform',
          pos: { x: 320, y: 0 },
          config: {
            kind: 'plugin_query',
            pluginInstallationId: 'inst1',
            functionName: 'fetch_label',
            args: [],
          },
        },
        n4: {
          id: 'n4',
          category: 'action',
          kind: 'notify',
          pos: { x: 480, y: 0 },
          title: { kind: 'literal', valueType: 'string', value: 'Hi' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel:
            slotField === 'actionLabel'
              ? { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n3' } }
              : { kind: 'empty' },
          link:
            slotField === 'link'
              ? { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n3' } }
              : { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n3',
          toPortId: 'gate',
        },
        {
          id: 'e3',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n4',
          toPortId: 'gate',
        },
      ],
    })
    for (const slotField of ['actionLabel', 'link'] as const) {
      const { draft } = compileFlowWithMap(buildGuardGraph(slotField))
      const rule = draft.rules[0]
      expect(rule?.if).toHaveLength(1)
      expect(JSON.stringify(rule?.if)).toContain('ready')
      expect(JSON.stringify(rule?.actions)).toContain('fetch_label')
    }

    const buildLetGraph = (slotField: 'actionLabel' | 'link'): FlowGraph => ({
      id: `a_let_${slotField}`,
      name: 'Let notify invoke',
      enabled: true,
      mode: 'rules',
      nextId: 12,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { property: 'p1' },
              event: 'changed',
            },
          ],
        },
        n2: {
          id: 'n2',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 200 },
          events: [
            {
              kind: 'value_change',
              attrs: { property: 'p2' },
              event: 'changed',
            },
          ],
        },
        n3: {
          id: 'n3',
          category: 'plugin',
          kind: 'transform',
          pos: { x: 200, y: 0 },
          config: {
            kind: 'plugin_query',
            pluginInstallationId: 'inst1',
            functionName: 'lookup',
            args: [],
          },
        },
        n4: {
          id: 'n4',
          category: 'action',
          kind: 'notify',
          pos: { x: 420, y: 0 },
          title: { kind: 'literal', valueType: 'string', value: 'Ping' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel:
            slotField === 'actionLabel'
              ? { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n3' } }
              : { kind: 'empty' },
          link:
            slotField === 'link'
              ? { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n3' } }
              : { kind: 'empty' },
        },
        n5: {
          id: 'n5',
          category: 'action',
          kind: 'set',
          pos: { x: 420, y: 200 },
          target: { property: 'shared_out' },
          value: { kind: 'literal', valueType: 'string', value: 'done' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n3',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n3',
          fromPortId: 'then',
          toNodeId: 'n4',
          toPortId: 'gate',
        },
        {
          id: 'e3',
          kind: 'bool',
          fromNodeId: 'n3',
          fromPortId: 'then',
          toNodeId: 'n5',
          toPortId: 'gate',
        },
        {
          id: 'e4',
          kind: 'bool',
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n5',
          toPortId: 'gate',
        },
      ],
    })
    for (const slotField of ['actionLabel', 'link'] as const) {
      const { draft } = compileFlowWithMap(buildLetGraph(slotField))
      const ruleActions = draft.rules[0]?.actions ?? []
      const letAction = ruleActions.find((a) => a.kind === 'let')
      const invokeAction = ruleActions.find((a) => a.kind === 'invoke')
      const notifyAction = ruleActions.find((a) => a.kind === 'notify')
      expect(invokeAction?.kind).toBe('invoke')
      expect(letAction?.kind).toBe('let')
      expect(notifyAction?.kind).toBe('notify')
      if (letAction?.kind === 'let' && notifyAction?.kind === 'notify') {
        const refText =
          slotField === 'actionLabel'
            ? notifyAction.action_label
            : typeof notifyAction.link === 'string'
              ? notifyAction.link
              : ''
        expect(refText).toContain(letAction.as)
      }
    }
  })

  it('scrubs notify slots, template map_input segments, and dangling call_result aliases on removeNode', () => {
    const base: FlowGraph = {
      id: 'a_scrub',
      name: 'Scrub',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [],
        },
        n2: {
          id: 'n2',
          category: 'plugin',
          kind: 'call',
          pos: { x: 200, y: 0 },
          pluginInstallationId: 'inst',
          functionName: 'run',
          args: [],
          as: 'res',
        },
        n3: {
          id: 'n3',
          category: 'transform',
          kind: 'map_list',
          pos: { x: 200, y: 120 },
          list: { kind: 'empty' },
          itemName: 'item',
          bodyNodeIds: [],
        },
        n4: {
          id: 'n4',
          category: 'action',
          kind: 'notify',
          pos: { x: 400, y: 0 },
          title: {
            kind: 'template',
            segments: [
              { kind: 'text', text: 'x:' },
              {
                kind: 'ref',
                ref: { kind: 'map_input', mapNodeId: 'n3', inputId: 'p1' },
              },
            ],
          },
          body: {
            kind: 'ref',
            ref: { kind: 'call_result', alias: 'res' },
          },
          recipient: {
            kind: 'ref',
            ref: { kind: 'call_result', alias: 'res' },
          },
          actionLabel: {
            kind: 'ref',
            ref: { kind: 'call_result', alias: 'res' },
          },
          link: {
            kind: 'ref',
            ref: { kind: 'call_result', alias: 'res' },
          },
        },
      },
      edges: [],
    }
    const afterCall = removeNode(base, 'n2')
    const afterMap = removeNode(afterCall, 'n3')
    const notify = afterMap.nodes.n4
    expect(notify?.kind).toBe('notify')
    if (notify?.kind === 'notify') {
      expect(notify.title).toEqual({
        kind: 'template',
        segments: [{ kind: 'text', text: 'x:' }],
      })
      expect(notify.body).toEqual({ kind: 'empty' })
      expect(notify.recipient).toEqual({ kind: 'empty' })
      expect(notify.actionLabel).toEqual({ kind: 'empty' })
      expect(notify.link).toEqual({ kind: 'empty' })
    }
  })

  it('decodes mixed-case and underscore plugin trigger names up to 64 chars', () => {
    const okName = '_OnEvent_2'
    const exact64 = `A${'b'.repeat(63)}`
    const tooLong65 = `A${'b'.repeat(64)}`
    expect(
      decompileHeader(
        `<expression v="1"><plugin id="p1"/>.${okName}(1)</expression>`,
      ),
    ).toEqual([
      {
        kind: 'plugin_trigger',
        pluginInstallationId: 'p1',
        triggerName: okName,
        args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
      },
    ])
    expect(
      decompileHeader(
        `<expression v="1"><plugin id="p1"/>.${exact64}</expression>`,
      )[0]?.kind,
    ).toBe('plugin_trigger')
    expect(
      decompileHeader(
        `<expression v="1"><plugin id="p1"/>.${tooLong65}</expression>`,
      )[0]?.kind,
    ).toBe('expr')
  })

  it('skips empty template interpolations, compiles empty record to #{}, and wraps binary/unary receivers', () => {
    const graph: FlowGraph = {
      id: 'a_codec',
      name: 'Codec',
      enabled: true,
      mode: 'rules',
      nextId: 5,
      nodes: {
        n1: {
          id: 'n1',
          category: 'transform',
          kind: 'transform',
          pos: { x: 0, y: 0 },
          config: {
            kind: 'string_op',
            op: 'trim',
            input: { kind: 'expr', xml: '<expression v="1">a + b</expression>' },
          },
        },
        n2: {
          id: 'n2',
          category: 'transform',
          kind: 'transform',
          pos: { x: 0, y: 100 },
          config: {
            kind: 'math',
            op: 'abs',
            left: { kind: 'expr', xml: '<expression v="1">-x</expression>' },
          },
        },
      },
      edges: [],
    }
    const ctx = {
      graph,
      boundNodeIds: new Map<string, string>(),
      visited: new Set<string>(),
    }
    expect(compileSlotInner({ kind: 'record', fields: {} }, ctx)).toBe('#{}')
    expect(
      compileSlotInner(
        {
          kind: 'template',
          segments: [
            { kind: 'text', text: 'hi' },
            { kind: 'expr', xml: '<expression v="1"></expression>' },
          ],
        },
        ctx,
      ),
    ).toBe('`hi`')
    expect(
      compileSlotToXml(
        {
          kind: 'ref',
          ref: { kind: 'transform_output', nodeId: 'n1' },
        },
        graph,
      ),
    ).toContain('(a + b).trim()')
    expect(
      compileSlotToXml(
        {
          kind: 'ref',
          ref: { kind: 'transform_output', nodeId: 'n2' },
        },
        graph,
      ),
    ).toContain('(-x).abs()')
  })

  it('handles escaped trailing backslashes and backtick literals when splitting method calls', () => {
    const makeCtx = () => ({
      ruleIndex: 0,
      allocId: () => 'n99',
      legacyIdMap: new Map<string, string>(),
      conditions: [],
      logicGates: [],
      transforms: [] as TransformNode[],
      transformByKey: new Map<string, string>(),
      callAliases: new Set<string>(),
      itemName: 'item',
    })
    const quotedCtx = makeCtx()
    const quoted = decompileSlotXml(
      '<expression v="1"><plugin id="p1"/>.lookup("(", "\\\\")</expression>',
      quotedCtx,
    )
    expect(quoted.kind).toBe('ref')
    expect(quotedCtx.transforms[0]?.config.kind).toBe('plugin_query')
    if (quotedCtx.transforms[0]?.config.kind === 'plugin_query') {
      expect(quotedCtx.transforms[0].config.args).toHaveLength(2)
    }

    const fmtCtx = makeCtx()
    const fmt = decompileSlotXml(
      '<expression v="1">today.format("(\\\\")</expression>',
      fmtCtx,
    )
    expect(fmt.kind).toBe('ref')
    expect(fmtCtx.transforms[0]?.config.kind).toBe('date_calc')

    const btCtx = makeCtx()
    const bt = decompileSlotXml(
      '<expression v="1"><plugin id="p1"/>.lookup(`(a\\`)</expression>',
      btCtx,
    )
    expect(bt.kind).toBe('ref')
    expect(btCtx.transforms[0]?.config.kind).toBe('plugin_query')

    const btEscCtx = makeCtx()
    const btEsc = decompileSlotXml(
      '<expression v="1"><plugin id="p1"/>.lookup(`a``(b`)</expression>',
      btEscCtx,
    )
    expect(btEsc.kind).toBe('ref')
    expect(btEscCtx.transforms[0]?.config.kind).toBe('plugin_query')
  })

  it('preserves underscores in v_col_ column IDs in flowTypeResolver', () => {
    const colId = 'col_custom_1'
    const values: ExpressionValues = {
      ...EMPTY_VALUES,
      values: [
        {
          name: 'Tasks',
          node: 'value',
          attrs: { block: 'tbl_1' },
          path: ['Tasks'],
          type: 'list',
          key: 'tbl_1',
        },
      ],
      columns: [
        {
          name: 'Score',
          node: 'column',
          attrs: { id: colId },
          path: ['Tasks', 'Score'],
          type: 'integer',
        },
      ],
      variables: [
        {
          key: 'tbl_1',
          name: 'Tasks',
          label: 'Tasks',
          description: '',
          path: ['Tasks'],
          handle: {
            kind: 'list',
            block: 'tbl_1',
            in_page: true,
            fields: {
              [`v_col_${colId}`]: {
                name: 'Score',
                type: 'integer',
              },
            },
            source: {
              kind: 'table',
              block: 'tbl_1',
              label: 'Tasks',
              columns: { [`v_col_${colId}`]: colId },
              fields: { [`v_col_${colId}`]: 'Score' },
            },
          },
        },
      ],
    }
    const mapNode: MapListNode = {
      id: 'n1',
      category: 'transform',
      kind: 'map_list',
      pos: { x: 0, y: 0 },
      list: {
        kind: 'ref',
        ref: { kind: 'page_value', attrs: { block: 'tbl_1' } },
      },
      itemName: 'item',
      passInputs: [{ id: 'p1', key: 'rowRef' }],
      bodyNodeIds: ['n2'],
    }
    const txNode: TransformNode = {
      id: 'n3',
      category: 'transform',
      kind: 'transform',
      pos: { x: 0, y: 0 },
      config: {
        kind: 'object_transform',
        source: null,
        itemName: 'item',
        mode: 'object',
        fields: [
          {
            id: 'f1',
            key: 'Score',
            keyColumn: colId,
            value: { kind: 'literal', valueType: 'integer', value: '1' },
          },
        ],
      },
      outputType: {
        type: 'record',
        fields: { [`v_col_${colId}`]: { type: 'integer' } },
      },
    }
    const graph: FlowGraph = {
      id: 'a_col',
      name: 'Col ID',
      enabled: true,
      mode: 'rules',
      nextId: 5,
      nodes: {
        n1: mapNode,
        n2: {
          id: 'n2',
          category: 'value_source',
          kind: 'map_input',
          pos: { x: 0, y: 0 },
          parentLoopId: 'n1',
          inputId: 'p1',
        },
        n3: txNode,
      },
      edges: [
        {
          id: 'e1',
          kind: 'data',
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n1',
          toPortId: 'pass:p1',
        },
      ],
    }
    expect(
      loopItemFieldOutputs(mapNode, graph, values).map((o) => o.portId),
    ).toContain(`col_out:${colId}`)
    expect(
      mapInputFieldOutputs(
        graph.nodes.n2 as Extract<
          FlowGraph['nodes'][string],
          { kind: 'map_input' }
        >,
        graph,
        values,
      ).map((o) => o.portId),
    ).toContain(`col_out:${colId}`)
    expect(
      transformFieldOutputs(
        {
          ...txNode,
          config: {
            kind: 'object_transform',
            source: { kind: 'page_value', attrs: { block: 'tbl_1' } },
            itemName: 'item',
            mode: 'extract',
            fields: [],
          },
        },
        graph,
        values,
      ).map((o) => o.portId),
    ).toContain(`col_out:${colId}`)
  })

  it('deserializes and tidies a 256-node branching DAG cleanly', () => {
    const nodes = []
    const edges: StoredFlowEdge[] = []
    nodes.push({
      id: 'n1',
      kind: 'trigger',
      pos: { x: 0, y: 0 },
      data: {
        events: [
          {
            kind: 'value_change',
            attrs: { property: 'p1' },
            event: 'changed',
          },
        ],
      },
    })
    for (let i = 2; i <= 256; i += 1) {
      nodes.push({
        id: `n${i}`,
        kind: 'condition',
        pos: { x: i * 10, y: 0 },
        data: {
          row: {
            kind: 'compare',
            id: `r${i}`,
            operator: 'eq',
            left: { kind: 'empty' },
            right: { kind: 'literal', valueType: 'number', value: '1' },
          },
        },
      })
    }
    for (let i = 1; i < 256; i += 1) {
      edges.push({
        id: `e${edges.length + 1}`,
        kind: 'bool',
        fromNodeId: `n${i}`,
        fromPortId: 'out',
        toNodeId: `n${i + 1}`,
        toPortId: 'gate',
      })
      if (i <= 20 && i % 2 === 1 && i + 2 <= 256) {
        edges.push({
          id: `e${edges.length + 1}`,
          kind: 'bool',
          fromNodeId: `n${i}`,
          fromPortId: 'else',
          toNodeId: `n${i + 2}`,
          toPortId: 'gate',
        })
      }
    }
    const graph = deserializeFlowGraph(
      { v: 1, mode: 'rules', nodes, edges },
      'a_perf',
      'Perf',
      true,
    )
    const positions = computeTidyPositions(graph)
    expect(Object.keys(positions)).toHaveLength(256)
  })

  it('migrates untriggered when-guards on conditional transforms via whenEdgeByNode', () => {
    const graph: FlowGraph = {
      id: 'a_when_mig',
      name: 'When migration',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { property: 'p1' },
              event: 'changed',
            },
          ],
        },
        n2: {
          id: 'n2',
          category: 'transform',
          kind: 'transform',
          pos: { x: 200, y: 0 },
          config: {
            kind: 'conditional',
            whenTrue: { kind: 'literal', valueType: 'string', value: 'yes' },
            whenFalse: { kind: 'literal', valueType: 'string', value: 'no' },
          },
        },
        n3: {
          id: 'n3',
          category: 'condition',
          kind: 'condition',
          pos: { x: 100, y: 140 },
          row: {
            kind: 'compare',
            id: 'r1',
            operator: 'eq',
            left: {
              kind: 'ref',
              ref: { kind: 'page_value', attrs: { property: 'flag' } },
            },
            right: { kind: 'literal', valueType: 'boolean', value: true },
          },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'when',
        },
      ],
    }
    migrateLegacyCausality(graph)
    expect(
      graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === 'n3' &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
  })

  it('preserves transitive control-flow ordering through logic_gate in migrateLegacyCausality', () => {
    const graph: FlowGraph = {
      id: 'a_gate_topo',
      name: 'Gate topo',
      enabled: true,
      mode: 'rules',
      nextId: 30,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { property: 'p1' },
              event: 'changed',
            },
          ],
        },
        n2: {
          id: 'n2',
          category: 'action',
          kind: 'set',
          pos: { x: 600, y: 0 },
          target: { property: 'out' },
          value: { kind: 'empty' },
        },
        n10: {
          id: 'n10',
          category: 'condition',
          kind: 'condition',
          pos: { x: 200, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            operator: 'eq',
            left: { kind: 'empty' },
            right: { kind: 'literal', valueType: 'string', value: 'ok' },
          },
        },
        n11: {
          id: 'n11',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 400, y: 0 },
          op: 'not',
          inputCount: 1,
        },
        n20: {
          id: 'n20',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 180 },
          config: {
            kind: 'string_op',
            op: 'trim',
            input: {
              kind: 'ref',
              ref: { kind: 'page_value', attrs: { property: 'raw' } },
            },
          },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n10',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n10',
          fromPortId: 'out',
          toNodeId: 'n11',
          toPortId: 'in:0',
        },
        {
          id: 'e3',
          kind: 'bool',
          fromNodeId: 'n11',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'gate',
        },
        {
          id: 'e4',
          kind: 'data',
          fromNodeId: 'n20',
          fromPortId: 'out',
          toNodeId: 'n10',
          toPortId: 'left',
        },
        {
          id: 'e5',
          kind: 'data',
          fromNodeId: 'n20',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'value',
        },
      ],
    }
    migrateLegacyCausality(graph)
    expect(
      graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n1' &&
          e.toNodeId === 'n20' &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
    expect(
      graph.edges.some(
        (e) =>
          e.kind === 'bool' &&
          e.fromNodeId === 'n20' &&
          e.toNodeId === 'n10' &&
          e.toPortId === 'gate',
      ),
    ).toBe(true)
    expect(
      graph.edges.some(
        (e) => e.kind === 'bool' && e.fromNodeId === 'n11' && e.toNodeId === 'n20',
      ),
    ).toBe(false)
  })

  it('only treats mode-matching root nodes as flow roots in migrateLegacyCausality', () => {
    const rulesWithStrayFormula: FlowGraph = {
      id: 'a_mode_root',
      name: 'Mode root',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'formula_source',
          pos: { x: 0, y: 0 },
          watches: [],
        },
        n2: {
          id: 'n2',
          category: 'action',
          kind: 'set',
          pos: { x: 200, y: 0 },
          target: { property: 'out' },
          value: { kind: 'empty' },
        },
        n3: {
          id: 'n3',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 140 },
          config: {
            kind: 'string_op',
            op: 'trim',
            input: { kind: 'literal', valueType: 'string', value: 'a' },
          },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'data',
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'value',
        },
      ],
    }
    migrateLegacyCausality(rulesWithStrayFormula)
    expect(
      rulesWithStrayFormula.edges.some(
        (e) => e.kind === 'bool' && e.toNodeId === 'n3',
      ),
    ).toBe(false)
  })

  it('scrubs value_source.writeValue, trimmed call_result aliases, and transform cfg.source refs on removeNode', () => {
    const base: FlowGraph = {
      id: 'a_scrub_ext',
      name: 'Scrub ext',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n1: {
          id: 'n1',
          category: 'plugin',
          kind: 'call',
          pos: { x: 0, y: 0 },
          pluginInstallationId: 'inst',
          functionName: 'run',
          args: [],
          as: 'res',
        },
        n2: {
          id: 'n2',
          category: 'transform',
          kind: 'map_list',
          pos: { x: 0, y: 120 },
          list: { kind: 'empty' },
          itemName: 'item',
          bodyNodeIds: [],
        },
        n3: {
          id: 'n3',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 200, y: 0 },
          ref: { kind: 'page_value', attrs: { property: 'out' } },
          writeOp: 'set',
          writeValue: {
            kind: 'ref',
            ref: { kind: 'call_result', alias: ' res ' },
          },
        },
        n4: {
          id: 'n4',
          category: 'transform',
          kind: 'transform',
          pos: { x: 200, y: 100 },
          config: {
            kind: 'filter_rows',
            source: { kind: 'call_result', alias: ' res ' },
            itemName: 'item',
            predicate: { combinator: 'and', rows: [] },
          },
        },
        n5: {
          id: 'n5',
          category: 'transform',
          kind: 'transform',
          pos: { x: 200, y: 200 },
          config: {
            kind: 'column_aggregate',
            source: { kind: 'map_input', mapNodeId: 'n2', inputId: 'p1' },
            op: 'count',
          },
        },
        n6: {
          id: 'n6',
          category: 'transform',
          kind: 'transform',
          pos: { x: 200, y: 300 },
          config: {
            kind: 'list_item',
            source: { kind: 'call_result', alias: 'res' },
            mode: 'first',
            index: { kind: 'empty' },
          },
        },
        n7: {
          id: 'n7',
          category: 'transform',
          kind: 'transform',
          pos: { x: 200, y: 400 },
          config: {
            kind: 'object_transform',
            source: { kind: 'map_input', mapNodeId: 'n2', inputId: 'p1' },
            itemName: 'item',
            mode: 'object',
            fields: [],
          },
        },
        n8: {
          id: 'n8',
          category: 'action',
          kind: 'set',
          pos: { x: 400, y: 0 },
          target: { property: 'tpl' },
          value: {
            kind: 'template',
            segments: [
              { kind: 'text', text: 'v=' },
              { kind: 'ref', ref: { kind: 'call_result', alias: ' res ' } },
            ],
          },
        },
      },
      edges: [],
    }
    const after = removeNode(removeNode(base, 'n1'), 'n2')
    const vs = after.nodes.n3
    expect(vs?.kind === 'value_source' && vs.writeValue).toEqual({
      kind: 'empty',
    })
    for (const id of ['n4', 'n5', 'n6', 'n7'] as const) {
      const tx = after.nodes[id]
      expect(tx?.kind).toBe('transform')
      if (
        tx?.kind === 'transform' &&
        (tx.config.kind === 'filter_rows' ||
          tx.config.kind === 'column_aggregate' ||
          tx.config.kind === 'list_item' ||
          tx.config.kind === 'object_transform')
      ) {
        expect(tx.config.source).toBeNull()
      }
    }
    const setter = after.nodes.n8
    expect(setter?.kind === 'set' && setter.value).toEqual({
      kind: 'template',
      segments: [{ kind: 'text', text: 'v=' }],
    })
  })

  it('wraps receivers with trimmed prefixes, comparisons, ranges, in-operator, nested XML tags, and backtick interpolations', () => {
    const compileTrim = (rawInner: string): string => {
      const g: FlowGraph = {
        id: 'a_wrap',
        name: 'Wrap',
        enabled: true,
        mode: 'rules',
        nextId: 5,
        nodes: {
          n1: {
            id: 'n1',
            category: 'transform',
            kind: 'transform',
            pos: { x: 0, y: 0 },
            config: {
              kind: 'string_op',
              op: 'trim',
              input: {
                kind: 'expr',
                xml: `<expression v="1">${rawInner}</expression>`,
              },
            },
          },
        },
        edges: [],
      }
      return compileSlotToXml(
        { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n1' } },
        g,
      )
    }
    expect(compileTrim('  #{ a: 1 }')).toContain('(  #{ a: 1 }).trim()')
    expect(compileTrim('  if x { "a" } else { "b" }')).toContain(
      '(  if x { "a" } else { "b" }).trim()',
    )
    expect(compileTrim('  switch x { _ => "a" }')).toContain(
      '(  switch x { _ => "a" }).trim()',
    )
    expect(compileTrim('a < b')).toContain('(a < b).trim()')
    expect(compileTrim('a > b')).toContain('(a > b).trim()')
    expect(compileTrim('a<b && c>d')).toContain('(a<b && c>d).trim()')
    expect(compileTrim('1..5')).toContain('(1..5).trim()')
    expect(compileTrim('x in items')).toContain('(x in items).trim()')
    expect(compileTrim('index')).toContain('>index.trim()<')
    expect(compileTrim('obj.in')).toContain('>obj.in.trim()<')
    expect(compileTrim('fn(<value property="x+y"/>)')).toContain(
      '>fn(<value property="x+y"/>).trim()<',
    )
    expect(compileTrim('`hi ${a + b}`')).toContain('>`hi ${a + b}`.trim()<')
    expect(compileTrim('`hi ${"a`b"}` + "!"')).toContain(
      '(`hi ${"a`b"}` + "!").trim()',
    )
  })

  it('escapes leading newline when first emitted template segment follows an empty expression', () => {
    const graph: FlowGraph = {
      id: 'a_tpl_nl',
      name: 'Tpl newline',
      enabled: true,
      mode: 'rules',
      nextId: 5,
      nodes: {},
      edges: [],
    }
    const ctx = {
      graph,
      boundNodeIds: new Map<string, string>(),
      visited: new Set<string>(),
    }
    expect(
      compileSlotInner(
        {
          kind: 'template',
          segments: [
            { kind: 'expr', xml: '<expression v="1"></expression>' },
            { kind: 'text', text: '\nhello' },
          ],
        },
        ctx,
      ),
    ).toBe('`${&quot;\\n&quot;}hello`')
  })

  it('prefers exact column id over dashed match in findColumnByFieldKey', () => {
    const values: ExpressionValues = {
      ...EMPTY_VALUES,
      values: [
        {
          name: 'Tasks',
          node: 'value',
          attrs: { block: 'tbl_1' },
          path: ['Tasks'],
          type: 'list',
          key: 'tbl_1',
        },
      ],
      columns: [
        {
          name: 'Dashed',
          node: 'column',
          attrs: { id: 'col-a' },
          path: ['Tasks', 'Dashed'],
          type: 'string',
        },
        {
          name: 'Exact',
          node: 'column',
          attrs: { id: 'col_a' },
          path: ['Tasks', 'Exact'],
          type: 'integer',
        },
      ],
      variables: [
        {
          key: 'tbl_1',
          name: 'Tasks',
          label: 'Tasks',
          description: '',
          path: ['Tasks'],
          handle: {
            kind: 'list',
            block: 'tbl_1',
            in_page: true,
            fields: {
              v_col_col_a: { name: 'Exact', type: 'integer' },
            },
            source: {
              kind: 'table',
              block: 'tbl_1',
              label: 'Tasks',
              columns: { v_col_col_a: 'col_a' },
              fields: { v_col_col_a: 'Exact' },
            },
          },
        },
      ],
    }
    const mapNode: MapListNode = {
      id: 'n1',
      category: 'transform',
      kind: 'map_list',
      pos: { x: 0, y: 0 },
      list: {
        kind: 'ref',
        ref: { kind: 'page_value', attrs: { block: 'tbl_1' } },
      },
      itemName: 'item',
      bodyNodeIds: [],
    }
    const graph: FlowGraph = {
      id: 'a_col_prio',
      name: 'Col priority',
      enabled: true,
      mode: 'rules',
      nextId: 5,
      nodes: { n1: mapNode },
      edges: [],
    }
    const outputs = loopItemFieldOutputs(mapNode, graph, values)
    expect(outputs).toEqual([
      expect.objectContaining({
        portId: 'col_out:col_a',
        label: '#Exact',
      }),
    ])
  })

  it('picks smallest node id deterministically for duplicate loop_start nodes when synthesizing item wires', () => {
    const graph = deserializeFlowGraph(
      {
        v: 1,
        mode: 'rules',
        nodes: [
          {
            id: 'n1',
            kind: 'map_list',
            pos: { x: 0, y: 0 },
            data: {
              list: { kind: 'empty' },
              itemName: 'item',
              bodyNodeIds: ['n10', 'n3', 'n4', 'n5'],
            },
          },
          {
            id: 'n10',
            kind: 'loop_start',
            pos: { x: 0, y: 0 },
            parentLoopId: 'n1',
            data: {},
          },
          {
            id: 'n3',
            kind: 'loop_start',
            pos: { x: 0, y: 0 },
            parentLoopId: 'n1',
            data: {},
          },
          {
            id: 'n4',
            kind: 'loop_end',
            pos: { x: 400, y: 0 },
            parentLoopId: 'n1',
            data: { result: { kind: 'empty' } },
          },
          {
            id: 'n5',
            kind: 'transform',
            pos: { x: 200, y: 0 },
            parentLoopId: 'n1',
            data: {
              config: {
                kind: 'object_transform',
                source: null,
                itemName: 'item',
                mode: 'object',
                fields: [
                  {
                    id: 'f1',
                    key: 'x',
                    value: {
                      kind: 'ref',
                      ref: { kind: 'item_field', item: 'item', field: 'name' },
                    },
                  },
                ],
              },
            },
          },
        ],
        edges: [],
      },
      'a_dup_loop',
      'Dup loop',
      true,
    )
    const itemWire = graph.edges.find(
      (e) => e.kind === 'data' && e.toNodeId === 'n5',
    )
    expect(itemWire?.fromNodeId).toBe('n3')
  })
})

const W3_DOC = '0190a000-0000-7000-8000-000000000301'
const W3_PROP_NUM = '0190a000-0000-7000-8000-000000000302'
const W3_PROP_STR = '0190a000-0000-7000-8000-000000000303'
const W3_PROP_DATE = '0190a000-0000-7000-8000-000000000305'
const W3_PROP_LIST = '0190a000-0000-7000-8000-000000000306'
const W3_PROP_DICT = '0190a000-0000-7000-8000-000000000307'
const W3_CHECKLIST = '0190a000-0000-7000-8000-000000000308'

function w3Values(): ExpressionValues {
  return {
    variables: [
      {
        key: 'prop:num',
        label: 'Count',
        description: 'Page property',
        path: ['Properties'],
        name: 'Count',
        handle: {
          kind: 'property',
          name: 'Count',
          type: 'integer',
          source: { kind: 'property', label: 'Count' },
        },
      },
      {
        key: 'prop:str',
        label: 'Status',
        description: 'Page property',
        path: ['Properties'],
        name: 'Status',
        handle: {
          kind: 'property',
          name: 'Status',
          type: 'string',
          source: { kind: 'property', label: 'Status' },
        },
      },
      {
        key: 'prop:date',
        label: 'Due',
        description: 'Page property',
        path: ['Properties'],
        name: 'Due',
        handle: {
          kind: 'property',
          name: 'Due',
          type: 'date',
          source: { kind: 'property', label: 'Due' },
        },
      },
      {
        key: 'prop:tags',
        label: 'Tags',
        description: 'Page property',
        path: ['Properties'],
        name: 'Tags',
        handle: {
          kind: 'property',
          name: 'Tags',
          type: 'list',
          item_type: 'string',
          source: { kind: 'property', label: 'Tags' },
        },
      },
      {
        key: 'prop:meta',
        label: 'Meta',
        description: 'Page property',
        path: ['Properties'],
        name: 'Meta',
        handle: {
          kind: 'property',
          name: 'Meta',
          type: 'dict',
          source: { kind: 'property', label: 'Meta' },
        },
      },
      {
        key: 'list:tasks',
        label: 'Tasks',
        description: 'Checklist',
        path: [],
        name: 'Tasks',
        place: { block: W3_CHECKLIST },
        handle: {
          kind: 'list',
          block: W3_CHECKLIST,
          in_page: true,
          fields: {
            checked: { name: 'checked', type: 'boolean' },
            label: { name: 'label', type: 'string' },
          },
          source: {
            kind: 'checklist',
            label: 'Tasks',
            block: W3_CHECKLIST,
            fields: { checked: 'checked', label: 'label' },
          },
        },
      },
    ],
    values: [
      {
        node: 'value',
        attrs: { doc: W3_DOC, property: W3_PROP_NUM },
        name: 'Count',
        path: ['Properties'],
        type: 'integer',
        key: 'prop:num',
      },
      {
        node: 'value',
        attrs: { doc: W3_DOC, property: W3_PROP_STR },
        name: 'Status',
        path: ['Properties'],
        type: 'string',
        key: 'prop:str',
      },
      {
        node: 'value',
        attrs: { doc: W3_DOC, property: W3_PROP_DATE },
        name: 'Due',
        path: ['Properties'],
        type: 'date',
        key: 'prop:date',
      },
      {
        node: 'value',
        attrs: { doc: W3_DOC, property: W3_PROP_LIST },
        name: 'Tags',
        path: ['Properties'],
        type: 'list',
        key: 'prop:tags',
      },
      {
        node: 'value',
        attrs: { doc: W3_DOC, property: W3_PROP_DICT },
        name: 'Meta',
        path: ['Properties'],
        type: 'dict',
        key: 'prop:meta',
      },
      {
        node: 'value',
        attrs: { doc: W3_DOC, block: W3_CHECKLIST },
        name: 'Tasks',
        path: [],
        type: 'list',
        key: 'list:tasks',
      },
    ],
    columns: [],
  }
}

function w3PropKey(propId: string): string {
  return `v_${W3_DOC.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`
}

function w3BlockKey(blockId: string): string {
  return `v_${W3_DOC.replaceAll('-', '_')}_blk_${blockId.replaceAll('-', '_')}`
}

function w3Analyze(draft: RulesDraft): AutomationReport {
  const auto = automationFromRulesDraft(draft)
  const handles = {
    [w3PropKey(W3_PROP_NUM)]: {
      kind: 'property',
      name: 'Count',
      type: 'integer',
    },
    [w3PropKey(W3_PROP_STR)]: {
      kind: 'property',
      name: 'Status',
      type: 'string',
    },
    [w3PropKey(W3_PROP_DATE)]: {
      kind: 'property',
      name: 'Due',
      type: 'date',
    },
    [w3PropKey(W3_PROP_LIST)]: {
      kind: 'property',
      name: 'Tags',
      type: 'list',
      item_type: 'string',
    },
    [w3PropKey(W3_PROP_DICT)]: {
      kind: 'property',
      name: 'Meta',
      type: 'dict',
    },
    [w3BlockKey(W3_CHECKLIST)]: {
      kind: 'list',
      block: W3_CHECKLIST,
      in_page: true,
      fields: {
        checked: { name: 'checked', type: 'boolean' },
        label: { name: 'label', type: 'string' },
      },
    },
  }
  return JSON.parse(
    analyzeAutomation(
      JSON.stringify(auto),
      W3_DOC,
      JSON.stringify(handles),
      JSON.stringify({}),
      JSON.stringify([]),
    ),
  ) as AutomationReport
}

describe('automation flow wave 3 regressions', () => {
  beforeAll(async () => {
    await initWasm()
  })

  it('blocks Rhai injection via unvalidated identifiers in compile codec and reports diagnostics', () => {
    const values = w3Values()
    const weatherId = '0190a000-0000-7000-8000-000000000399'
    const catalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: { summary: { type: 'string' } },
              },
            },
          ],
          triggers: [],
        },
      ],
    }
    const graph: FlowGraph = {
      id: 'w3_inject',
      name: 'Inject',
      enabled: true,
      mode: 'rules',
      nextId: 30,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_STR },
              event: 'changed',
            },
          ],
        },
        n2: {
          id: 'n2',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'object_transform',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_DICT },
            },
            itemName: 'x| true) + (|y',
            mode: 'extract',
            extractField: 'k + "INJECTED"',
            fields: [],
          },
        },
        n3: {
          id: 'n3',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 80 },
          config: {
            kind: 'object_transform',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_DICT },
            },
            itemName: 'let',
            mode: 'object',
            fields: [
              {
                id: 'f1',
                key: 'k + "INJECTED"',
                fromField: 'bad + "INJECTED"',
                value: { kind: 'empty' },
              },
            ],
          },
        },
        n4: {
          id: 'n4',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 160 },
          config: {
            kind: 'filter_rows',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, block: W3_CHECKLIST },
            },
            itemName: 'x| true) + (|y',
            predicate: {
              combinator: 'and',
              rows: [
                {
                  kind: 'compare',
                  id: 'r1',
                  left: {
                    kind: 'ref',
                    ref: { kind: 'item_field', item: 'item', field: 'checked' },
                  },
                  operator: 'is_true',
                  right: { kind: 'empty' },
                },
              ],
            },
          },
        },
        n5: {
          id: 'n5',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 240 },
          config: {
            kind: 'plugin_query',
            pluginInstallationId: weatherId,
            functionName: 'current',
            args: [{ kind: 'literal', valueType: 'string', value: 'NYC' }],
            field: 'summary + "INJECTED"',
          },
        },
        n6: {
          id: 'n6',
          category: 'action',
          kind: 'set',
          pos: { x: 300, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: {
            kind: 'template',
            segments: [
              {
                kind: 'ref',
                ref: {
                  kind: 'call_result',
                  alias: 'let',
                  field: 'k + "INJECTED"',
                },
              },
              { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n2' } },
              { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n3' } },
              { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n4' } },
              { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n5' } },
            ],
          },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'data',
          fromNodeId: 'n2',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'input:a',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n3',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'input:b',
        },
        {
          id: 'e4',
          kind: 'data',
          fromNodeId: 'n4',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'input:c',
        },
        {
          id: 'e5',
          kind: 'data',
          fromNodeId: 'n5',
          fromPortId: 'out',
          toNodeId: 'n6',
          toPortId: 'input:d',
        },
      ],
    }

    for (const txId of ['n2', 'n3', 'n4', 'n5']) {
      const xml = compileSlotToXml(
        { kind: 'ref', ref: { kind: 'transform_output', nodeId: txId } },
        graph,
        catalog,
        values,
      )
      expect(xml).toBe('')
      expect(xml).not.toContain('INJECTED')
      expect(xml).not.toContain('| true)')
    }
    const callXml = compileSlotToXml(
      {
        kind: 'ref',
        ref: { kind: 'call_result', alias: 'let', field: 'k + "INJECTED"' },
      },
      graph,
      catalog,
      values,
    )
    expect(callXml).toBe('')
    const compiled = compileFlowToRules(graph, values, catalog)
    expect(JSON.stringify(compiled.rules)).not.toContain('INJECTED')
    expect(JSON.stringify(compiled.rules)).not.toContain('| true)')

    const problems = graphProblems(graph, values, catalog)
    for (const nid of ['n2', 'n3', 'n4', 'n5', 'n6']) {
      expect(problems.some((p) => p.nodeId === nid)).toBe(true)
    }
  })

  it('caps exponential bool logic-gate diamond without dropping guards or creating a JSON bomb', () => {
    const values = w3Values()
    const nodes: Record<string, FlowNode> = {
      n1: {
        id: 'n1',
        category: 'trigger',
        kind: 'trigger',
        pos: { x: 0, y: 0 },
        events: [
          {
            kind: 'value_change',
            attrs: { doc: W3_DOC, property: W3_PROP_NUM },
            event: 'changed',
          },
        ],
      },
      n2: {
        id: 'n2',
        category: 'condition',
        kind: 'condition',
        pos: { x: 100, y: 0 },
        row: {
          kind: 'compare',
          id: 'r0',
          left: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
            },
          },
          operator: 'gt',
          right: { kind: 'literal', valueType: 'integer', value: 0 },
        },
      },
      n_set: {
        id: 'n_set',
        category: 'action',
        kind: 'set',
        pos: { x: 900, y: 0 },
        target: { doc: W3_DOC, property: W3_PROP_STR },
        value: { kind: 'literal', valueType: 'string', value: 'done' },
      },
    }
    const edges: FlowGraph['edges'] = [
      {
        id: 'e_trig',
        kind: 'bool',
        fromNodeId: 'n1',
        fromPortId: 'out',
        toNodeId: 'n2',
        toPortId: 'gate',
      },
    ]
    let prevA = 'n2'
    let prevB = 'n2'
    let edgeSeq = 1
    for (let depth = 0; depth < 14; depth += 1) {
      const aId = `g_${depth}_a`
      const bId = `g_${depth}_b`
      nodes[aId] = {
        id: aId,
        category: 'condition',
        kind: 'logic_gate',
        op: 'and',
        inputCount: 2,
        pos: { x: 200 + depth * 40, y: -40 },
      }
      nodes[bId] = {
        id: bId,
        category: 'condition',
        kind: 'logic_gate',
        op: 'or',
        inputCount: 2,
        pos: { x: 200 + depth * 40, y: 40 },
      }
      edges.push(
        {
          id: `ed_${edgeSeq++}`,
          kind: 'bool',
          fromNodeId: prevA,
          fromPortId: 'out',
          toNodeId: aId,
          toPortId: 'in:0',
        },
        {
          id: `ed_${edgeSeq++}`,
          kind: 'bool',
          fromNodeId: prevB,
          fromPortId: 'out',
          toNodeId: aId,
          toPortId: 'in:1',
        },
        {
          id: `ed_${edgeSeq++}`,
          kind: 'bool',
          fromNodeId: prevA,
          fromPortId: 'out',
          toNodeId: bId,
          toPortId: 'in:0',
        },
        {
          id: `ed_${edgeSeq++}`,
          kind: 'bool',
          fromNodeId: prevB,
          fromPortId: 'out',
          toNodeId: bId,
          toPortId: 'in:1',
        },
      )
      prevA = aId
      prevB = bId
    }
    edges.push({
      id: 'e_final',
      kind: 'bool',
      fromNodeId: prevA,
      fromPortId: 'out',
      toNodeId: 'n_set',
      toPortId: 'gate',
    })
    const graph: FlowGraph = {
      id: 'w3_bool_diamond',
      name: 'Bool diamond',
      enabled: true,
      mode: 'rules',
      nextId: 100,
      nodes,
      edges,
    }

    const { draft, compileProblems } = compileFlowWithMap(graph, values)
    expect(JSON.stringify(draft).length).toBeLessThan(64_000)
    for (const rule of draft.rules) {
      expect(rule.actions).toEqual([])
    }
    expect(compileProblems.length).toBeGreaterThan(0)
    const problems = graphProblems(graph, values)
    expect(problems.some((p) => p.message.includes('complexity'))).toBe(true)
  })

  it('hoists pure-data diamonds to linear let bindings in rules and formula modes and diagnoses unhoistable loop diamonds', () => {
    const values = w3Values()
    const buildDiamond = (mode: 'rules' | 'formula'): FlowGraph => {
      const nodes: Record<string, FlowNode> = {
        n1:
          mode === 'rules'
            ? {
                id: 'n1',
                category: 'trigger',
                kind: 'trigger',
                pos: { x: 0, y: 0 },
                events: [
                  {
                    kind: 'value_change',
                    attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                    event: 'changed',
                  },
                ],
              }
            : {
                id: 'n1',
                category: 'trigger',
                kind: 'formula_source',
                pos: { x: 0, y: 0 },
                watches: [],
              },
        d0: {
          id: 'd0',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'math',
            op: 'add',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              },
            },
            right: { kind: 'literal', valueType: 'integer', value: 1 },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 800, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_NUM },
          value: { kind: 'empty' },
        },
      }
      const edges: FlowGraph['edges'] = [
        {
          id: 'e_ctrl',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ]
      let edgeSeq = 1
      for (let i = 1; i <= 12; i += 1) {
        const id = `d${i}`
        const prev = `d${i - 1}`
        nodes[id] = {
          id,
          category: 'transform',
          kind: 'transform',
          pos: { x: 100 + i * 40, y: 0 },
          config: {
            kind: 'math',
            op: 'add',
            left: { kind: 'empty' },
            right: { kind: 'empty' },
          },
        }
        edges.push(
          {
            id: `e_${edgeSeq++}`,
            kind: 'data',
            fromNodeId: prev,
            fromPortId: 'out',
            toNodeId: id,
            toPortId: 'left',
          },
          {
            id: `e_${edgeSeq++}`,
            kind: 'data',
            fromNodeId: prev,
            fromPortId: 'out',
            toNodeId: id,
            toPortId: 'right',
          },
        )
      }
      edges.push({
        id: 'e_out',
        kind: 'data',
        fromNodeId: 'd12',
        fromPortId: 'out',
        toNodeId: 'n_set',
        toPortId: 'value',
      })
      return {
        id: `w3_pure_diamond_${mode}`,
        name: `Pure diamond ${mode}`,
        enabled: true,
        mode,
        nextId: 50,
        nodes,
        edges,
      }
    }

    for (const mode of ['rules', 'formula'] as const) {
      const graph = buildDiamond(mode)
      const { draft, compileProblems } = compileFlowWithMap(graph, values)
      expect(compileProblems).toEqual([])
      expect(draft.rules).toHaveLength(1)
      expect(draft.rules[0].actions.length).toBeLessThanOrEqual(20)
      expect(draft.rules[0].actions.some((a) => a.kind === 'let')).toBe(true)
      expect(JSON.stringify(draft.rules).length).toBeLessThan(8_000)
      const report = w3Analyze(draft)
      expect(report.problems).toEqual([])
    }

    const loopNodes: Record<string, FlowNode> = {
      n1: {
        id: 'n1',
        category: 'trigger',
        kind: 'trigger',
        pos: { x: 0, y: 0 },
        events: [
          {
            kind: 'value_change',
            attrs: { doc: W3_DOC, property: W3_PROP_NUM },
            event: 'changed',
          },
        ],
      },
      ml: {
        id: 'ml',
        category: 'transform',
        kind: 'map_list',
        pos: { x: 100, y: 0 },
        list: {
          kind: 'ref',
          ref: { kind: 'page_value', attrs: { doc: W3_DOC, block: W3_CHECKLIST } },
        },
        itemName: 'entry',
        bodyNodeIds: [
          'ls',
          'le',
          ...Array.from({ length: 12 }, (_, i) => `ld${i}`),
        ],
      },
      ls: {
        id: 'ls',
        category: 'transform',
        kind: 'loop_start',
        parentLoopId: 'ml',
        pos: { x: 0, y: 0 },
      },
      le: {
        id: 'le',
        category: 'transform',
        kind: 'loop_end',
        parentLoopId: 'ml',
        pos: { x: 600, y: 0 },
        result: { kind: 'empty' },
      },
      n_set: {
        id: 'n_set',
        category: 'action',
        kind: 'set',
        pos: { x: 800, y: 0 },
        target: { doc: W3_DOC, property: W3_PROP_NUM },
        value: { kind: 'empty' },
      },
    }
    const loopEdges: FlowGraph['edges'] = [
      {
        id: 'el_ctrl',
        kind: 'bool',
        fromNodeId: 'n1',
        fromPortId: 'out',
        toNodeId: 'n_set',
        toPortId: 'gate',
      },
      {
        id: 'el_out',
        kind: 'data',
        fromNodeId: 'ml',
        fromPortId: 'out',
        toNodeId: 'n_set',
        toPortId: 'value',
      },
      {
        id: 'el_end',
        kind: 'data',
        fromNodeId: 'ld11',
        fromPortId: 'out',
        toNodeId: 'le',
        toPortId: 'result',
      },
    ]
    loopNodes.ld0 = {
      id: 'ld0',
      category: 'transform',
      kind: 'transform',
      parentLoopId: 'ml',
      pos: { x: 50, y: 0 },
      config: {
        kind: 'math',
        op: 'add',
        left: { kind: 'literal', valueType: 'integer', value: 1 },
        right: { kind: 'literal', valueType: 'integer', value: 2 },
      },
    }
    let eIdx = 1
    for (let i = 1; i < 12; i += 1) {
      loopNodes[`ld${i}`] = {
        id: `ld${i}`,
        category: 'transform',
        kind: 'transform',
        parentLoopId: 'ml',
        pos: { x: 50 + i * 30, y: 0 },
        config: {
          kind: 'math',
          op: 'add',
          left: { kind: 'empty' },
          right: { kind: 'empty' },
        },
      }
      loopEdges.push(
        {
          id: `eld_${eIdx++}`,
          kind: 'data',
          fromNodeId: `ld${i - 1}`,
          fromPortId: 'out',
          toNodeId: `ld${i}`,
          toPortId: 'left',
        },
        {
          id: `eld_${eIdx++}`,
          kind: 'data',
          fromNodeId: `ld${i - 1}`,
          fromPortId: 'out',
          toNodeId: `ld${i}`,
          toPortId: 'right',
        },
      )
    }
    const loopGraph: FlowGraph = {
      id: 'w3_loop_diamond',
      name: 'Loop diamond',
      enabled: true,
      mode: 'rules',
      nextId: 50,
      nodes: loopNodes,
      edges: loopEdges,
    }
    const { compileProblems } = compileFlowWithMap(loopGraph, values)
    expect(compileProblems.length).toBeGreaterThan(0)
    expect(
      graphProblems(loopGraph, values).some((p) =>
        p.message.includes('too complex') || p.message.includes('32 KB'),
      ),
    ).toBe(true)
  })

  it('preserves zero parameter for column_aggregate percentile and take', () => {
    const values = w3Values()
    const makeGraph = (op: 'percentile' | 'take', param: string | number): FlowGraph => ({
      id: `w3_agg_${op}_${param}`,
      name: 'Agg zero',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'transform',
          kind: 'transform',
          pos: { x: 0, y: 0 },
          config: {
            kind: 'column_aggregate',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
            op,
            param,
          },
        },
      },
      edges: [],
    })

    for (const param of ['0', 0] as const) {
      const pXml = compileSlotToXml(
        { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n1' } },
        makeGraph('percentile', param),
        null,
        values,
      )
      expect(pXml).toContain('.percentile(0)')
      expect(pXml).not.toContain('.percentile(90)')

      const tXml = compileSlotToXml(
        { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n1' } },
        makeGraph('take', param),
        null,
        values,
      )
      expect(tXml).toContain('.take(0)')
      expect(tXml).not.toContain('.take(5)')
    }
  })

  it('wraps conditional if/else receivers in object_transform extract and condition rows and passes WASM', () => {
    const values = w3Values()
    const graph: FlowGraph = {
      id: 'w3_wrap_if',
      name: 'Wrap if receivers',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              event: 'changed',
            },
          ],
        },
        n_cond_obj: {
          id: 'n_cond_obj',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'conditional',
            condition: {
              combinator: 'and',
              rows: [
                {
                  kind: 'compare',
                  id: 'r1',
                  left: {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                    },
                  },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: 0 },
                },
              ],
            },
            whenTrue: {
              kind: 'record',
              fields: {
                tag: { kind: 'literal', valueType: 'string', value: 'pos' },
              },
            },
            whenFalse: {
              kind: 'record',
              fields: {
                tag: { kind: 'literal', valueType: 'string', value: 'neg' },
              },
            },
          },
        },
        n_ext: {
          id: 'n_ext',
          category: 'transform',
          kind: 'transform',
          pos: { x: 200, y: 0 },
          config: {
            kind: 'object_transform',
            source: null,
            itemName: 'entry',
            mode: 'extract',
            extractField: 'tag',
            fields: [],
          },
        },
        n_cond_str: {
          id: 'n_cond_str',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 120 },
          config: {
            kind: 'conditional',
            condition: {
              combinator: 'and',
              rows: [
                {
                  kind: 'compare',
                  id: 'r2',
                  left: {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                    },
                  },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: 0 },
                },
              ],
            },
            whenTrue: { kind: 'literal', valueType: 'string', value: 'hello' },
            whenFalse: { kind: 'literal', valueType: 'string', value: '' },
          },
        },
        n_chk: {
          id: 'n_chk',
          category: 'condition',
          kind: 'condition',
          pos: { x: 300, y: 120 },
          row: {
            kind: 'compare',
            id: 'r3',
            left: { kind: 'empty' },
            operator: 'is_empty',
            right: { kind: 'empty' },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 450, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'data',
          fromNodeId: 'n_cond_obj',
          fromPortId: 'out',
          toNodeId: 'n_ext',
          toPortId: 'source',
        },
        {
          id: 'e2',
          kind: 'data',
          fromNodeId: 'n_ext',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n_cond_str',
          fromPortId: 'out',
          toNodeId: 'n_chk',
          toPortId: 'left',
        },
        {
          id: 'e4',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_chk',
          toPortId: 'gate',
        },
        {
          id: 'e5',
          kind: 'bool',
          fromNodeId: 'n_chk',
          fromPortId: 'else',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }

    const extXml = compileSlotToXml(
      { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n_ext' } },
      graph,
      null,
      values,
    )
    expect(extXml).toContain(').tag</expression>')

    const draft = compileFlowToRules(graph, values)
    expect(JSON.stringify(draft.rules)).toContain(').is_empty()')
    const report = w3Analyze(draft)
    expect(report.problems).toEqual([])
  })

  it('diagnoses empty, invalid, and duplicate keys in object_transform without silently dropping rows', () => {
    const values = w3Values()
    const graph: FlowGraph = {
      id: 'w3_obj_keys',
      name: 'Object keys',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_STR },
              event: 'changed',
            },
          ],
        },
        n_ext_empty: {
          id: 'n_ext_empty',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'object_transform',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_DICT },
            },
            itemName: 'entry',
            mode: 'extract',
            extractField: '',
            fields: [],
          },
        },
        n_obj_bad: {
          id: 'n_obj_bad',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 80 },
          config: {
            kind: 'object_transform',
            source: null,
            itemName: 'entry',
            mode: 'object',
            fields: [
              {
                id: 'f1',
                key: 'ok',
                value: { kind: 'literal', valueType: 'string', value: 'a' },
              },
              {
                id: 'f2',
                key: 'bad-key',
                value: { kind: 'literal', valueType: 'string', value: 'b' },
              },
            ],
          },
        },
        n_merge_dup: {
          id: 'n_merge_dup',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 160 },
          config: {
            kind: 'object_transform',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_DICT },
            },
            itemName: 'entry',
            mode: 'merge',
            fields: [
              {
                id: 'f1',
                key: 'same',
                value: { kind: 'literal', valueType: 'string', value: '1' },
              },
              {
                id: 'f2',
                key: 'same',
                value: { kind: 'literal', valueType: 'string', value: '2' },
              },
            ],
          },
        },
        n_s1: {
          id: 'n_s1',
          category: 'action',
          kind: 'set',
          pos: { x: 300, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: { kind: 'empty' },
        },
        n_s2: {
          id: 'n_s2',
          category: 'action',
          kind: 'set',
          pos: { x: 300, y: 80 },
          target: { doc: W3_DOC, property: W3_PROP_DICT },
          value: { kind: 'empty' },
        },
        n_s3: {
          id: 'n_s3',
          category: 'action',
          kind: 'set',
          pos: { x: 300, y: 160 },
          target: { doc: W3_DOC, property: W3_PROP_DICT },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'eo1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_s1',
          toPortId: 'gate',
        },
        {
          id: 'eo2',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_s2',
          toPortId: 'gate',
        },
        {
          id: 'eo3',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_s3',
          toPortId: 'gate',
        },
        {
          id: 'ed1',
          kind: 'data',
          fromNodeId: 'n_ext_empty',
          fromPortId: 'out',
          toNodeId: 'n_s1',
          toPortId: 'value',
        },
        {
          id: 'ed2',
          kind: 'data',
          fromNodeId: 'n_obj_bad',
          fromPortId: 'out',
          toNodeId: 'n_s2',
          toPortId: 'value',
        },
        {
          id: 'ed3',
          kind: 'data',
          fromNodeId: 'n_merge_dup',
          fromPortId: 'out',
          toNodeId: 'n_s3',
          toPortId: 'value',
        },
      ],
    }

    expect(
      compileSlotToXml(
        { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n_obj_bad' } },
        graph,
        null,
        values,
      ),
    ).toBe('')
    expect(
      compileSlotToXml(
        {
          kind: 'ref',
          ref: { kind: 'transform_output', nodeId: 'n_merge_dup' },
        },
        graph,
        null,
        values,
      ),
    ).toBe('')

    const problems = graphProblems(graph, values)
    expect(problems.some((p) => p.nodeId === 'n_ext_empty')).toBe(true)
    expect(problems.some((p) => p.nodeId === 'n_obj_bad')).toBe(true)
    expect(problems.some((p) => p.nodeId === 'n_merge_dup')).toBe(true)
  })

  it('deduplicates scheduled plugin_query across set and conditional notify actionLabel/link in rules and extracted helpers', () => {
    const values = w3Values()
    const weatherId = '0190a000-0000-7000-8000-000000000388'
    const catalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: {
                  summary: { type: 'string' },
                  action: { type: 'string' },
                  url: { type: 'reference' },
                },
              },
            },
          ],
          triggers: [],
        },
      ],
    }
    setPluginCatalog(JSON.stringify(catalog))
    try {
      const countQueryCalls = (obj: unknown): number =>
        (JSON.stringify(obj).match(/\.current\(/g) ?? []).length

      const seqGraph: FlowGraph = {
        id: 'w3_pq_seq',
        name: 'PQ seq',
        enabled: true,
        mode: 'rules',
        nextId: 20,
        nodes: {
          n1: {
            id: 'n1',
            category: 'trigger',
            kind: 'trigger',
            pos: { x: 0, y: 0 },
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '60',
                  unit: 'minutes',
                },
              },
            ],
          },
          pq: {
            id: 'pq',
            category: 'transform',
            kind: 'transform',
            pos: { x: 100, y: 120 },
            config: {
              kind: 'plugin_query',
              pluginInstallationId: weatherId,
              functionName: 'current',
              args: [{ kind: 'literal', valueType: 'string', value: 'NYC' }],
            },
          },
          n_set: {
            id: 'n_set',
            category: 'action',
            kind: 'set',
            pos: { x: 200, y: 0 },
            target: { doc: W3_DOC, property: W3_PROP_STR },
            value: { kind: 'empty' },
          },
          n_cond: {
            id: 'n_cond',
            category: 'condition',
            kind: 'condition',
            pos: { x: 350, y: 0 },
            row: {
              kind: 'compare',
              id: 'r1',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                },
              },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          },
          n_notify: {
            id: 'n_notify',
            category: 'action',
            kind: 'notify',
            pos: { x: 500, y: 0 },
            title: { kind: 'literal', valueType: 'string', value: 'Alert' },
            body: { kind: 'empty' },
            recipient: { kind: 'empty' },
            actionLabel: { kind: 'empty' },
            link: { kind: 'empty' },
          },
        },
        edges: [
          {
            id: 'e1',
            kind: 'bool',
            fromNodeId: 'n1',
            fromPortId: 'out',
            toNodeId: 'n_set',
            toPortId: 'gate',
          },
          {
            id: 'e2',
            kind: 'bool',
            fromNodeId: 'n_set',
            fromPortId: 'out',
            toNodeId: 'n_cond',
            toPortId: 'gate',
          },
          {
            id: 'e3',
            kind: 'bool',
            fromNodeId: 'n_cond',
            fromPortId: 'out',
            toNodeId: 'n_notify',
            toPortId: 'gate',
          },
          {
            id: 'e4',
            kind: 'data',
            fromNodeId: 'pq',
            fromPortId: 'field_out:summary',
            toNodeId: 'n_set',
            toPortId: 'value',
          },
          {
            id: 'e5',
            kind: 'data',
            fromNodeId: 'pq',
            fromPortId: 'field_out:action',
            toNodeId: 'n_notify',
            toPortId: 'action_label',
          },
          {
            id: 'e6',
            kind: 'data',
            fromNodeId: 'pq',
            fromPortId: 'field_out:url',
            toNodeId: 'n_notify',
            toPortId: 'link',
          },
        ],
      }
      const seqDraft = compileFlowToRules(seqGraph, values, catalog)
      expect(countQueryCalls(seqDraft.rules)).toBe(1)
      expect(w3Analyze(seqDraft).problems).toEqual([])

      const helperGraph: FlowGraph = {
        ...seqGraph,
        id: 'w3_pq_helper',
        edges: [
          ...seqGraph.edges,
          {
            id: 'e7',
            kind: 'bool',
            fromNodeId: 'n_cond',
            fromPortId: 'else',
            toNodeId: 'n_notify',
            toPortId: 'gate',
          },
        ],
      }
      const helperDraft = compileFlowToRules(helperGraph, values, catalog)
      expect(helperDraft.functions?.length).toBe(1)
      expect(countQueryCalls(helperDraft.functions)).toBe(1)
      expect(w3Analyze(helperDraft).problems).toEqual([])
    } finally {
      setPluginCatalog(JSON.stringify({ plugins: [] }))
    }
  })

  it('catches TS=0 / WASM-REJECT diagnostics gaps across date_calc, math, aggregates, schedules, nested loops, and templates', () => {
    const values = w3Values()
    expect(aggregateOpsForType({ type: 'user' }).map((o) => o.id)).toEqual([
      'count',
      'unique',
      'first',
      'last',
      'reverse',
      'take',
    ])
    expect(aggregateOpsForType({ type: 'any' }).map((o) => o.id)).toContain(
      'sum',
    )

    expect(
      scheduleProblem({
        kind: 'schedule',
        mode: 'cron',
        cron: '0 9 * * 1-5',
        time_zone: 'UTC',
      }),
    ).toBeNull()
    expect(
      scheduleProblem({
        kind: 'schedule',
        mode: 'cron',
        cron: '99 * * * *',
        time_zone: 'UTC',
      }),
    ).not.toBeNull()
    expect(
      scheduleProblem({
        kind: 'schedule',
        mode: 'cron',
        cron: '* * *',
        time_zone: 'UTC',
      }),
    ).not.toBeNull()

    const graph: FlowGraph = {
      id: 'w3_diag_gaps',
      name: 'Diag gaps',
      enabled: true,
      mode: 'rules',
      nextId: 40,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'schedule',
              schedule: {
                kind: 'schedule',
                mode: 'cron',
                cron: '*/0 * * * *',
                time_zone: 'UTC',
              },
            },
          ],
        },
        n_date: {
          id: 'n_date',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'date_calc',
            op: 'format',
            base: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W3_DOC, property: W3_PROP_DATE },
              },
            },
            amount: { kind: 'empty' },
            format: '   ',
          },
        },
        n_date_dur: {
          id: 'n_date_dur',
          category: 'transform',
          kind: 'transform',
          pos: { x: 40, y: 110 },
          config: {
            kind: 'date_calc',
            op: 'since_now',
            base: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W3_DOC, property: W3_PROP_DATE },
              },
            },
            amount: { kind: 'empty' },
          },
        },
        n_math_bad: {
          id: 'n_math_bad',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 80 },
          config: {
            kind: 'math',
            op: 'round',
            left: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: 'n_date_dur' },
            },
            right: { kind: 'empty' },
          },
        },
        n_math_ok: {
          id: 'n_math_ok',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 140 },
          config: {
            kind: 'math',
            op: 'abs',
            left: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: 'n_date_dur' },
            },
            right: { kind: 'empty' },
          },
        },
        n_pct_bad: {
          id: 'n_pct_bad',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 200 },
          config: {
            kind: 'column_aggregate',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
            op: 'percentile',
            param: '150',
          },
        },
        n_take_bad: {
          id: 'n_take_bad',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 260 },
          config: {
            kind: 'column_aggregate',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
            op: 'take',
            param: '-2',
          },
        },
        n_unique: {
          id: 'n_unique',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 320 },
          config: {
            kind: 'column_aggregate',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
            op: 'unique',
          },
        },
        n_tpl_set: {
          id: 'n_tpl_set',
          category: 'action',
          kind: 'set',
          pos: { x: 300, y: 320 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: {
            kind: 'template',
            segments: [
              { kind: 'text', text: 'Tags: ' },
              {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: 'n_unique' },
              },
            ],
          },
        },
        n_outer_loop: {
          id: 'n_outer_loop',
          category: 'transform',
          kind: 'map_list',
          pos: { x: 100, y: 420 },
          list: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
          },
          itemName: 'a',
          bodyNodeIds: ['n_ols', 'n_ole', 'n_inner_loop'],
        },
        n_ols: {
          id: 'n_ols',
          category: 'transform',
          kind: 'loop_start',
          parentLoopId: 'n_outer_loop',
          pos: { x: 0, y: 0 },
        },
        n_ole: {
          id: 'n_ole',
          category: 'transform',
          kind: 'loop_end',
          parentLoopId: 'n_outer_loop',
          pos: { x: 400, y: 0 },
          result: {
            kind: 'ref',
            ref: { kind: 'transform_output', nodeId: 'n_inner_loop' },
          },
        },
        n_inner_loop: {
          id: 'n_inner_loop',
          category: 'transform',
          kind: 'filter_list',
          parentLoopId: 'n_outer_loop',
          pos: { x: 150, y: 0 },
          list: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
          },
          itemName: 'b',
          bodyNodeIds: ['n_ils', 'n_ile'],
        },
        n_ils: {
          id: 'n_ils',
          category: 'transform',
          kind: 'loop_start',
          parentLoopId: 'n_inner_loop',
          pos: { x: 0, y: 0 },
        },
        n_ile: {
          id: 'n_ile',
          category: 'transform',
          kind: 'loop_end',
          parentLoopId: 'n_inner_loop',
          pos: { x: 200, y: 0 },
          result: { kind: 'literal', valueType: 'boolean', value: true },
        },
        n_loop_set: {
          id: 'n_loop_set',
          category: 'action',
          kind: 'set',
          pos: { x: 600, y: 420 },
          target: { doc: W3_DOC, property: W3_PROP_LIST },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_tpl_set',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_outer_loop',
          toPortId: 'gate',
        },
        {
          id: 'e2c',
          kind: 'bool',
          fromNodeId: 'n_outer_loop',
          fromPortId: 'out',
          toNodeId: 'n_loop_set',
          toPortId: 'gate',
        },
        {
          id: 'e2d',
          kind: 'data',
          fromNodeId: 'n_outer_loop',
          fromPortId: 'out',
          toNodeId: 'n_loop_set',
          toPortId: 'value',
        },
        {
          id: 'e2b',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_math_ok',
          toPortId: 'gate',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n_date',
          fromPortId: 'out',
          toNodeId: 'n_tpl_set',
          toPortId: 'input:d1',
        },
        {
          id: 'e4',
          kind: 'data',
          fromNodeId: 'n_math_bad',
          fromPortId: 'out',
          toNodeId: 'n_tpl_set',
          toPortId: 'input:d2',
        },
        {
          id: 'e5',
          kind: 'data',
          fromNodeId: 'n_math_ok',
          fromPortId: 'out',
          toNodeId: 'n_tpl_set',
          toPortId: 'input:d3',
        },
        {
          id: 'e6',
          kind: 'data',
          fromNodeId: 'n_pct_bad',
          fromPortId: 'out',
          toNodeId: 'n_tpl_set',
          toPortId: 'input:d4',
        },
        {
          id: 'e7',
          kind: 'data',
          fromNodeId: 'n_take_bad',
          fromPortId: 'out',
          toNodeId: 'n_tpl_set',
          toPortId: 'input:d5',
        },
      ],
    }

    const problems = graphProblems(graph, values)
    expect(problems.some((p) => p.nodeId === 'n_trig')).toBe(true)
    expect(problems.some((p) => p.nodeId === 'n_date')).toBe(true)
    expect(problems.some((p) => p.nodeId === 'n_math_bad')).toBe(true)
    expect(problems.filter((p) => p.nodeId === 'n_math_ok')).toEqual([])
    expect(problems.some((p) => p.nodeId === 'n_pct_bad')).toBe(true)
    expect(problems.some((p) => p.nodeId === 'n_take_bad')).toBe(true)
    expect(problems.some((p) => p.nodeId === 'n_tpl_set')).toBe(true)
    expect(
      problems.some(
        (p) =>
          p.nodeId === 'n_inner_loop' &&
          p.message.includes('which it goes through'),
      ),
    ).toBe(true)
  })

  it('bubbles outer map_input references from nested loops into outer trace_plan.inputs', () => {
    const values = w3Values()
    const graph: FlowGraph = {
      id: 'w3_nested_pass',
      name: 'Nested pass',
      enabled: true,
      mode: 'rules',
      nextId: 30,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              event: 'changed',
            },
          ],
        },
        outer: {
          id: 'outer',
          category: 'transform',
          kind: 'map_list',
          pos: { x: 100, y: 0 },
          list: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
          },
          itemName: 'a',
          passInputs: [{ id: 'p1', key: 'factor' }],
          bodyNodeIds: ['o_start', 'o_end', 'o_pass', 'inner'],
        },
        o_start: {
          id: 'o_start',
          category: 'transform',
          kind: 'loop_start',
          parentLoopId: 'outer',
          pos: { x: 0, y: 0 },
        },
        o_pass: {
          id: 'o_pass',
          category: 'transform',
          kind: 'map_input',
          parentLoopId: 'outer',
          inputId: 'p1',
          label: 'Factor',
          pos: { x: 0, y: 80 },
        },
        inner: {
          id: 'inner',
          category: 'transform',
          kind: 'map_list',
          parentLoopId: 'outer',
          pos: { x: 150, y: 0 },
          list: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, block: W3_CHECKLIST },
            },
          },
          itemName: 'b',
          bodyNodeIds: ['i_start', 'i_end', 'i_tx'],
        },
        i_start: {
          id: 'i_start',
          category: 'transform',
          kind: 'loop_start',
          parentLoopId: 'inner',
          pos: { x: 0, y: 0 },
        },
        i_tx: {
          id: 'i_tx',
          category: 'transform',
          kind: 'transform',
          parentLoopId: 'inner',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'math',
            op: 'add',
            left: {
              kind: 'ref',
              ref: { kind: 'map_input', mapNodeId: 'outer', inputId: 'p1' },
            },
            right: { kind: 'literal', valueType: 'integer', value: 1 },
          },
        },
        i_end: {
          id: 'i_end',
          category: 'transform',
          kind: 'loop_end',
          parentLoopId: 'inner',
          pos: { x: 250, y: 0 },
          result: {
            kind: 'ref',
            ref: { kind: 'transform_output', nodeId: 'i_tx' },
          },
        },
        o_end: {
          id: 'o_end',
          category: 'transform',
          kind: 'loop_end',
          parentLoopId: 'outer',
          pos: { x: 400, y: 0 },
          result: {
            kind: 'ref',
            ref: { kind: 'transform_output', nodeId: 'inner' },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 600, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'outer',
          toPortId: 'gate',
        },
        {
          id: 'e1b',
          kind: 'bool',
          fromNodeId: 'outer',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'data',
          fromNodeId: 'outer',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n_factor',
          fromPortId: 'out',
          toNodeId: 'outer',
          toPortId: 'pass:p1',
        },
      ],
    }
    graph.nodes.n_factor = {
      id: 'n_factor',
      category: 'value_source',
      kind: 'value_source',
      pos: { x: 0, y: 120 },
      ref: {
        kind: 'page_value',
        attrs: { doc: W3_DOC, property: W3_PROP_NUM },
      },
    }

    graph.nodes.i_dead = {
      id: 'i_dead',
      category: 'transform',
      kind: 'transform',
      parentLoopId: 'inner',
      pos: { x: 100, y: 120 },
      config: {
        kind: 'math',
        op: 'add',
        left: {
          kind: 'ref',
          ref: { kind: 'map_input', mapNodeId: 'outer', inputId: 'p_unwired' },
        },
        right: { kind: 'literal', valueType: 'integer', value: 1 },
      },
    }
    graph.nodes.o_dead_pass = {
      id: 'o_dead_pass',
      category: 'transform',
      kind: 'map_input',
      parentLoopId: 'outer',
      inputId: 'p_unwired',
      label: 'Unused',
      pos: { x: 0, y: 160 },
    }
    if (graph.nodes.inner?.kind === 'map_list') {
      graph.nodes.inner.bodyNodeIds.push('i_dead')
    }
    if (graph.nodes.outer?.kind === 'map_list') {
      graph.nodes.outer.passInputs?.push({ id: 'p_unwired', key: 'unused' })
      graph.nodes.outer.bodyNodeIds.push('o_dead_pass')
    }

    const { draft } = compileFlowWithMap(graph, values)
    const storedOuter = draft.flow?.nodes.find((n) => n.id === 'outer')
    const tracePlan = storedOuter?.data.trace_plan as
      | { inputs?: Array<{ node_id: string }> }
      | undefined
    expect(tracePlan?.inputs?.some((i) => i.node_id === 'o_pass')).toBe(true)
    expect(tracePlan?.inputs?.some((i) => i.node_id === 'o_dead_pass')).toBe(
      false,
    )
  })

  it('preserves graph name, enabled state, and node labels through serializeFlowGraph/deserializeFlowGraph round-trip', () => {
    const graph: FlowGraph = {
      id: 'w3_ser_meta',
      name: 'Custom Name',
      enabled: false,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [],
        },
        n2: {
          id: 'n2',
          category: 'action',
          kind: 'set',
          label: 'Update Status',
          pos: { x: 200, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: { kind: 'literal', valueType: 'string', value: 'ok' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n2',
          toPortId: 'gate',
        },
      ],
    }
    const stored = serializeFlowGraph(graph)
    expect(stored).not.toBeNull()
    if (!stored) return
    const restored = deserializeFlowGraph(stored, graph.id, graph.name, graph.enabled)
    expect(restored.name).toBe('Custom Name')
    expect(restored.enabled).toBe(false)
    expect(restored.nodes.n2?.label).toBe('Update Status')
  })

  it('reports a clear diagnostic when a flow needs more than 16 shared helper branches', () => {
    const values = w3Values()
    const nodes: Record<string, FlowNode> = {
      n_trig: {
        id: 'n_trig',
        category: 'trigger',
        kind: 'trigger',
        pos: { x: 0, y: 0 },
        events: [
          {
            kind: 'value_change',
            attrs: { doc: W3_DOC, property: W3_PROP_NUM },
            event: 'changed',
          },
        ],
      },
    }
    const edges: FlowGraph['edges'] = []
    let prev = 'n_trig'
    let eIdx = 1
    for (let i = 1; i <= 17; i += 1) {
      const cId = `c${i}`
      const aId = `a${i}`
      nodes[cId] = {
        id: cId,
        category: 'condition',
        kind: 'condition',
        pos: { x: i * 120, y: 0 },
        row: {
          kind: 'compare',
          id: `r_${i}`,
          left: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
            },
          },
          operator: 'gt',
          right: { kind: 'literal', valueType: 'integer', value: i },
        },
      }
      nodes[aId] = {
        id: aId,
        category: 'action',
        kind: 'set',
        pos: { x: i * 120 + 60, y: 0 },
        target: { doc: W3_DOC, property: W3_PROP_STR },
        value: { kind: 'literal', valueType: 'string', value: `step_${i}` },
      }
      edges.push(
        {
          id: `em_${eIdx++}`,
          kind: 'bool',
          fromNodeId: prev,
          fromPortId: 'out',
          toNodeId: cId,
          toPortId: 'gate',
        },
        {
          id: `em_${eIdx++}`,
          kind: 'bool',
          fromNodeId: cId,
          fromPortId: 'out',
          toNodeId: aId,
          toPortId: 'gate',
        },
        {
          id: `em_${eIdx++}`,
          kind: 'bool',
          fromNodeId: cId,
          fromPortId: 'else',
          toNodeId: aId,
          toPortId: 'gate',
        },
      )
      prev = aId
    }
    const graph: FlowGraph = {
      id: 'w3_max_fns',
      name: 'Max functions overflow',
      enabled: true,
      mode: 'rules',
      nextId: 200,
      nodes,
      edges,
    }
    const { draft, compileProblems } = compileFlowWithMap(graph, values)
    expect(draft.functions?.length).toBeGreaterThan(16)
    expect(
      compileProblems.some((p) => p.message.includes('at most 16')),
    ).toBe(true)
    expect(
      graphProblems(graph, values).some((p) =>
        p.message.includes('at most 16'),
      ),
    ).toBe(true)
  })

  it('blocks all 5 Rhai/XML injection vectors (leafTag attrs, clock.which, aggregate/string ops, numeric literals)', () => {
    const values = w3Values()
    const baseGraph: FlowGraph = {
      id: 'w3_inject_5',
      name: 'Inject 5',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_agg: {
          id: 'n_agg',
          category: 'transform',
          kind: 'transform',
          pos: { x: 0, y: 0 },
          config: {
            kind: 'column_aggregate',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
            op: 'count() + 1337' as 'count',
          },
        },
        n_str: {
          id: 'n_str',
          category: 'transform',
          kind: 'transform',
          pos: { x: 0, y: 80 },
          config: {
            kind: 'string_op',
            op: 'trim() + "INJECT"' as 'trim',
            input: { kind: 'literal', valueType: 'string', value: 'hi' },
          },
        },
      },
      edges: [],
    }

    const probs1: Array<{ message: string }> = []
    expect(
      compileSlotToXml(
        {
          kind: 'ref',
          ref: {
            kind: 'page_value',
            attrs: { 'doc" /><bad': W3_DOC, property: W3_PROP_NUM },
          },
        },
        baseGraph,
        null,
        values,
        undefined,
        probs1 as never,
      ),
    ).toBe('')
    expect(probs1.length).toBeGreaterThan(0)

    const probs2: Array<{ message: string }> = []
    expect(
      compileSlotToXml(
        { kind: 'ref', ref: { kind: 'clock', which: 'now + 1337' as 'now' } },
        baseGraph,
        null,
        values,
        undefined,
        probs2 as never,
      ),
    ).toBe('')
    expect(probs2.length).toBeGreaterThan(0)

    const probs3: Array<{ message: string }> = []
    expect(
      compileSlotToXml(
        { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n_agg' } },
        baseGraph,
        null,
        values,
        undefined,
        probs3 as never,
      ),
    ).toBe('')
    expect(probs3.length).toBeGreaterThan(0)

    const probs4: Array<{ message: string }> = []
    expect(
      compileSlotToXml(
        { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n_str' } },
        baseGraph,
        null,
        values,
        undefined,
        probs4 as never,
      ),
    ).toBe('')
    expect(probs4.length).toBeGreaterThan(0)

    for (const badInt of [
      '1 + 1337',
      'NaN',
      'Infinity',
      '1.5',
      Number.NaN,
      Number.POSITIVE_INFINITY,
      1e30,
    ]) {
      const probs: Array<{ message: string }> = []
      expect(
        compileSlotToXml(
          { kind: 'literal', valueType: 'integer', value: badInt as never },
          baseGraph,
          null,
          values,
          undefined,
          probs as never,
        ),
      ).toBe('')
      expect(probs.length).toBeGreaterThan(0)
    }
    for (const badFloat of [
      '1 + 1337',
      'NaN',
      'Infinity',
      '1e999',
      '.5',
      '1.',
      '-.5',
      '-1.',
      '.5e2',
      '1.e2',
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      const probs: Array<{ message: string }> = []
      expect(
        compileSlotToXml(
          { kind: 'literal', valueType: 'float', value: badFloat as never },
          baseGraph,
          null,
          values,
          undefined,
          probs as never,
        ),
      ).toBe('')
      expect(probs.length).toBeGreaterThan(0)
    }
    expect(
      compileSlotToXml(
        { kind: 'literal', valueType: 'integer', value: -42 },
        baseGraph,
        null,
        values,
      ),
    ).toBe('<expression v="1">-42</expression>')
    expect(
      compileSlotToXml(
        { kind: 'literal', valueType: 'float', value: '1.5' },
        baseGraph,
        null,
        values,
      ),
    ).toBe('<expression v="1">1.5</expression>')
  })

  it('fails closed on invalid condition guards (single condition and AND gate never drop failed guards)', () => {
    const values = w3Values()
    const singleBad: FlowGraph = {
      id: 'w3_fail_closed_single',
      name: 'Fail closed single',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              event: 'changed',
            },
          ],
        },
        n_bad_cond: {
          id: 'n_bad_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 150, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W3_DOC, property: W3_PROP_DICT },
                field: 'k + "INJECTED"',
              },
            },
            operator: 'eq',
            right: { kind: 'literal', valueType: 'string', value: 'ok' },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 350, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: { kind: 'literal', valueType: 'string', value: 'ran' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_bad_cond',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n_bad_cond',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }
    const singleRes = compileFlowWithMap(singleBad, values)
    for (const r of singleRes.draft.rules) expect(r.actions).toEqual([])
    expect(singleRes.compileProblems.length).toBeGreaterThan(0)
    expect(graphProblems(singleBad, values).length).toBeGreaterThan(0)

    const andBad: FlowGraph = {
      id: 'w3_fail_closed_and',
      name: 'Fail closed AND',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        ...singleBad.nodes,
        n_ok_cond: {
          id: 'n_ok_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 150, y: 100 },
          row: {
            kind: 'compare',
            id: 'r2',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'condition',
          kind: 'logic_gate',
          op: 'and',
          inputCount: 2,
          pos: { x: 260, y: 50 },
        },
      },
      edges: [
        {
          id: 'ea1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_bad_cond',
          toPortId: 'gate',
        },
        {
          id: 'ea2',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_ok_cond',
          toPortId: 'gate',
        },
        {
          id: 'ea3',
          kind: 'bool',
          fromNodeId: 'n_bad_cond',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'ea4',
          kind: 'bool',
          fromNodeId: 'n_ok_cond',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'ea5',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }
    const andRes = compileFlowWithMap(andBad, values)
    for (const r of andRes.draft.rules) expect(r.actions).toEqual([])
    expect(andRes.compileProblems.length).toBeGreaterThan(0)
    expect(graphProblems(andBad, values).length).toBeGreaterThan(0)
  })

  it('never hoists plugin_query or pure diamonds out of conditional branches or guarded sibling sets', () => {
    const values = w3Values()
    const weatherId = '0190a000-0000-7000-8000-000000000377'
    const catalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: {
                  a: { type: 'string' },
                  b: { type: 'string' },
                },
              },
            },
          ],
          triggers: [],
        },
      ],
    }
    setPluginCatalog(JSON.stringify(catalog))
    try {
      const condPqGraph: FlowGraph = {
        id: 'w3_no_hoist_cond_pq',
        name: 'No hoist cond PQ',
        enabled: true,
        mode: 'rules',
        nextId: 20,
        nodes: {
          n1: {
            id: 'n1',
            category: 'trigger',
            kind: 'trigger',
            pos: { x: 0, y: 0 },
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '60',
                  unit: 'minutes',
                },
              },
            ],
          },
          pq: {
            id: 'pq',
            category: 'transform',
            kind: 'transform',
            pos: { x: 100, y: 100 },
            config: {
              kind: 'plugin_query',
              pluginInstallationId: weatherId,
              functionName: 'current',
              args: [{ kind: 'literal', valueType: 'string', value: 'NYC' }],
            },
          },
          n_if: {
            id: 'n_if',
            category: 'transform',
            kind: 'transform',
            pos: { x: 250, y: 0 },
            config: {
              kind: 'conditional',
              condition: {
                combinator: 'and',
                rows: [
                  {
                    kind: 'compare',
                    id: 'r1',
                    left: {
                      kind: 'ref',
                      ref: {
                        kind: 'page_value',
                        attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                      },
                    },
                    operator: 'gt',
                    right: { kind: 'literal', valueType: 'integer', value: 0 },
                  },
                ],
              },
              whenTrue: {
                kind: 'template',
                segments: [
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: 'pq', field: 'a' },
                  },
                  {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: 'pq', field: 'b' },
                  },
                ],
              },
              whenFalse: {
                kind: 'literal',
                valueType: 'string',
                value: 'skipped',
              },
            },
          },
          n_set: {
            id: 'n_set',
            category: 'action',
            kind: 'set',
            pos: { x: 450, y: 0 },
            target: { doc: W3_DOC, property: W3_PROP_STR },
            value: { kind: 'empty' },
          },
        },
        edges: [
          {
            id: 'e1',
            kind: 'bool',
            fromNodeId: 'n1',
            fromPortId: 'out',
            toNodeId: 'n_set',
            toPortId: 'gate',
          },
          {
            id: 'e2',
            kind: 'data',
            fromNodeId: 'n_if',
            fromPortId: 'out',
            toNodeId: 'n_set',
            toPortId: 'value',
          },
        ],
      }
      const condPqDraft = compileFlowToRules(condPqGraph, values, catalog)
      expect(condPqDraft.rules[0].actions.every((a) => a.kind !== 'let')).toBe(
        true,
      )
      expect(w3Analyze(condPqDraft).problems).toEqual([])

      const divNodes: Record<string, FlowNode> = {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              event: 'changed',
            },
          ],
        },
        d0: {
          id: 'd0',
          category: 'transform',
          kind: 'transform',
          pos: { x: 80, y: 80 },
          config: {
            kind: 'math',
            op: 'div',
            left: { kind: 'literal', valueType: 'integer', value: 100 },
            right: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              },
            },
          },
        },
        n_if: {
          id: 'n_if',
          category: 'transform',
          kind: 'transform',
          pos: { x: 450, y: 0 },
          config: {
            kind: 'conditional',
            condition: {
              combinator: 'and',
              rows: [
                {
                  kind: 'compare',
                  id: 'r1',
                  left: {
                    kind: 'ref',
                    ref: {
                      kind: 'page_value',
                      attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                    },
                  },
                  operator: 'neq',
                  right: { kind: 'literal', valueType: 'integer', value: 0 },
                },
              ],
            },
            whenTrue: { kind: 'empty' },
            whenFalse: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 650, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_NUM },
          value: { kind: 'empty' },
        },
      }
      const divEdges: FlowGraph['edges'] = [
        {
          id: 'ed_c',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'ed_out',
          kind: 'data',
          fromNodeId: 'n_if',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
      ]
      let es = 1
      for (let i = 1; i <= 5; i += 1) {
        divNodes[`d${i}`] = {
          id: `d${i}`,
          category: 'transform',
          kind: 'transform',
          pos: { x: 80 + i * 50, y: 80 },
          config: {
            kind: 'math',
            op: 'add',
            left: { kind: 'empty' },
            right: { kind: 'empty' },
          },
        }
        divEdges.push(
          {
            id: `edm_${es++}`,
            kind: 'data',
            fromNodeId: `d${i - 1}`,
            fromPortId: 'out',
            toNodeId: `d${i}`,
            toPortId: 'left',
          },
          {
            id: `edm_${es++}`,
            kind: 'data',
            fromNodeId: `d${i - 1}`,
            fromPortId: 'out',
            toNodeId: `d${i}`,
            toPortId: 'right',
          },
        )
      }
      divEdges.push({
        id: 'ed_then',
        kind: 'data',
        fromNodeId: 'd5',
        fromPortId: 'out',
        toNodeId: 'n_if',
        toPortId: 'then',
      })
      const divDraft = compileFlowToRules(
        {
          id: 'w3_no_hoist_div',
          name: 'No hoist div',
          enabled: true,
          mode: 'rules',
          nextId: 30,
          nodes: divNodes,
          edges: divEdges,
        },
        values,
      )
      expect(divDraft.rules[0].actions.every((a) => a.kind !== 'let')).toBe(
        true,
      )

      const siblingGuardedGraph: FlowGraph = {
        id: 'w3_no_hoist_sibling_pq',
        name: 'No hoist sibling PQ',
        enabled: true,
        mode: 'rules',
        nextId: 30,
        nodes: {
          n1: {
            id: 'n1',
            category: 'trigger',
            kind: 'trigger',
            pos: { x: 0, y: 0 },
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '60',
                  unit: 'minutes',
                },
              },
            ],
          },
          c_a: {
            id: 'c_a',
            category: 'condition',
            kind: 'condition',
            pos: { x: 100, y: -80 },
            row: {
              kind: 'compare',
              id: 'ra',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                },
              },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 10 },
            },
          },
          c_b: {
            id: 'c_b',
            category: 'condition',
            kind: 'condition',
            pos: { x: 100, y: 80 },
            row: {
              kind: 'compare',
              id: 'rb',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                },
              },
              operator: 'lt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          },
          pq_g: {
            id: 'pq_g',
            category: 'transform',
            kind: 'transform',
            pos: { x: 220, y: -80 },
            config: {
              kind: 'plugin_query',
              pluginInstallationId: weatherId,
              functionName: 'current',
              args: [{ kind: 'literal', valueType: 'string', value: 'NYC' }],
              field: 'a',
            },
          },
          pq_u: {
            id: 'pq_u',
            category: 'transform',
            kind: 'transform',
            pos: { x: 220, y: 0 },
            config: {
              kind: 'plugin_query',
              pluginInstallationId: weatherId,
              functionName: 'current',
              args: [{ kind: 'literal', valueType: 'string', value: 'LA' }],
              field: 'b',
            },
          },
          s1: {
            id: 's1',
            category: 'action',
            kind: 'set',
            pos: { x: 400, y: -40 },
            target: { doc: W3_DOC, property: W3_PROP_STR },
            value: {
              kind: 'template',
              segments: [
                {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: 'pq_g' },
                },
                {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: 'pq_u' },
                },
              ],
            },
          },
          s2: {
            id: 's2',
            category: 'action',
            kind: 'set',
            pos: { x: 400, y: 80 },
            target: { doc: W3_DOC, property: W3_PROP_STR },
            value: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: 'pq_u' },
            },
          },
        },
        edges: [
          {
            id: 'es1',
            kind: 'bool',
            fromNodeId: 'n1',
            fromPortId: 'out',
            toNodeId: 's1',
            toPortId: 'gate',
          },
          {
            id: 'es2',
            kind: 'bool',
            fromNodeId: 'n1',
            fromPortId: 'out',
            toNodeId: 'c_b',
            toPortId: 'gate',
          },
          {
            id: 'es3',
            kind: 'bool',
            fromNodeId: 'c_a',
            fromPortId: 'out',
            toNodeId: 'pq_g',
            toPortId: 'gate',
          },
          {
            id: 'es4',
            kind: 'bool',
            fromNodeId: 'c_b',
            fromPortId: 'out',
            toNodeId: 's2',
            toPortId: 'gate',
          },
        ],
      }
      const sibDraft = compileFlowToRules(siblingGuardedGraph, values, catalog)
      expect(sibDraft.rules[0].actions.every((a) => a.kind !== 'let')).toBe(
        true,
      )
      expect(w3Analyze(sibDraft).problems).toEqual([])
    } finally {
      setPluginCatalog(JSON.stringify({ plugins: [] }))
    }
  })

  it('matches Rust Rhai keyword and __ identifier parity (accepts time/trigger fields, rejects __a and Rhai keywords)', () => {
    const values = w3Values()
    for (const kw of [
      '__a',
      'type_of',
      'print',
      'debug',
      'is_def_var',
      'is_def_fn',
      'is_shared',
    ]) {
      expect(isValidRhaiIdentifier(kw)).toBe(false)
      expect(isValidRhaiBindingName(kw)).toBe(false)
    }
    for (const fld of ['time', 'trigger', 'now', 'today', 'old', 'global']) {
      expect(isValidRhaiIdentifier(fld)).toBe(true)
      expect(isValidRhaiBindingName(fld)).toBe(false)
    }

    const okGraph: FlowGraph = {
      id: 'w3_kw_ok',
      name: 'KW ok',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              event: 'changed',
            },
          ],
        },
        n_obj: {
          id: 'n_obj',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'object_transform',
            source: null,
            itemName: 'entry',
            mode: 'object',
            fields: [
              {
                id: 'f1',
                key: 'time',
                value: { kind: 'literal', valueType: 'string', value: 'noon' },
              },
              {
                id: 'f2',
                key: 'trigger',
                value: { kind: 'literal', valueType: 'string', value: 'hook' },
              },
              {
                id: 'f3',
                key: 'global',
                value: { kind: 'literal', valueType: 'string', value: 'scope' },
              },
            ],
          },
        },
        n_ext: {
          id: 'n_ext',
          category: 'transform',
          kind: 'transform',
          pos: { x: 250, y: 0 },
          config: {
            kind: 'object_transform',
            source: null,
            itemName: 'entry',
            mode: 'extract',
            extractField: 'time',
            fields: [],
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 400, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'data',
          fromNodeId: 'n_obj',
          fromPortId: 'out',
          toNodeId: 'n_ext',
          toPortId: 'source',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n_ext',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
      ],
    }
    const okDraft = compileFlowToRules(okGraph, values)
    expect(w3Analyze(okDraft).problems).toEqual([])
  })

  it('does not leak guarded let bindings across sibling if blocks in waveBound (WASM-verified)', () => {
    const values = w3Values()
    const weatherId = '0190a000-0000-7000-8000-000000000366'
    const catalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              kind: 'query',
              about: 'Current weather',
              params: [{ name: 'city', type: { type: 'string' } }],
              returns: {
                type: 'record',
                fields: { summary: { type: 'string' } },
              },
            },
          ],
          triggers: [],
        },
      ],
    }
    setPluginCatalog(JSON.stringify(catalog))
    try {
      const graph: FlowGraph = {
        id: 'w3_wave_bound',
        name: 'Wave bound guard',
        enabled: true,
        mode: 'rules',
        nextId: 30,
        nodes: {
          n1: {
            id: 'n1',
            category: 'trigger',
            kind: 'trigger',
            pos: { x: 0, y: 0 },
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '60',
                  unit: 'minutes',
                },
              },
            ],
          },
          c_guard: {
            id: 'c_guard',
            category: 'condition',
            kind: 'condition',
            pos: { x: 80, y: -100 },
            row: {
              kind: 'compare',
              id: 'r1',
              left: {
                kind: 'ref',
                ref: {
                  kind: 'page_value',
                  attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                },
              },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          },
          pq_g: {
            id: 'pq_g',
            category: 'transform',
            kind: 'transform',
            pos: { x: 180, y: -100 },
            config: {
              kind: 'plugin_query',
              pluginInstallationId: weatherId,
              functionName: 'current',
              args: [{ kind: 'literal', valueType: 'string', value: 'NYC' }],
              field: 'summary',
            },
          },
          t_a: {
            id: 't_a',
            category: 'transform',
            kind: 'transform',
            pos: { x: 200, y: 0 },
            config: {
              kind: 'string_op',
              op: 'upper',
              input: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: 'pq_g' },
              },
            },
          },
          t_b: {
            id: 't_b',
            category: 'transform',
            kind: 'transform',
            pos: { x: 200, y: 100 },
            config: {
              kind: 'string_op',
              op: 'lower',
              input: { kind: 'literal', valueType: 'string', value: 'OK' },
            },
          },
          n_merge: {
            id: 'n_merge',
            category: 'action',
            kind: 'set',
            pos: { x: 420, y: 50 },
            target: { doc: W3_DOC, property: W3_PROP_STR },
            value: {
              kind: 'template',
              segments: [
                {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: 't_a' },
                },
                {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: 't_b' },
                },
              ],
            },
          },
        },
        edges: [
          {
            id: 'ew1',
            kind: 'bool',
            fromNodeId: 'n1',
            fromPortId: 'out',
            toNodeId: 't_a',
            toPortId: 'gate',
          },
          {
            id: 'ew2',
            kind: 'bool',
            fromNodeId: 'n1',
            fromPortId: 'out',
            toNodeId: 't_b',
            toPortId: 'gate',
          },
          {
            id: 'ew3',
            kind: 'bool',
            fromNodeId: 't_a',
            fromPortId: 'out',
            toNodeId: 'n_merge',
            toPortId: 'gate',
          },
          {
            id: 'ew4',
            kind: 'bool',
            fromNodeId: 't_b',
            fromPortId: 'out',
            toNodeId: 'n_merge',
            toPortId: 'gate',
          },
          {
            id: 'ew5',
            kind: 'bool',
            fromNodeId: 'c_guard',
            fromPortId: 'out',
            toNodeId: 'pq_g',
            toPortId: 'gate',
          },
        ],
      }
      const draft = compileFlowToRules(graph, values, catalog)
      expect(w3Analyze(draft).problems).toEqual([])
    } finally {
      setPluginCatalog(JSON.stringify({ plugins: [] }))
    }
  })

  it('matches Rust croner 5.0.1 / schedule.rs parity across valid and invalid cron patterns', () => {
    const checkWasmCron = (cron: string): boolean => {
      const draft: RulesDraft = {
        id: 'w3_cron_parity',
        name: 'Cron parity',
        enabled: true,
        rules: [
          {
            on: `<expression v="1">schedule(&quot;${cron}&quot;)</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: W3_DOC, property: W3_PROP_STR },
                value: '<expression v="1">&quot;ok&quot;</expression>',
              },
            ],
          },
        ],
      }
      return w3Analyze(draft).problems.length === 0
    }

    const validPatterns = [
      '0 9 * * 1-5',
      '*/15 * * * *',
      '0-30/5 * * * *',
      '0 9 * * 5#L',
      '0 9 * * FRI#L',
      '0 9 * * 1-5#1',
      '0 9 * * MON-FRI#2',
      '0 9 * * FRI-SUN#L',
      '0 9 * * MON-SUN',
      '0 9 L * *',
      '0 9 LW * *',
      '0 9 15W * *',
      '0 9 ? * *',
      '0 9 * * ?',
      '0 9 * * 5L',
      `${'0,'.repeat(55)}0 * * * *`,
    ]
    for (const cron of validPatterns) {
      expect(
        scheduleProblem({
          kind: 'schedule',
          mode: 'cron',
          cron,
          time_zone: 'UTC',
        }),
        `TS should accept valid cron "${cron}"`,
      ).toBeNull()
      expect(
        checkWasmCron(cron),
        `WASM should accept valid cron "${cron}"`,
      ).toBe(true)
    }

    const invalidPatterns = [
      `${'0,'.repeat(57)}0 * * * *`,
      '0 9 * * L',
      '0 9 L-3 * *',
      '5/10 * * * *',
      '10-5 * * * *',
      '0 9 * * FRI-MON',
      '*/0 * * * *',
      '* * *',
    ]
    for (const cron of invalidPatterns) {
      expect(
        scheduleProblem({
          kind: 'schedule',
          mode: 'cron',
          cron,
          time_zone: 'UTC',
        }),
        `TS should reject invalid cron "${cron}"`,
      ).not.toBeNull()
      expect(
        checkWasmCron(cron),
        `WASM should reject invalid cron "${cron}"`,
      ).toBe(false)
    }
  })

  it('validates multi-event triggers, guards extractColumn+extractField, deduplicates nested self-read, and ignores dead nested loop children', () => {
    const values = w3Values()
    const diagGraph: FlowGraph = {
      id: 'w3_m9_m10',
      name: 'Medium 9 and Low 10',
      enabled: true,
      mode: 'rules',
      nextId: 40,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_STR },
              event: 'changed + bad',
              field: 'bad field',
            },
            {
              kind: 'plugin_trigger',
              pluginInstallationId: 'inst_1',
              triggerName: 'bad + trigger',
              args: [],
            },
          ],
        },
        n_col_ext: {
          id: 'n_col_ext',
          category: 'transform',
          kind: 'transform',
          pos: { x: 100, y: 0 },
          config: {
            kind: 'object_transform',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, block: W3_CHECKLIST },
            },
            itemName: 'entry',
            mode: 'extract',
            extractColumn: 'col_1',
            extractField: '',
            fields: [],
          },
        },
        n_outer: {
          id: 'n_outer',
          category: 'transform',
          kind: 'map_list',
          pos: { x: 100, y: 120 },
          list: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
          },
          itemName: 'a',
          bodyNodeIds: ['o_s', 'o_e', 't1', 't2'],
        },
        o_s: {
          id: 'o_s',
          category: 'transform',
          kind: 'loop_start',
          parentLoopId: 'n_outer',
          pos: { x: 0, y: 0 },
        },
        t1: {
          id: 't1',
          category: 'transform',
          kind: 'transform',
          parentLoopId: 'n_outer',
          pos: { x: 50, y: 0 },
          config: {
            kind: 'column_aggregate',
            source: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, property: W3_PROP_LIST },
            },
            op: 'count',
          },
        },
        t2: {
          id: 't2',
          category: 'transform',
          kind: 'transform',
          parentLoopId: 'n_outer',
          pos: { x: 150, y: 0 },
          config: {
            kind: 'math',
            op: 'add',
            left: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: 't1' },
            },
            right: { kind: 'literal', valueType: 'integer', value: 1 },
          },
        },
        o_e: {
          id: 'o_e',
          category: 'transform',
          kind: 'loop_end',
          parentLoopId: 'n_outer',
          pos: { x: 250, y: 0 },
          result: {
            kind: 'ref',
            ref: { kind: 'transform_output', nodeId: 't2' },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 400, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_LIST },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'em1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_outer',
          toPortId: 'gate',
        },
        {
          id: 'em2',
          kind: 'bool',
          fromNodeId: 'n_outer',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'em3',
          kind: 'data',
          fromNodeId: 'n_outer',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
        {
          id: 'em4',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_col_ext',
          toPortId: 'gate',
        },
      ],
    }
    const problems = graphProblems(diagGraph, values)
    expect(
      problems.some(
        (p) => p.nodeId === 'n_trig' && p.message.includes('changed + bad'),
      ),
    ).toBe(true)
    expect(
      problems.some(
        (p) => p.nodeId === 'n_trig' && p.message.includes('bad + trigger'),
      ),
    ).toBe(true)
    expect(
      problems.some(
        (p) =>
          p.nodeId === 'n_col_ext' &&
          p.message.includes('field name cannot be empty'),
      ),
    ).toBe(false)
    const selfReadProblems = problems.filter((p) =>
      p.message.includes('which it goes through'),
    )
    expect(selfReadProblems).toHaveLength(1)
    expect(selfReadProblems[0].nodeId).toBe('t1')
  })

  it('propagates inner ConditionBudget.exceeded from filter_list and conditional into outer guards and templates fail-closed', () => {
    const values = w3Values()
    const buildInnerDiamond = (
      prefix: string,
      parentLoopId?: string,
    ): {
      nodes: Record<string, FlowNode>
      edges: FlowGraph['edges']
      outNodeId: string
      bodyIds: string[]
    } => {
      const nodes: Record<string, FlowNode> = {
        [`${prefix}_c0`]: {
          id: `${prefix}_c0`,
          category: 'condition',
          kind: 'condition',
          ...(parentLoopId ? { parentLoopId } : {}),
          pos: { x: 0, y: 0 },
          row: {
            kind: 'compare',
            id: `${prefix}_r0`,
            left: parentLoopId
              ? {
                  kind: 'ref',
                  ref: { kind: 'item_field', item: 'item', field: 'checked' },
                }
              : {
                  kind: 'ref',
                  ref: {
                    kind: 'page_value',
                    attrs: { doc: W3_DOC, property: W3_PROP_NUM },
                  },
                },
            operator: parentLoopId ? 'is_true' : 'gt',
            right: parentLoopId
              ? { kind: 'empty' }
              : { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
      }
      const edges: FlowGraph['edges'] = []
      const bodyIds = [`${prefix}_c0`]
      let prevA = `${prefix}_c0`
      let prevB = `${prefix}_c0`
      let seq = 1
      for (let d = 0; d < 10; d += 1) {
        const aId = `${prefix}_g${d}a`
        const bId = `${prefix}_g${d}b`
        nodes[aId] = {
          id: aId,
          category: 'condition',
          kind: 'logic_gate',
          op: 'and',
          inputCount: 2,
          ...(parentLoopId ? { parentLoopId } : {}),
          pos: { x: 40 + d * 20, y: -20 },
        }
        nodes[bId] = {
          id: bId,
          category: 'condition',
          kind: 'logic_gate',
          op: 'and',
          inputCount: 2,
          ...(parentLoopId ? { parentLoopId } : {}),
          pos: { x: 40 + d * 20, y: 20 },
        }
        bodyIds.push(aId, bId)
        edges.push(
          {
            id: `${prefix}_e${seq++}`,
            kind: 'bool',
            fromNodeId: prevA,
            fromPortId: 'out',
            toNodeId: aId,
            toPortId: 'in:0',
          },
          {
            id: `${prefix}_e${seq++}`,
            kind: 'bool',
            fromNodeId: prevB,
            fromPortId: 'out',
            toNodeId: aId,
            toPortId: 'in:1',
          },
          {
            id: `${prefix}_e${seq++}`,
            kind: 'bool',
            fromNodeId: prevA,
            fromPortId: 'out',
            toNodeId: bId,
            toPortId: 'in:0',
          },
          {
            id: `${prefix}_e${seq++}`,
            kind: 'bool',
            fromNodeId: prevB,
            fromPortId: 'out',
            toNodeId: bId,
            toPortId: 'in:1',
          },
        )
        prevA = aId
        prevB = bId
      }
      return { nodes, edges, outNodeId: prevA, bodyIds }
    }

    const condDiamond = buildInnerDiamond('cd')
    const condInGuardGraph: FlowGraph = {
      id: 'w3_inner_cond_diamond',
      name: 'Inner cond diamond',
      enabled: true,
      mode: 'rules',
      nextId: 100,
      nodes: {
        ...condDiamond.nodes,
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              event: 'changed',
            },
          ],
        },
        n_if: {
          id: 'n_if',
          category: 'transform',
          kind: 'transform',
          pos: { x: 300, y: 0 },
          config: {
            kind: 'conditional',
            whenTrue: { kind: 'literal', valueType: 'string', value: 'yes' },
            whenFalse: { kind: 'literal', valueType: 'string', value: 'no' },
          },
        },
        n_outer_cond: {
          id: 'n_outer_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 450, y: 0 },
          row: {
            kind: 'compare',
            id: 'r_out',
            left: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: 'n_if' },
            },
            operator: 'eq',
            right: { kind: 'literal', valueType: 'string', value: 'yes' },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 600, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: {
            kind: 'literal',
            valueType: 'string',
            value: 'LEAKED_UNCONDITIONAL',
          },
        },
      },
      edges: [
        ...condDiamond.edges,
        {
          id: 'ec_when',
          kind: 'bool',
          fromNodeId: condDiamond.outNodeId,
          fromPortId: 'out',
          toNodeId: 'n_if',
          toPortId: 'when',
        },
        {
          id: 'ec_g1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_outer_cond',
          toPortId: 'gate',
        },
        {
          id: 'ec_g2',
          kind: 'bool',
          fromNodeId: 'n_outer_cond',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }
    const condGuardRes = compileFlowWithMap(condInGuardGraph, values)
    for (const r of condGuardRes.draft.rules) expect(r.actions).toEqual([])
    expect(JSON.stringify(condGuardRes.draft.rules)).not.toContain(
      'LEAKED_UNCONDITIONAL',
    )
    expect(condGuardRes.compileProblems.length).toBeGreaterThan(0)

    const tplXml = compileSlotToXml(
      {
        kind: 'template',
        segments: [
          { kind: 'text', text: 'prefix:' },
          { kind: 'ref', ref: { kind: 'transform_output', nodeId: 'n_if' } },
        ],
      },
      condInGuardGraph,
      null,
      values,
    )
    expect(tplXml).toBe('')

    const flDiamond = buildInnerDiamond('fl', 'n_fl')
    const flGraph: FlowGraph = {
      id: 'w3_inner_fl_diamond',
      name: 'Inner filter_list diamond',
      enabled: true,
      mode: 'rules',
      nextId: 100,
      nodes: {
        ...flDiamond.nodes,
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W3_DOC, property: W3_PROP_NUM },
              event: 'changed',
            },
          ],
        },
        n_fl: {
          id: 'n_fl',
          category: 'transform',
          kind: 'filter_list',
          pos: { x: 100, y: 0 },
          list: {
            kind: 'ref',
            ref: {
              kind: 'page_value',
              attrs: { doc: W3_DOC, block: W3_CHECKLIST },
            },
          },
          itemName: 'item',
          bodyNodeIds: ['fl_s', 'fl_e', ...flDiamond.bodyIds],
        },
        fl_s: {
          id: 'fl_s',
          category: 'transform',
          kind: 'loop_start',
          parentLoopId: 'n_fl',
          pos: { x: 0, y: 0 },
        },
        fl_e: {
          id: 'fl_e',
          category: 'transform',
          kind: 'loop_end',
          parentLoopId: 'n_fl',
          pos: { x: 400, y: 0 },
          result: { kind: 'empty' },
        },
        n_outer_cond: {
          id: 'n_outer_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 500, y: 0 },
          row: {
            kind: 'compare',
            id: 'r_fl_out',
            left: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: 'n_fl' },
            },
            operator: 'is_empty',
            right: { kind: 'empty' },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 650, y: 0 },
          target: { doc: W3_DOC, property: W3_PROP_STR },
          value: {
            kind: 'literal',
            valueType: 'string',
            value: 'LEAKED_UNCONDITIONAL',
          },
        },
      },
      edges: [
        ...flDiamond.edges,
        {
          id: 'efl_keep',
          kind: 'bool',
          fromNodeId: flDiamond.outNodeId,
          fromPortId: 'out',
          toNodeId: 'fl_e',
          toPortId: 'keep',
        },
        {
          id: 'efl_g1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_outer_cond',
          toPortId: 'gate',
        },
        {
          id: 'efl_g2',
          kind: 'bool',
          fromNodeId: 'n_outer_cond',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }
    const flRes = compileFlowWithMap(flGraph, values)
    for (const r of flRes.draft.rules) expect(r.actions).toEqual([])
    expect(JSON.stringify(flRes.draft.rules)).not.toContain(
      'LEAKED_UNCONDITIONAL',
    )
    expect(flRes.compileProblems.length).toBeGreaterThan(0)
  })
})

describe('Wave 4 Round 2B core bug regressions', () => {
  const W4_DOC = '0190a000-0000-7000-8000-000000000401'
  const W4_PROP_NUMA = '0190a000-0000-7000-8000-000000000402'
  const W4_PROP_OUT = '0190a000-0000-7000-8000-000000000403'

  const w4PropKey = (propId: string): string =>
    `v_${W4_DOC.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`

  const w4Values = (): ExpressionValues => ({
    variables: [
      {
        key: 'prop:numa',
        label: 'NumA',
        description: 'Page property',
        path: ['Properties'],
        name: 'NumA',
        handle: {
          kind: 'property',
          name: 'NumA',
          type: 'integer',
          source: { kind: 'property', label: 'NumA' },
        },
      },
      {
        key: 'prop:out',
        label: 'Out',
        description: 'Page property',
        path: ['Properties'],
        name: 'Out',
        handle: {
          kind: 'property',
          name: 'Out',
          type: 'integer',
          source: { kind: 'property', label: 'Out' },
        },
      },
    ],
    values: [
      {
        node: 'value',
        attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
        name: 'NumA',
        path: ['Properties'],
        type: 'integer',
        key: 'prop:numa',
      },
      {
        node: 'value',
        attrs: { doc: W4_DOC, property: W4_PROP_OUT },
        name: 'Out',
        path: ['Properties'],
        type: 'integer',
        key: 'prop:out',
      },
    ],
    columns: [],
  })

  const w4Handles = () => ({
    [w4PropKey(W4_PROP_NUMA)]: {
      kind: 'property',
      name: 'NumA',
      type: 'integer',
    },
    [w4PropKey(W4_PROP_OUT)]: {
      kind: 'property',
      name: 'Out',
      type: 'integer',
    },
  })

  const w4Labels = () => ({
    [w4PropKey(W4_PROP_NUMA)]: 'NumA',
    [w4PropKey(W4_PROP_OUT)]: 'Out',
  })

  beforeAll(async () => {
    await initWasm()
  })

  it('blocks downstream Math, Set Value, and Notify when AND gate combines Condition.Match and Trigger.When and Condition is false (BLOCKER #1)', () => {
    const values = w4Values()
    const graph: FlowGraph = {
      id: 'w4_and_trigger_cond',
      name: 'AND gate with Trigger.When + Condition.Match',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_numa: {
          id: 'n_numa',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 0, y: 120 },
          ref: {
            kind: 'page_value',
            attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
          },
        },
        n_cond: {
          id: 'n_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 220, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: { kind: 'empty' },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 440, y: 0 },
          op: 'and',
          inputCount: 2,
        },
        n_div: {
          id: 'n_div',
          category: 'transform',
          kind: 'transform',
          pos: { x: 660, y: 0 },
          config: {
            kind: 'math',
            op: 'div',
            left: { kind: 'empty' },
            right: { kind: 'literal', valueType: 'integer', value: 5 },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 880, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'empty' },
        },
        n_notify: {
          id: 'n_notify',
          category: 'action',
          kind: 'notify',
          pos: { x: 880, y: 160 },
          title: { kind: 'literal', valueType: 'string', value: 'Divided' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel: { kind: 'empty' },
          link: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_cond',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n_numa',
          fromPortId: 'out',
          toNodeId: 'n_cond',
          toPortId: 'left',
        },
        {
          id: 'e4',
          kind: 'bool',
          fromNodeId: 'n_cond',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'e5',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_div',
          toPortId: 'gate',
        },
        {
          id: 'e6',
          kind: 'data',
          fromNodeId: 'n_numa',
          fromPortId: 'out',
          toNodeId: 'n_div',
          toPortId: 'left',
        },
        {
          id: 'e7',
          kind: 'bool',
          fromNodeId: 'n_div',
          fromPortId: 'then',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'e8',
          kind: 'data',
          fromNodeId: 'n_div',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
        {
          id: 'e9',
          kind: 'bool',
          fromNodeId: 'n_div',
          fromPortId: 'then',
          toNodeId: 'n_notify',
          toPortId: 'gate',
        },
      ],
    }

    const draft = compileFlowToRules(graph, values)
    const automation = automationFromRulesDraft(draft)
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(automation),
        W4_DOC,
        JSON.stringify(w4Handles()),
        JSON.stringify(w4Labels()),
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])
    expect(draft.functions ?? []).toEqual([])

    const runWithNumA = (numA: number): RunAutomationReport =>
      JSON.parse(
        runAutomation(
          JSON.stringify(automation),
          JSON.stringify([
            {
              property: 'NumA',
              value: { type: 'integer', value: numA },
              changed: true,
              old: { type: 'integer', value: 0 },
            },
            {
              property: 'Out',
              value: { type: 'integer', value: 0 },
            },
          ]),
          '{}',
          '{}',
          JSON.stringify({ kind: 'changed' }),
          Date.UTC(2026, 11, 20, 12, 0),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
          '{}',
          '{}',
        ),
      ) as RunAutomationReport

    const blocked = runWithNumA(8)
    expect(blocked.outcome).toBe('rules')
    if (blocked.outcome === 'rules') {
      expect(blocked.trace?.status).toBe('skipped')
      expect(blocked.writes).toEqual([])
      expect(blocked.notifications ?? []).toEqual([])
      expect(
        blocked.trace?.steps.some(
          (s) =>
            s.node_id === 'n_and' &&
            s.kind === 'logic_gate' &&
            s.output === false,
        ),
      ).toBe(true)
      expect(
        blocked.trace?.steps.some(
          (s) => s.node_id === 'n_div' || s.node_id === 'n_set' || s.node_id === 'n_notify',
        ),
      ).toBe(false)
    }

    const allowed = runWithNumA(20)
    expect(allowed.outcome).toBe('rules')
    if (allowed.outcome === 'rules') {
      expect(allowed.trace?.status).toBe('ran')
      expect(allowed.writes).toEqual([
        { property: 'Out', value: { type: 'integer', value: 4 } },
      ])
      expect(allowed.notifications).toHaveLength(1)
      expect(
        allowed.trace?.steps.some(
          (s) =>
            s.node_id === 'n_and' &&
            s.kind === 'logic_gate' &&
            s.output === true,
        ),
      ).toBe(true)
    }
  })

  it('blocks downstream actions on chained-condition and action-joined AND gates without duplicate execution', () => {
    const values = w4Values()
    const chainedGraph: FlowGraph = {
      id: 'w4_and_chained',
      name: 'AND with chained conditions',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_c1: {
          id: 'n_c1',
          category: 'condition',
          kind: 'condition',
          pos: { x: 200, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        n_c2: {
          id: 'n_c2',
          category: 'condition',
          kind: 'condition',
          pos: { x: 400, y: 0 },
          row: {
            kind: 'compare',
            id: 'r2',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'lt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 600, y: 0 },
          op: 'and',
          inputCount: 2,
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 800, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 99 },
        },
      },
      edges: [
        {
          id: 'ec1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_c1',
          toPortId: 'gate',
        },
        {
          id: 'ec2',
          kind: 'bool',
          fromNodeId: 'n_c1',
          fromPortId: 'out',
          toNodeId: 'n_c2',
          toPortId: 'gate',
        },
        {
          id: 'ec3',
          kind: 'bool',
          fromNodeId: 'n_c2',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'ec4',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'ec5',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }

    const draft = compileFlowToRules(chainedGraph, values)
    const automation = automationFromRulesDraft(draft)
    const runVal = (numA: number): RunAutomationReport =>
      JSON.parse(
        runAutomation(
          JSON.stringify(automation),
          JSON.stringify([
            {
              property: 'NumA',
              value: { type: 'integer', value: numA },
              changed: true,
              old: { type: 'integer', value: 0 },
            },
            {
              property: 'Out',
              value: { type: 'integer', value: 0 },
            },
          ]),
          '{}',
          '{}',
          JSON.stringify({ kind: 'changed' }),
          Date.UTC(2026, 11, 20, 12, 0),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
          '{}',
          '{}',
        ),
      ) as RunAutomationReport

    const rNeg = runVal(-5)
    expect(rNeg.outcome === 'rules' && rNeg.writes).toEqual([])
    const rHigh = runVal(20)
    expect(rHigh.outcome === 'rules' && rHigh.writes).toEqual([])
    const rOk = runVal(5)
    expect(rOk.outcome === 'rules' && rOk.writes).toEqual([
      { property: 'Out', value: { type: 'integer', value: 99 } },
    ])

    const actionJoinedGraph: FlowGraph = {
      id: 'w4_and_action_joined',
      name: 'AND with Action and Condition',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 200, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 7 },
        },
        n_cond: {
          id: 'n_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 200, y: 140 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 420, y: 70 },
          op: 'and',
          inputCount: 2,
        },
        n_notify: {
          id: 'n_notify',
          category: 'action',
          kind: 'notify',
          pos: { x: 640, y: 70 },
          title: { kind: 'literal', valueType: 'string', value: 'After set' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel: { kind: 'empty' },
          link: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'ea1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'ea2',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_cond',
          toPortId: 'gate',
        },
        {
          id: 'ea3',
          kind: 'bool',
          fromNodeId: 'n_set',
          fromPortId: 'then',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'ea4',
          kind: 'bool',
          fromNodeId: 'n_cond',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'ea5',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_notify',
          toPortId: 'gate',
        },
      ],
    }
    const actDraft = compileFlowToRules(actionJoinedGraph, values)
    const actAuto = automationFromRulesDraft(actDraft)
    const runAct = (numA: number): RunAutomationReport =>
      JSON.parse(
        runAutomation(
          JSON.stringify(actAuto),
          JSON.stringify([
            {
              property: 'NumA',
              value: { type: 'integer', value: numA },
              changed: true,
              old: { type: 'integer', value: 0 },
            },
            {
              property: 'Out',
              value: { type: 'integer', value: 0 },
            },
          ]),
          '{}',
          '{}',
          JSON.stringify({ kind: 'changed' }),
          Date.UTC(2026, 11, 20, 12, 0),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
          '{}',
          '{}',
        ),
      ) as RunAutomationReport
    const actLow = runAct(5)
    expect(actLow.outcome).toBe('rules')
    if (actLow.outcome === 'rules') {
      expect(actLow.writes).toEqual([
        { property: 'Out', value: { type: 'integer', value: 7 } },
      ])
      expect(actLow.notifications ?? []).toEqual([])
    }
    const actHigh = runAct(20)
    expect(actHigh.outcome).toBe('rules')
    if (actHigh.outcome === 'rules') {
      expect(actHigh.writes).toEqual([
        { property: 'Out', value: { type: 'integer', value: 7 } },
      ])
      expect(actHigh.notifications).toHaveLength(1)
    }
  })

  it('rejects impossible calendar dates in cron and once schedules and flags past once dates (HIGH #3)', () => {
    for (const bad of [
      '0 0 30 2 *',
      '0 0 31 2 *',
      '0 0 31 4 *',
      '0 0 31 6 *',
      '0 0 31 9 *',
      '0 0 31 11 *',
      '0 0 30-31 2 *',
      '0 0 30W 2 *',
      '0 0 31 4,6,9,11 *',
      '0 0 31 2-6/2 *',
    ]) {
      expect(
        scheduleProblem({
          kind: 'schedule',
          mode: 'cron',
          cron: bad,
          time_zone: 'UTC',
        }),
        bad,
      ).not.toBeNull()
    }
    expect(
      scheduleProblem({
        kind: 'schedule',
        mode: 'cron',
        cron: '0 0 29 2 *',
        time_zone: 'UTC',
      }),
    ).toBeNull()
    expect(
      scheduleProblem({
        kind: 'schedule',
        mode: 'once',
        date: '2026-02-30',
        time: '09:00',
        time_zone: 'UTC',
      }),
    ).not.toBeNull()
    const now = Date.UTC(2026, 11, 20, 12, 0)
    expect(
      scheduleProblem(
        {
          kind: 'schedule',
          mode: 'once',
          date: '2020-01-01',
          time: '09:00',
          time_zone: 'UTC',
        },
        now,
      ),
    ).toMatch(/past/i)
    expect(
      scheduleProblem(
        {
          kind: 'schedule',
          mode: 'once',
          date: '2027-01-15',
          time: '09:00',
          time_zone: 'UTC',
        },
        now,
      ),
    ).toBeNull()

    const analyzeCron = (cron: string): AutomationReport => {
      const draft: RulesDraft = {
        id: 'w4_cron_wasm',
        name: 'Cron wasm check',
        enabled: true,
        rules: [
          {
            on: `<expression v="1">schedule(&quot;${cron}&quot;)</expression>`,
            if: [],
            actions: [
              {
                kind: 'set',
                target: { doc: W4_DOC, property: W4_PROP_OUT },
                value: '<expression v="1">1</expression>',
              },
            ],
          },
        ],
      }
      return JSON.parse(
        analyzeAutomation(
          JSON.stringify(automationFromRulesDraft(draft)),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
        ),
      ) as AutomationReport
    }
    expect(analyzeCron('0 0 30 2 *').problems.length).toBeGreaterThan(0)
    expect(analyzeCron('0 0 31 4 *').problems.length).toBeGreaterThan(0)
    expect(analyzeCron('0 0 29 2 *').problems).toEqual([])
    for (const domOrDow of ['0 0 31 2 1', '0 0 30 2 MON', '0 0 31 4 FRI']) {
      expect(
        scheduleProblem({
          kind: 'schedule',
          mode: 'cron',
          cron: domOrDow,
          time_zone: 'UTC',
        }),
        domOrDow,
      ).toBeNull()
      expect(analyzeCron(domOrDow).problems, domOrDow).toEqual([])
    }
    const longReport = analyzeCron(`${'0,'.repeat(60)}0 * * * *`)
    expect(longReport.problems.length).toBeGreaterThan(0)
    expect(longReport.problems[0]?.message).not.toContain(
      'The pattern a pattern',
    )

    const pastOnceGraph: FlowGraph = {
      id: 'w4_past_once',
      name: 'Past once schedule',
      enabled: true,
      mode: 'rules',
      nextId: 5,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'schedule',
              schedule: {
                kind: 'schedule',
                mode: 'once',
                date: '2020-01-01',
                time: '09:00',
                time_zone: 'UTC',
              },
            },
          ],
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 240, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 1 },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }
    expect(
      graphProblems(pastOnceGraph, w4Values(), null, now).some(
        (p) => p.nodeId === 'n1' && /past/i.test(p.message),
      ),
    ).toBe(true)
  })

  it('reports clear diagnostics for decimal and overflowing integer Constant value blocks (MEDIUM #14)', () => {
    const values = w4Values()
    const makeGraph = (badVal: number | string): FlowGraph => ({
      id: 'w4_bad_int',
      name: 'Bad int constant',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_const: {
          id: 'n_const',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 0, y: 120 },
          ref: { kind: 'page_value', attrs: {} },
          value: { kind: 'literal', valueType: 'integer', value: badVal },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 240, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'data',
          fromNodeId: 'n_const',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
      ],
    })

    for (const bad of [3.14, '3.14', 1e20, '99999999999999999999']) {
      const probs = graphProblems(makeGraph(bad), values)
      expect(
        probs.some((p) => p.nodeId === 'n_const' && p.live === true),
        `expected node-attributed live error for ${String(bad)}`,
      ).toBe(true)
    }

    const floatDotGraph: FlowGraph = {
      ...makeGraph(1),
      id: 'w4_float_dot',
      nodes: {
        ...makeGraph(1).nodes,
        n_const: {
          id: 'n_const',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 0, y: 120 },
          ref: { kind: 'page_value', attrs: {} },
          value: { kind: 'literal', valueType: 'float', value: '.5' },
        },
      },
    }
    expect(
      graphProblems(floatDotGraph, values).some(
        (p) => p.nodeId === 'n_const' && p.live === true,
      ),
    ).toBe(true)

    const mixedInvalidGraph: FlowGraph = {
      id: 'w4_per_literal_suppress',
      name: 'Per-literal suppression',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_const: {
          id: 'n_const',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 0, y: 120 },
          ref: { kind: 'page_value', attrs: {} },
          value: { kind: 'literal', valueType: 'integer', value: '3.14' },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 240, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'empty' },
        },
        n_set_inline: {
          id: 'n_set_inline',
          category: 'action',
          kind: 'set',
          pos: { x: 240, y: 140 },
          target: { doc: W4_DOC, property: W4_PROP_NUMA },
          value: { kind: 'literal', valueType: 'integer', value: '99.9' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set_inline',
          toPortId: 'gate',
        },
        {
          id: 'e3',
          kind: 'data',
          fromNodeId: 'n_const',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
      ],
    }
    const mixedProbs = graphProblems(mixedInvalidGraph, values)
    expect(
      mixedProbs.some(
        (p) => p.nodeId === 'n_const' && p.message.includes('3.14'),
      ),
    ).toBe(true)
    expect(
      mixedProbs.some((p) => p.message === 'Invalid integer literal "3.14"'),
    ).toBe(false)
    expect(
      mixedProbs.some((p) => p.message === 'Invalid integer literal "99.9"'),
    ).toBe(true)
  })

  it('matches Inspector UI copy on Condition and Set Value missing-value diagnostics (HIGH #5)', () => {
    const values = w4Values()
    const graph: FlowGraph = {
      id: 'w4_copy',
      name: 'Error copy check',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_cond: {
          id: 'n_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 200, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'empty' },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 420, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_cond',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n_cond',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }

    const probs = graphProblems(graph, values)
    const condMsg = probs.find((p) => p.nodeId === 'n_cond')?.message ?? ''
    expect(condMsg).toMatch(/connect a comparison value/i)
    expect(condMsg).not.toMatch(/enter or connect/i)

    const setMsg = probs.find((p) => p.nodeId === 'n_set')?.message ?? ''
    expect(setMsg).toBe('Connect a value to write')

    const wasmSetDraft: RulesDraft = {
      id: 'w4_empty_set',
      name: 'Empty set value',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${W4_DOC}" property="${W4_PROP_NUMA}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'set',
              target: { doc: W4_DOC, property: W4_PROP_OUT },
              value: '',
            },
          ],
        },
      ],
    }
    const wasmSetReport = JSON.parse(
      analyzeAutomation(
        JSON.stringify(automationFromRulesDraft(wasmSetDraft)),
        W4_DOC,
        JSON.stringify(w4Handles()),
        JSON.stringify(w4Labels()),
      ),
    ) as AutomationReport
    expect(wasmSetReport.problems.map((p) => p.message)).toEqual([
      'Connect a value to write',
    ])
  })

  it('does not greedily unwrap multi-root expression XML in unwrapExpressionInner', () => {
    const graph: FlowGraph = {
      id: 'w4_expr_xml',
      name: 'Expr XML hardening',
      enabled: true,
      mode: 'rules',
      nextId: 5,
      nodes: {},
      edges: [],
    }
    const crafted =
      '<expression v="1">a</expression><expression v="1">b</expression>'
    const inner = compileSlotInner(
      { kind: 'expr', xml: crafted },
      { graph, visited: new Set() },
    )
    expect(inner).not.toContain('</expression><expression')
    expect(inner).toContain('&lt;/expression&gt;')
    const craftedTpl =
      '<expression v="1"><template>a</template><template>b</template></expression>'
    const tplInner = compileSlotInner(
      { kind: 'expr', xml: craftedTpl },
      { graph, visited: new Set() },
    )
    expect(tplInner).not.toBe('`a</template><template>b`')
    expect(tplInner).not.toContain('<template>')
    expect(tplInner).toContain('&lt;template&gt;')
    const nestedExpr = '<expression v="1">a<expression v="1">b</expression>'
    const nestedInner = compileSlotInner(
      { kind: 'expr', xml: nestedExpr },
      { graph, visited: new Set() },
    )
    expect(nestedInner).not.toContain('<expression')
  })

  it('handles all 5 AND/NOT barrier sub-cases: chained cond+action, multi-branch actions, NOT after lifted AND, upstream ancestor action, and upstream PluginQuery binding', () => {
    const values = w4Values()
    const runRules = (
      automation: ReturnType<typeof automationFromRulesDraft>,
      numA: number,
    ): RunAutomationReport =>
      JSON.parse(
        runAutomation(
          JSON.stringify(automation),
          JSON.stringify([
            {
              property: 'NumA',
              value: { type: 'integer', value: numA },
              changed: true,
              old: { type: 'integer', value: 0 },
            },
            {
              property: 'Out',
              value: { type: 'integer', value: 0 },
            },
          ]),
          '{}',
          '{}',
          JSON.stringify({ kind: 'changed' }),
          Date.UTC(2026, 11, 20, 12, 0),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
          '{}',
          '{}',
        ),
      ) as RunAutomationReport

    const chainedCondPlusAction: FlowGraph = {
      id: 'w4_sub1_chained_action',
      name: 'Chained cond + action into AND',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_c1: {
          id: 'n_c1',
          category: 'condition',
          kind: 'condition',
          pos: { x: 200, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        n_c2: {
          id: 'n_c2',
          category: 'condition',
          kind: 'condition',
          pos: { x: 400, y: 0 },
          row: {
            kind: 'compare',
            id: 'r2',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'lt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 200, y: 160 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 11 },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 600, y: 80 },
          op: 'and',
          inputCount: 2,
        },
        n_notify: {
          id: 'n_notify',
          category: 'action',
          kind: 'notify',
          pos: { x: 800, y: 80 },
          title: { kind: 'literal', valueType: 'string', value: 'Sub1' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel: { kind: 'empty' },
          link: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'e1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_c1',
          toPortId: 'gate',
        },
        {
          id: 'e2',
          kind: 'bool',
          fromNodeId: 'n_c1',
          fromPortId: 'out',
          toNodeId: 'n_c2',
          toPortId: 'gate',
        },
        {
          id: 'e3',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'e4',
          kind: 'bool',
          fromNodeId: 'n_c2',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'e5',
          kind: 'bool',
          fromNodeId: 'n_set',
          fromPortId: 'then',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'e6',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_notify',
          toPortId: 'gate',
        },
      ],
    }
    const sub1Auto = automationFromRulesDraft(
      compileFlowToRules(chainedCondPlusAction, values),
    )
    const sub1FailC1 = runRules(sub1Auto, -1)
    expect(sub1FailC1.outcome === 'rules' && (sub1FailC1.notifications ?? [])).toEqual([])
    const sub1FailC2 = runRules(sub1Auto, 20)
    expect(sub1FailC2.outcome === 'rules' && (sub1FailC2.notifications ?? [])).toEqual([])
    const sub1Pass = runRules(sub1Auto, 5)
    expect(sub1Pass.outcome === 'rules' && sub1Pass.notifications).toHaveLength(1)

    const multiBranchActionGraph: FlowGraph = {
      id: 'w4_sub2_multi_branch',
      name: 'Multi-branch actions into AND',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_c0: {
          id: 'n_c0',
          category: 'condition',
          kind: 'condition',
          pos: { x: 180, y: 0 },
          row: {
            kind: 'compare',
            id: 'r0',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 5 },
          },
        },
        n_set_a: {
          id: 'n_set_a',
          category: 'action',
          kind: 'set',
          pos: { x: 360, y: -60 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 1 },
        },
        n_set_b: {
          id: 'n_set_b',
          category: 'action',
          kind: 'set',
          pos: { x: 360, y: 60 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 2 },
        },
        n_c1: {
          id: 'n_c1',
          category: 'condition',
          kind: 'condition',
          pos: { x: 360, y: 180 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 600, y: 60 },
          op: 'and',
          inputCount: 3,
        },
        n_notify: {
          id: 'n_notify',
          category: 'action',
          kind: 'notify',
          pos: { x: 800, y: 60 },
          title: { kind: 'literal', valueType: 'string', value: 'Sub2' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel: { kind: 'empty' },
          link: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'em1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_c0',
          toPortId: 'gate',
        },
        {
          id: 'em2',
          kind: 'bool',
          fromNodeId: 'n_c0',
          fromPortId: 'out',
          toNodeId: 'n_set_a',
          toPortId: 'gate',
        },
        {
          id: 'em3',
          kind: 'bool',
          fromNodeId: 'n_c0',
          fromPortId: 'else',
          toNodeId: 'n_set_b',
          toPortId: 'gate',
        },
        {
          id: 'em4',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_c1',
          toPortId: 'gate',
        },
        {
          id: 'em5',
          kind: 'bool',
          fromNodeId: 'n_set_a',
          fromPortId: 'then',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'em6',
          kind: 'bool',
          fromNodeId: 'n_set_b',
          fromPortId: 'then',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'em7',
          kind: 'bool',
          fromNodeId: 'n_c1',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:2',
        },
        {
          id: 'em8',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_notify',
          toPortId: 'gate',
        },
      ],
    }
    const sub2Draft = compileFlowToRules(multiBranchActionGraph, values)
    const sub2Auto = automationFromRulesDraft(sub2Draft)
    const sub2Low = runRules(sub2Auto, 3)
    expect(sub2Low.outcome === 'rules' && (sub2Low.notifications ?? [])).toEqual([])
    const sub2Mid = runRules(sub2Auto, 8)
    expect(sub2Mid.outcome === 'rules' && (sub2Mid.notifications ?? [])).toEqual([])

    const notAfterLiftedAnd: FlowGraph = {
      id: 'w4_sub3_not_lifted',
      name: 'NOT after lifted AND',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_c1: {
          id: 'n_c1',
          category: 'condition',
          kind: 'condition',
          pos: { x: 180, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        n_c2: {
          id: 'n_c2',
          category: 'condition',
          kind: 'condition',
          pos: { x: 360, y: 0 },
          row: {
            kind: 'compare',
            id: 'r2',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 540, y: 0 },
          op: 'and',
          inputCount: 2,
        },
        n_not: {
          id: 'n_not',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 700, y: 0 },
          op: 'not',
          inputCount: 1,
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 860, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 42 },
        },
      },
      edges: [
        {
          id: 'en1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_c1',
          toPortId: 'gate',
        },
        {
          id: 'en2',
          kind: 'bool',
          fromNodeId: 'n_c1',
          fromPortId: 'out',
          toNodeId: 'n_c2',
          toPortId: 'gate',
        },
        {
          id: 'en3',
          kind: 'bool',
          fromNodeId: 'n_c2',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'en4',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'en5',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_not',
          toPortId: 'in:0',
        },
        {
          id: 'en6',
          kind: 'bool',
          fromNodeId: 'n_not',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
      ],
    }
    const sub3Auto = automationFromRulesDraft(
      compileFlowToRules(notAfterLiftedAnd, values),
    )
    const sub3BlockedTrue = runRules(sub3Auto, 20)
    expect(sub3BlockedTrue.outcome === 'rules' && sub3BlockedTrue.writes).toEqual([])
    const sub3NegatedRuns = runRules(sub3Auto, 5)
    expect(sub3NegatedRuns.outcome === 'rules' && sub3NegatedRuns.writes).toEqual([
      { property: 'Out', value: { type: 'integer', value: 42 } },
    ])
    const sub3BlockedOuter = runRules(sub3Auto, -3)
    expect(sub3BlockedOuter.outcome === 'rules' && sub3BlockedOuter.writes).toEqual([])

    const dualUpstreamAction: FlowGraph = {
      id: 'w4_sub4_upstream_trig',
      name: 'Trigger -> Action -> Cond -> AND plus Trigger -> AND',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 180, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'literal', valueType: 'integer', value: 77 },
        },
        n_cond: {
          id: 'n_cond',
          category: 'condition',
          kind: 'condition',
          pos: { x: 360, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 540, y: 0 },
          op: 'and',
          inputCount: 2,
        },
        n_notify: {
          id: 'n_notify',
          category: 'action',
          kind: 'notify',
          pos: { x: 720, y: 0 },
          title: { kind: 'literal', valueType: 'string', value: 'Sub4' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel: { kind: 'empty' },
          link: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'eu1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'eu2',
          kind: 'bool',
          fromNodeId: 'n_set',
          fromPortId: 'then',
          toNodeId: 'n_cond',
          toPortId: 'gate',
        },
        {
          id: 'eu3',
          kind: 'bool',
          fromNodeId: 'n_cond',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'eu4',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'eu5',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_notify',
          toPortId: 'gate',
        },
      ],
    }
    const sub4Draft = compileFlowToRules(dualUpstreamAction, values)
    expect(sub4Draft.functions ?? []).toEqual([])
    const sub4Auto = automationFromRulesDraft(sub4Draft)
    const sub4Fail = runRules(sub4Auto, 5)
    expect(sub4Fail.outcome === 'rules' && sub4Fail.writes).toEqual([
      { property: 'Out', value: { type: 'integer', value: 77 } },
    ])
    expect(sub4Fail.outcome === 'rules' && (sub4Fail.notifications ?? [])).toEqual([])
    const sub4Pass = runRules(sub4Auto, 20)
    expect(sub4Pass.outcome === 'rules' && sub4Pass.writes).toEqual([
      { property: 'Out', value: { type: 'integer', value: 77 } },
    ])
    expect(sub4Pass.outcome === 'rules' && sub4Pass.notifications).toHaveLength(1)

    const weatherId = '0190a000-0000-7000-8000-00000000f405'
    const weatherCatalog: PluginCatalog = {
      plugins: [
        {
          id: weatherId,
          name: 'Weather',
          summary: '',
          functions: [
            {
              name: 'current',
              wit_name: 'current',
              about: '',
              kind: 'query',
              params: [{ name: 'city', type: { type: 'string' }, about: '' }],
              returns: {
                type: 'record',
                fields: { temp: { type: 'integer' } },
              },
            },
          ],
          triggers: [],
        },
      ],
    }
    setPluginCatalog(JSON.stringify(weatherCatalog))
    try {
      const pqUpstreamGraph: FlowGraph = {
        id: 'w4_sub5_pq_upstream',
        name: 'Upstream PluginQuery before lifted prereqGuards',
        enabled: true,
        mode: 'rules',
        nextId: 20,
        nodes: {
          n_trig: {
            id: 'n_trig',
            category: 'trigger',
            kind: 'trigger',
            pos: { x: 0, y: 0 },
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '60',
                  unit: 'minutes',
                },
              },
            ],
          },
          n_pq: {
            id: 'n_pq',
            category: 'transform',
            kind: 'transform',
            pos: { x: 160, y: 0 },
            config: {
              kind: 'plugin_query',
              pluginInstallationId: weatherId,
              functionName: 'current',
              args: [{ kind: 'literal', valueType: 'string', value: 'NYC' }],
            },
          },
          n_c1: {
            id: 'n_c1',
            category: 'condition',
            kind: 'condition',
            pos: { x: 340, y: 0 },
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'empty' },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          },
          n_c2: {
            id: 'n_c2',
            category: 'condition',
            kind: 'condition',
            pos: { x: 520, y: 0 },
            row: {
              kind: 'compare',
              id: 'r2',
              left: { kind: 'empty' },
              operator: 'lt',
              right: { kind: 'literal', valueType: 'integer', value: 100 },
            },
          },
          n_and: {
            id: 'n_and',
            category: 'logic_gate',
            kind: 'logic_gate',
            pos: { x: 700, y: 0 },
            op: 'and',
            inputCount: 2,
          },
          n_set: {
            id: 'n_set',
            category: 'action',
            kind: 'set',
            pos: { x: 880, y: 0 },
            target: { doc: W4_DOC, property: W4_PROP_OUT },
            value: { kind: 'empty' },
          },
        },
        edges: [
          {
            id: 'ep1',
            kind: 'bool',
            fromNodeId: 'n_trig',
            fromPortId: 'out',
            toNodeId: 'n_pq',
            toPortId: 'gate',
          },
          {
            id: 'ep2',
            kind: 'bool',
            fromNodeId: 'n_pq',
            fromPortId: 'then',
            toNodeId: 'n_c1',
            toPortId: 'gate',
          },
          {
            id: 'ep3',
            kind: 'data',
            fromNodeId: 'n_pq',
            fromPortId: 'field_out:temp',
            toNodeId: 'n_c1',
            toPortId: 'left',
          },
          {
            id: 'ep4',
            kind: 'bool',
            fromNodeId: 'n_c1',
            fromPortId: 'out',
            toNodeId: 'n_c2',
            toPortId: 'gate',
          },
          {
            id: 'ep5',
            kind: 'data',
            fromNodeId: 'n_pq',
            fromPortId: 'field_out:temp',
            toNodeId: 'n_c2',
            toPortId: 'left',
          },
          {
            id: 'ep6',
            kind: 'bool',
            fromNodeId: 'n_c2',
            fromPortId: 'out',
            toNodeId: 'n_and',
            toPortId: 'in:0',
          },
          {
            id: 'ep7',
            kind: 'bool',
            fromNodeId: 'n_trig',
            fromPortId: 'out',
            toNodeId: 'n_and',
            toPortId: 'in:1',
          },
          {
            id: 'ep8',
            kind: 'bool',
            fromNodeId: 'n_and',
            fromPortId: 'out',
            toNodeId: 'n_set',
            toPortId: 'gate',
          },
          {
            id: 'ep9',
            kind: 'data',
            fromNodeId: 'n_pq',
            fromPortId: 'field_out:temp',
            toNodeId: 'n_set',
            toPortId: 'value',
          },
        ],
      }
      const sub5Draft = compileFlowToRules(
        pqUpstreamGraph,
        values,
        weatherCatalog,
      )
      const sub5Json = JSON.stringify(sub5Draft.rules)
      const currentCallMatches = sub5Json.match(/\.current\(/g) ?? []
      expect(currentCallMatches).toHaveLength(1)
      expect(sub5Draft.rules[0]?.actions[0]?.kind).toBe('let')
      const sub5Report = JSON.parse(
        analyzeAutomation(
          JSON.stringify(automationFromRulesDraft(sub5Draft)),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
        ),
      ) as AutomationReport
      expect(sub5Report.problems).toEqual([])
    } finally {
      setPluginCatalog(JSON.stringify({ plugins: [] }))
    }
  })

  it('partitions causal operations across multiple lifted guard slots without hoisting past an upstream guard', () => {
    const values = w4Values()
    const runRules = (
      automation: ReturnType<typeof automationFromRulesDraft>,
      numA: number,
    ): RunAutomationReport =>
      JSON.parse(
        runAutomation(
          JSON.stringify(automation),
          JSON.stringify([
            {
              property: 'NumA',
              value: { type: 'integer', value: numA },
              changed: true,
              old: { type: 'integer', value: 1 },
            },
            {
              property: 'Out',
              value: { type: 'integer', value: 0 },
            },
          ]),
          '{}',
          '{}',
          JSON.stringify({ kind: 'changed' }),
          Date.UTC(2026, 11, 20, 12, 0),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
          '{}',
          '{}',
        ),
      ) as RunAutomationReport

    const multiLevelGraph: FlowGraph = {
      id: 'w4_delta_multi_level_causal',
      name: 'Multi-level guarded math before Cond2 and AND',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_c1: {
          id: 'n_c1',
          category: 'condition',
          kind: 'condition',
          pos: { x: 160, y: 0 },
          row: {
            kind: 'compare',
            id: 'r1',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'neq',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        n_math: {
          id: 'n_math',
          category: 'transform',
          kind: 'transform',
          pos: { x: 320, y: 0 },
          config: {
            kind: 'math',
            op: 'div',
            left: { kind: 'literal', valueType: 'integer', value: 100 },
            right: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
          },
        },
        n_c2: {
          id: 'n_c2',
          category: 'condition',
          kind: 'condition',
          pos: { x: 480, y: 0 },
          row: {
            kind: 'compare',
            id: 'r2',
            left: { kind: 'empty' },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 5 },
          },
        },
        n_c3: {
          id: 'n_c3',
          category: 'condition',
          kind: 'condition',
          pos: { x: 640, y: 0 },
          row: {
            kind: 'compare',
            id: 'r3',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'lt',
            right: { kind: 'literal', valueType: 'integer', value: 100 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 800, y: 0 },
          op: 'and',
          inputCount: 2,
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 960, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'em1',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_c1',
          toPortId: 'gate',
        },
        {
          id: 'em2',
          kind: 'bool',
          fromNodeId: 'n_c1',
          fromPortId: 'out',
          toNodeId: 'n_math',
          toPortId: 'gate',
        },
        {
          id: 'em3',
          kind: 'bool',
          fromNodeId: 'n_math',
          fromPortId: 'then',
          toNodeId: 'n_c2',
          toPortId: 'gate',
        },
        {
          id: 'em4',
          kind: 'data',
          fromNodeId: 'n_math',
          fromPortId: 'out',
          toNodeId: 'n_c2',
          toPortId: 'left',
        },
        {
          id: 'em5',
          kind: 'bool',
          fromNodeId: 'n_c2',
          fromPortId: 'out',
          toNodeId: 'n_c3',
          toPortId: 'gate',
        },
        {
          id: 'em6',
          kind: 'bool',
          fromNodeId: 'n_c3',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'em7',
          kind: 'bool',
          fromNodeId: 'n_trig',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'em8',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'em9',
          kind: 'data',
          fromNodeId: 'n_math',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
      ],
    }

    const draft = compileFlowToRules(multiLevelGraph, values)
    const ruleJson = JSON.stringify(draft.rules)
    expect(ruleJson.match(/100\s*\//g) ?? []).toHaveLength(1)
    expect(draft.rules[0]?.if.length).toBeGreaterThanOrEqual(1)
    const auto = automationFromRulesDraft(draft)
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(auto),
        W4_DOC,
        JSON.stringify(w4Handles()),
        JSON.stringify(w4Labels()),
      ),
    ) as AutomationReport
    expect(report.problems).toEqual([])

    const zeroRun = runRules(auto, 0)
    expect(zeroRun.outcome).toBe('rules')
    if (zeroRun.outcome === 'rules') {
      expect(zeroRun.writes).toEqual([])
      expect(zeroRun.trace?.status).toBe('skipped')
      expect(
        (zeroRun.trace?.steps ?? []).filter((s) => s.status === 'error'),
      ).toEqual([])
    }

    const tenRun = runRules(auto, 10)
    expect(tenRun.outcome).toBe('rules')
    if (tenRun.outcome === 'rules') {
      expect(tenRun.trace?.status).toBe('ran')
      expect(tenRun.writes).toHaveLength(1)
      expect(tenRun.writes[0]?.value).toEqual({ type: 'integer', value: 10 })
    }

    const fiftyRun = runRules(auto, 50)
    expect(fiftyRun.outcome).toBe('rules')
    if (fiftyRun.outcome === 'rules') {
      expect(fiftyRun.writes).toEqual([])
    }
  })

  it('requires matching portId in anchorDominatesAnchor so opposite condition branches never collapse into AND', () => {
    const values = w4Values()
    const runRules = (
      automation: ReturnType<typeof automationFromRulesDraft>,
      numA: number,
    ): RunAutomationReport =>
      JSON.parse(
        runAutomation(
          JSON.stringify(automation),
          JSON.stringify([
            {
              property: 'NumA',
              value: { type: 'integer', value: numA },
              changed: true,
              old: { type: 'integer', value: 0 },
            },
            {
              property: 'Out',
              value: { type: 'integer', value: 0 },
            },
          ]),
          '{}',
          '{}',
          JSON.stringify({ kind: 'changed' }),
          Date.UTC(2026, 11, 20, 12, 0),
          W4_DOC,
          JSON.stringify(w4Handles()),
          JSON.stringify(w4Labels()),
          '{}',
          '{}',
        ),
      ) as RunAutomationReport

    const makeBranchGraph = (
      transformFromPort: 'else' | 'out',
      withLeadingAction: boolean,
    ): FlowGraph => ({
      id: `w4_delta_port_dom_${transformFromPort}_${withLeadingAction ? 'act' : 'direct'}`,
      name: 'Opposite condition branches into AND',
      enabled: true,
      mode: 'rules',
      nextId: 20,
      nodes: {
        n_trig: {
          id: 'n_trig',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        ...(withLeadingAction
          ? {
              n_act: {
                id: 'n_act',
                category: 'action' as const,
                kind: 'set' as const,
                pos: { x: 140, y: 0 },
                target: { doc: W4_DOC, property: W4_PROP_OUT },
                value: { kind: 'literal' as const, valueType: 'integer' as const, value: 7 },
              },
            }
          : {}),
        n_pure: {
          id: 'n_pure',
          category: 'condition',
          kind: 'condition',
          pos: { x: 280, y: 0 },
          row: {
            kind: 'compare',
            id: 'rp',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 10 },
          },
        },
        n_xform: {
          id: 'n_xform',
          category: 'transform',
          kind: 'transform',
          pos: { x: 460, y: -80 },
          config: {
            kind: 'math',
            op: 'add',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            right: { kind: 'literal', valueType: 'integer', value: 1 },
          },
        },
        n_c2: {
          id: 'n_c2',
          category: 'condition',
          kind: 'condition',
          pos: { x: 460, y: 80 },
          row: {
            kind: 'compare',
            id: 'r2',
            left: {
              kind: 'ref',
              ref: {
                kind: 'page_value',
                attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              },
            },
            operator: 'gt',
            right: { kind: 'literal', valueType: 'integer', value: 0 },
          },
        },
        n_and: {
          id: 'n_and',
          category: 'logic_gate',
          kind: 'logic_gate',
          pos: { x: 660, y: 0 },
          op: 'and',
          inputCount: withLeadingAction ? 3 : 2,
        },
        n_notify: {
          id: 'n_notify',
          category: 'action',
          kind: 'notify',
          pos: { x: 840, y: 0 },
          title: { kind: 'literal', valueType: 'string', value: 'BranchMatch' },
          body: { kind: 'empty' },
          recipient: { kind: 'empty' },
          actionLabel: { kind: 'empty' },
          link: { kind: 'empty' },
        },
      },
      edges: [
        ...(withLeadingAction
          ? [
              {
                id: 'e_ta',
                kind: 'bool' as const,
                fromNodeId: 'n_trig',
                fromPortId: 'out',
                toNodeId: 'n_act',
                toPortId: 'gate',
              },
              {
                id: 'e_ap',
                kind: 'bool' as const,
                fromNodeId: 'n_act',
                fromPortId: 'then',
                toNodeId: 'n_pure',
                toPortId: 'gate',
              },
              {
                id: 'e_t_and',
                kind: 'bool' as const,
                fromNodeId: 'n_trig',
                fromPortId: 'out',
                toNodeId: 'n_and',
                toPortId: 'in:2',
              },
            ]
          : [
              {
                id: 'e_tp',
                kind: 'bool' as const,
                fromNodeId: 'n_trig',
                fromPortId: 'out',
                toNodeId: 'n_pure',
                toPortId: 'gate',
              },
            ]),
        {
          id: 'e_px',
          kind: 'bool',
          fromNodeId: 'n_pure',
          fromPortId: transformFromPort,
          toNodeId: 'n_xform',
          toPortId: 'gate',
        },
        {
          id: 'e_pc2',
          kind: 'bool',
          fromNodeId: 'n_pure',
          fromPortId: 'out',
          toNodeId: 'n_c2',
          toPortId: 'gate',
        },
        {
          id: 'e_x_and',
          kind: 'bool',
          fromNodeId: 'n_xform',
          fromPortId: 'then',
          toNodeId: 'n_and',
          toPortId: 'in:0',
        },
        {
          id: 'e_c2_and',
          kind: 'bool',
          fromNodeId: 'n_c2',
          fromPortId: 'out',
          toNodeId: 'n_and',
          toPortId: 'in:1',
        },
        {
          id: 'e_and_n',
          kind: 'bool',
          fromNodeId: 'n_and',
          fromPortId: 'out',
          toNodeId: 'n_notify',
          toPortId: 'gate',
        },
      ],
    })

    const oppositeWithAction = automationFromRulesDraft(
      compileFlowToRules(makeBranchGraph('else', true), values),
    )
    const oppHigh = runRules(oppositeWithAction, 15)
    expect(oppHigh.outcome).toBe('rules')
    if (oppHigh.outcome === 'rules') {
      expect(oppHigh.writes).toHaveLength(1)
      expect(oppHigh.notifications ?? []).toEqual([])
    }
    const oppLow = runRules(oppositeWithAction, 5)
    expect(oppLow.outcome).toBe('rules')
    if (oppLow.outcome === 'rules') {
      expect(oppLow.writes).toHaveLength(1)
      expect(oppLow.notifications ?? []).toEqual([])
    }

    const samePortWithAction = automationFromRulesDraft(
      compileFlowToRules(makeBranchGraph('out', true), values),
    )
    const sameHigh = runRules(samePortWithAction, 15)
    expect(sameHigh.outcome).toBe('rules')
    if (sameHigh.outcome === 'rules') {
      expect(sameHigh.notifications).toHaveLength(1)
    }
    const sameLow = runRules(samePortWithAction, 5)
    expect(sameLow.outcome).toBe('rules')
    if (sameLow.outcome === 'rules') {
      expect(sameLow.notifications ?? []).toEqual([])
    }

    const oppositeDirect = automationFromRulesDraft(
      compileFlowToRules(makeBranchGraph('else', false), values),
    )
    expect(
      runRules(oppositeDirect, 15).outcome === 'rules'
        ? (runRules(oppositeDirect, 15) as { notifications?: unknown[] }).notifications ?? []
        : null,
    ).toEqual([])
    expect(
      runRules(oppositeDirect, 5).outcome === 'rules'
        ? (runRules(oppositeDirect, 5) as { notifications?: unknown[] }).notifications ?? []
        : null,
    ).toEqual([])
  })

  it('trims padded literal strings when deduplicating global compile literal errors', () => {
    const values = w4Values()
    const paddedGraph: FlowGraph = {
      id: 'w4_delta_padded_literal',
      name: 'Padded invalid int literal',
      enabled: true,
      mode: 'rules',
      nextId: 10,
      nodes: {
        n1: {
          id: 'n1',
          category: 'trigger',
          kind: 'trigger',
          pos: { x: 0, y: 0 },
          events: [
            {
              kind: 'value_change',
              attrs: { doc: W4_DOC, property: W4_PROP_NUMA },
              event: 'changed',
            },
          ],
        },
        n_const: {
          id: 'n_const',
          category: 'value_source',
          kind: 'value_source',
          pos: { x: 180, y: 80 },
          ref: { kind: 'page_value', attrs: {} },
          value: { kind: 'literal', valueType: 'integer', value: ' 3.14 ' },
        },
        n_set: {
          id: 'n_set',
          category: 'action',
          kind: 'set',
          pos: { x: 360, y: 0 },
          target: { doc: W4_DOC, property: W4_PROP_OUT },
          value: { kind: 'empty' },
        },
      },
      edges: [
        {
          id: 'ep1',
          kind: 'bool',
          fromNodeId: 'n1',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'gate',
        },
        {
          id: 'ep2',
          kind: 'data',
          fromNodeId: 'n_const',
          fromPortId: 'out',
          toNodeId: 'n_set',
          toPortId: 'value',
        },
      ],
    }
    const problems = graphProblems(paddedGraph, values)
    expect(
      problems.filter(
        (p) => p.nodeId === 'n_const' && p.message.includes('whole number'),
      ),
    ).toHaveLength(1)
    expect(
      problems.filter(
        (p) =>
          p.nodeId === undefined &&
          p.message.includes('Invalid integer literal'),
      ),
    ).toEqual([])
  })
})

describe('round 3 compiler, hydrator, codec, and diagnostic regressions', () => {
  const R3_DOC = '0190a000-0000-7000-8000-000000000091'
  const P_X = '0190a000-0000-7000-8000-000000000101'
  const P_Y = '0190a000-0000-7000-8000-000000000102'
  const P_FLAG = '0190a000-0000-7000-8000-000000000103'
  const P_FLAG2 = '0190a000-0000-7000-8000-000000000104'
  const P_OUT = '0190a000-0000-7000-8000-000000000105'
  const P_OUT2 = '0190a000-0000-7000-8000-000000000106'
  const P_LOG = '0190a000-0000-7000-8000-000000000107'
  const P_NUMS = '0190a000-0000-7000-8000-000000000108'
  const P_BOOLS = '0190a000-0000-7000-8000-000000000109'
  const P_RECS = '0190a000-0000-7000-8000-00000000010a'
  const P_MAT = '0190a000-0000-7000-8000-00000000010b'
  const P_TEXT = '0190a000-0000-7000-8000-00000000010c'
  const P_OBJ = '0190a000-0000-7000-8000-00000000010d'
  const P_DUE = '0190a000-0000-7000-8000-00000000010e'
  const R3_PLUGIN = '0190a000-0000-7000-8000-00000000a091'

  const vKey = (propId: string) =>
    `v_${R3_DOC.replaceAll('-', '_')}_prop_${propId.replaceAll('-', '_')}`

  const PROP_SPECS = [
    { id: P_X, name: 'x', type: 'integer' as const },
    { id: P_Y, name: 'y', type: 'integer' as const },
    { id: P_FLAG, name: 'flag', type: 'boolean' as const },
    { id: P_FLAG2, name: 'flag2', type: 'boolean' as const },
    { id: P_OUT, name: 'out', type: 'integer' as const },
    { id: P_OUT2, name: 'out2', type: 'integer' as const },
    {
      id: P_LOG,
      name: 'log',
      type: 'list' as const,
      item_type: 'string' as const,
    },
    {
      id: P_NUMS,
      name: 'nums',
      type: 'list' as const,
      item_type: 'integer' as const,
    },
    {
      id: P_BOOLS,
      name: 'bools',
      type: 'list' as const,
      item_type: 'boolean' as const,
    },
    {
      id: P_RECS,
      name: 'recs',
      type: 'list' as const,
      item_type: 'dict' as const,
    },
    {
      id: P_MAT,
      name: 'mat',
      type: 'list' as const,
      item_type: 'list' as const,
    },
    { id: P_TEXT, name: 'text', type: 'string' as const },
    { id: P_OBJ, name: 'obj', type: 'dict' as const },
    { id: P_DUE, name: 'due', type: 'date' as const },
  ]

  const R3_VALUES = expressionValues({
    variables: PROP_SPECS.map(
      (p): Parameters<typeof expressionValues>[0]['variables'][number] => ({
        key: vKey(p.id),
        name: p.name,
        label: p.name,
        description: '',
        path: [],
        handle:
          p.type === 'list'
            ? {
                kind: 'property',
                name: p.name,
                type: 'list',
                item_type: p.item_type,
              }
            : {
                kind: 'property',
                name: p.name,
                type: p.type,
              },
      }),
    ),
    doc: R3_DOC,
    property: (name) => {
      const hit = PROP_SPECS.find((p) => p.name === name)
      return hit ? { id: hit.id, name: hit.name } : null
    },
  })

  const R3_HANDLES = Object.fromEntries(
    PROP_SPECS.map((p) => [
      vKey(p.id),
      {
        kind: 'property',
        name: p.name,
        type: p.type,
        ...('item_type' in p && p.item_type ? { item_type: p.item_type } : {}),
      },
    ]),
  )

  const R3_CATALOG: PluginCatalog = {
    plugins: [
      {
        id: R3_PLUGIN,
        name: 'ProbePlugin',
        summary: '',
        functions: [
          {
            name: 'fetch_num',
            wit_name: 'fetch-num',
            kind: 'query',
            about: '',
            params: [{ name: 'k', type: { type: 'integer' }, about: '' }],
            returns: { type: 'integer' },
          },
          {
            name: 'do_cmd',
            wit_name: 'do-cmd',
            kind: 'command',
            about: '',
            params: [{ name: 'v', type: { type: 'integer' }, about: '' }],
            returns: { type: 'integer' },
          },
        ],
        triggers: [
          {
            name: 'on_ping',
            wit_name: 'on-ping',
            about: '',
            params: [
              { name: 'a', type: { type: 'string' }, about: '' },
              { name: 'b', type: { type: 'string' }, about: '' },
            ],
            payload: { type: 'nothing' },
          },
        ],
      },
    ],
  }

  const pRef = (id: string) => ({
    kind: 'page_value' as const,
    attrs: { doc: R3_DOC, property: id },
  })

  const makeChangeGraph = (propId = P_X): { g: FlowGraph; t: string } => {
    let g = createEmptyFlowGraph('r3_test', 'rules')
    g.name = 'R3'
    const t = Object.keys(g.nodes)[0]
    g = updateNode(g, t, (nd) =>
      nd.kind === 'trigger'
        ? {
            ...nd,
            events: [
              {
                kind: 'value_change',
                attrs: { doc: R3_DOC, property: propId },
                event: 'changed',
              },
            ],
          }
        : nd,
    )
    return { g, t }
  }

  const makeSchedGraph = (): { g: FlowGraph; t: string } => {
    let g = createEmptyFlowGraph('r3_sched', 'rules')
    g.name = 'R3Sched'
    const t = Object.keys(g.nodes)[0]
    g = updateNode(g, t, (nd) =>
      nd.kind === 'trigger'
        ? {
            ...nd,
            events: [
              {
                kind: 'schedule',
                schedule: {
                  kind: 'schedule',
                  mode: 'interval',
                  every: '60',
                  unit: 'minutes',
                },
              },
            ],
          }
        : nd,
    )
    return { g, t }
  }

  const analyzeAndRun = (
    draft: RulesDraft,
    env: Record<
      string,
      {
        type: string
        value: unknown
        item_type?: string
        changed?: boolean
        old?: unknown
      }
    >,
    firedKind: 'changed' | 'schedule' = 'changed',
  ) => {
    const auto = automationFromRulesDraft(draft)
    const report = JSON.parse(
      analyzeAutomation(
        JSON.stringify(auto),
        R3_DOC,
        JSON.stringify(R3_HANDLES),
        '{}',
        '[]',
      ),
    ) as AutomationReport
    const stored = Object.entries(env).map(([property, info]) => ({
      property,
      value: {
        type: info.type,
        value: info.value,
        ...(info.item_type ? { item_type: info.item_type } : {}),
      },
      changed: Boolean(info.changed),
      old:
        info.old !== undefined
          ? {
              type: info.type,
              value: info.old,
              ...(info.item_type ? { item_type: info.item_type } : {}),
            }
          : null,
    }))
    const rawRun =
      report.problems.length === 0
        ? (JSON.parse(
            runAutomation(
              JSON.stringify(auto),
              JSON.stringify(stored),
              '{}',
              '{}',
              JSON.stringify({ kind: firedKind }),
              Date.parse('2026-12-20T12:00:00Z'),
              R3_DOC,
              JSON.stringify(R3_HANDLES),
              '{}',
              '{}',
              '{}',
            ),
          ) as {
            outcome?: string
            writes?: Array<{ property: string; value: unknown }>
            rules?: Array<{ writes?: Array<{ property: string; value: unknown }> }>
          })
        : null
    const writes = rawRun?.rules?.[0]?.writes ?? rawRun?.writes ?? []
    return { report, run: rawRun, writes }
  }

  beforeAll(async () => {
    await initWasm()
  })

  it('B1: preserves NOT wrapping an unequal-anchor OR gate', () => {
    let { g, t } = makeChangeGraph(P_X)
    const c1 = addNode(g, 'condition')!
    g = updateNode(c1.graph, c1.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'ref', ref: pRef(P_FLAG) },
              operator: 'is_true',
              right: { kind: 'empty' },
            },
          }
        : nd,
    )
    const c2 = addNode(g, 'condition')!
    g = updateNode(c2.graph, c2.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r2',
              left: { kind: 'ref', ref: pRef(P_X) },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const c3 = addNode(g, 'condition')!
    g = updateNode(c3.graph, c3.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r3',
              left: { kind: 'ref', ref: pRef(P_Y) },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const orG = addNode(g, 'logic_gate', { gateOp: 'or' })!
    g = orG.graph
    const notG = addNode(g, 'logic_gate', { gateOp: 'not' })!
    g = notG.graph
    const s = addNode(g, 'set')!
    g = updateNode(s.graph, s.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_OUT },
            value: { kind: 'literal', valueType: 'integer', value: 999 },
          }
        : nd,
    )
    g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, c1.nodeId, 'out', c2.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, t, 'out', c3.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, c2.nodeId, 'out', orG.nodeId, 'in:0', R3_VALUES)
    g = connectPorts(g, c3.nodeId, 'out', orG.nodeId, 'in:1', R3_VALUES)
    g = connectPorts(g, orG.nodeId, 'out', notG.nodeId, 'in:0', R3_VALUES)
    g = connectPorts(g, notG.nodeId, 'out', s.nodeId, 'gate', R3_VALUES)

    const compiled = compileFlowWithMap(g, R3_VALUES)
    const resTrue = analyzeAndRun(compiled.draft, {
      x: { type: 'integer', value: 5, changed: true, old: 0 },
      y: { type: 'integer', value: -1 },
      flag: { type: 'boolean', value: true },
      out: { type: 'integer', value: 0 },
    })
    expect(resTrue.report.problems).toEqual([])
    expect(resTrue.writes).toEqual([])

    const resFalse = analyzeAndRun(compiled.draft, {
      x: { type: 'integer', value: -5, changed: true, old: 0 },
      y: { type: 'integer', value: -1 },
      flag: { type: 'boolean', value: true },
      out: { type: 'integer', value: 0 },
    })
    expect(resFalse.writes).toEqual([
      { property: 'out', value: { type: 'integer', value: 999 } },
    ])
  })

  it('B2: preserves NOT and OR in PluginQuery gate guards without double-invoking branch_1', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    try {
      let { g, t } = makeSchedGraph()
      const c1 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c1.graph, c1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_FLAG) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const notG = addNode(g, 'logic_gate', {
        gateOp: 'not',
        catalog: R3_CATALOG,
      })!
      g = notG.graph
      const c2 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c2.graph, c2.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: { kind: 'ref', ref: pRef(P_FLAG2) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const andG = addNode(g, 'logic_gate', {
        gateOp: 'and',
        catalog: R3_CATALOG,
      })!
      g = andG.graph
      const pq = addNode(g, 'plugin_query', { catalog: R3_CATALOG })!
      g = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'plugin_query',
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
              },
            }
          : nd,
      )
      const s = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(s.graph, s.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        c1.nodeId,
        'out',
        notG.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(g, t, 'out', c2.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        notG.nodeId,
        'out',
        andG.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        c2.nodeId,
        'out',
        andG.nodeId,
        'in:1',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        andG.nodeId,
        'out',
        pq.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(g, t, 'out', s.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'out',
        s.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )

      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      expect(compiled.draft.functions ?? []).toEqual([])
      expect(JSON.stringify(compiled.draft.rules[0]?.if)).toContain(
        '"op":"not"',
      )
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])

      let { g: gOr, t: tOr } = makeSchedGraph()
      const d1 = addNode(gOr, 'condition', { catalog: R3_CATALOG })!
      gOr = updateNode(d1.graph, d1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_FLAG) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const d2 = addNode(gOr, 'condition', { catalog: R3_CATALOG })!
      gOr = updateNode(d2.graph, d2.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: { kind: 'ref', ref: pRef(P_FLAG2) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const orGate = addNode(gOr, 'logic_gate', {
        gateOp: 'or',
        catalog: R3_CATALOG,
      })!
      gOr = orGate.graph
      const d3 = addNode(gOr, 'condition', { catalog: R3_CATALOG })!
      gOr = updateNode(d3.graph, d3.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r3',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const andGate = addNode(gOr, 'logic_gate', {
        gateOp: 'and',
        catalog: R3_CATALOG,
      })!
      gOr = andGate.graph
      const pq2 = addNode(gOr, 'plugin_query', { catalog: R3_CATALOG })!
      gOr = updateNode(pq2.graph, pq2.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'plugin_query',
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
              },
            }
          : nd,
      )
      const s2 = addNode(gOr, 'set', { catalog: R3_CATALOG })!
      gOr = updateNode(s2.graph, s2.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      gOr = connectPorts(
        gOr,
        tOr,
        'out',
        d1.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        tOr,
        'out',
        d2.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        tOr,
        'out',
        d3.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        d1.nodeId,
        'out',
        orGate.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        d2.nodeId,
        'out',
        orGate.nodeId,
        'in:1',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        orGate.nodeId,
        'out',
        andGate.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        d3.nodeId,
        'out',
        andGate.nodeId,
        'in:1',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        andGate.nodeId,
        'out',
        pq2.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        tOr,
        'out',
        s2.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gOr = connectPorts(
        gOr,
        pq2.nodeId,
        'out',
        s2.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )

      const compiledOr = compileFlowWithMap(gOr, R3_VALUES, R3_CATALOG)
      expect(compiledOr.draft.functions ?? []).toEqual([])
      expect(JSON.stringify(compiledOr.draft.rules[0]?.if)).toContain(
        '"op":"or"',
      )
      expect(
        analyzeAndRun(compiledOr.draft, {}, 'schedule').report.problems,
      ).toEqual([])
    } finally {
      setPluginCatalog('{"plugins":[]}')
    }
  })

  it('B3: enforces upstream branch execution on action-fed AND gates', () => {
    let { g, t } = makeChangeGraph(P_X)
    const c1 = addNode(g, 'condition')!
    g = updateNode(c1.graph, c1.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'ref', ref: pRef(P_X) },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const c2 = addNode(g, 'condition')!
    g = updateNode(c2.graph, c2.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r2',
              left: { kind: 'ref', ref: pRef(P_Y) },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const m1 = addNode(g, 'append')!
    g = updateNode(m1.graph, m1.nodeId, (nd) =>
      nd.kind === 'append'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_LOG },
            value: { kind: 'literal', valueType: 'string', value: 'M1' },
          }
        : nd,
    )
    const c3 = addNode(g, 'condition')!
    g = updateNode(c3.graph, c3.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r3',
              left: { kind: 'ref', ref: pRef(P_FLAG) },
              operator: 'is_true',
              right: { kind: 'empty' },
            },
          }
        : nd,
    )
    const andG = addNode(g, 'logic_gate', { gateOp: 'and' })!
    g = andG.graph
    const endA = addNode(g, 'append')!
    g = updateNode(endA.graph, endA.nodeId, (nd) =>
      nd.kind === 'append'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_LOG },
            value: { kind: 'literal', valueType: 'string', value: 'END' },
          }
        : nd,
    )
    g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, t, 'out', c2.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, c2.nodeId, 'out', m1.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, m1.nodeId, 'then', c3.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, c3.nodeId, 'else', andG.nodeId, 'in:0', R3_VALUES)
    g = connectPorts(g, c1.nodeId, 'else', andG.nodeId, 'in:1', R3_VALUES)
    g = connectPorts(g, andG.nodeId, 'out', endA.nodeId, 'gate', R3_VALUES)

    const compiled = compileFlowWithMap(g, R3_VALUES)
    const rSkip = analyzeAndRun(compiled.draft, {
      x: { type: 'integer', value: -5, changed: true, old: 0 },
      y: { type: 'integer', value: -5 },
      flag: { type: 'boolean', value: false },
      log: { type: 'list', item_type: 'string', value: [] },
    })
    expect(rSkip.report.problems).toEqual([])
    expect(rSkip.writes).toEqual([])

    const rFire = analyzeAndRun(compiled.draft, {
      x: { type: 'integer', value: -5, changed: true, old: 0 },
      y: { type: 'integer', value: 5 },
      flag: { type: 'boolean', value: false },
      log: { type: 'list', item_type: 'string', value: [] },
    })
    expect(rFire.writes[0]?.value).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['M1', 'END'],
    })
  })

  it('B4: avoids chained OR double execution and diamond PluginQuery double evaluation', () => {
    let { g, t } = makeChangeGraph(P_X)
    const c1 = addNode(g, 'condition')!
    g = updateNode(c1.graph, c1.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'ref', ref: pRef(P_X) },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const a1 = addNode(g, 'append')!
    g = updateNode(a1.graph, a1.nodeId, (nd) =>
      nd.kind === 'append'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_LOG },
            value: { kind: 'literal', valueType: 'string', value: 'M0' },
          }
        : nd,
    )
    const or1 = addNode(g, 'logic_gate', { gateOp: 'or' })!
    g = or1.graph
    const or2 = addNode(g, 'logic_gate', { gateOp: 'or' })!
    g = or2.graph
    const endA = addNode(g, 'append')!
    g = updateNode(endA.graph, endA.nodeId, (nd) =>
      nd.kind === 'append'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_LOG },
            value: { kind: 'literal', valueType: 'string', value: 'END' },
          }
        : nd,
    )
    g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, c1.nodeId, 'out', a1.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, c1.nodeId, 'out', or1.nodeId, 'in:0', R3_VALUES)
    g = connectPorts(g, a1.nodeId, 'then', or1.nodeId, 'in:1', R3_VALUES)
    g = connectPorts(g, or1.nodeId, 'out', or2.nodeId, 'in:0', R3_VALUES)
    g = connectPorts(g, a1.nodeId, 'then', or2.nodeId, 'in:1', R3_VALUES)
    g = connectPorts(g, or2.nodeId, 'out', endA.nodeId, 'gate', R3_VALUES)

    const compiledOr = compileFlowWithMap(g, R3_VALUES)
    const runOr = analyzeAndRun(compiledOr.draft, {
      x: { type: 'integer', value: 5, changed: true, old: 0 },
      log: { type: 'list', item_type: 'string', value: [] },
    })
    expect(runOr.report.problems).toEqual([])
    expect(runOr.writes[0]?.value).toEqual({
      type: 'list',
      item_type: 'string',
      value: ['M0', 'END'],
    })

    setPluginCatalog(JSON.stringify(R3_CATALOG))
    try {
      let { g: gp, t: tp } = makeSchedGraph()
      const pq = addNode(gp, 'plugin_query', { catalog: R3_CATALOG })!
      gp = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'plugin_query',
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 7 }],
              },
            }
          : nd,
      )
      const cond = addNode(gp, 'condition', { catalog: R3_CATALOG })!
      gp = updateNode(cond.graph, cond.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'empty' },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const side = addNode(gp, 'set', { catalog: R3_CATALOG })!
      gp = updateNode(side.graph, side.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT2 },
              value: { kind: 'literal', valueType: 'integer', value: 1 },
            }
          : nd,
      )
      const merge = addNode(gp, 'set', { catalog: R3_CATALOG })!
      gp = updateNode(merge.graph, merge.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      gp = connectPorts(gp, tp, 'out', pq.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      gp = connectPorts(
        gp,
        pq.nodeId,
        'out',
        cond.nodeId,
        'left',
        R3_VALUES,
        R3_CATALOG,
      )
      gp = connectPorts(
        gp,
        cond.nodeId,
        'out',
        side.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gp = connectPorts(
        gp,
        side.nodeId,
        'then',
        merge.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gp = connectPorts(
        gp,
        cond.nodeId,
        'else',
        merge.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gp = connectPorts(
        gp,
        pq.nodeId,
        'out',
        merge.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )

      const compiledPq = compileFlowWithMap(gp, R3_VALUES, R3_CATALOG)
      expect(compiledPq.draft.functions ?? []).toEqual([])
      const json = JSON.stringify(compiledPq.draft.rules)
      expect(json.match(/fetch_num/g)?.length).toBe(1)
      expect(
        analyzeAndRun(compiledPq.draft, {}, 'schedule').report.problems,
      ).toEqual([])
    } finally {
      setPluginCatalog('{"plugins":[]}')
    }
  })

  it('B5 & H8: hydrates structured ConditionExpr without node_id and expands let bindings safely', () => {
    const legacyDraft = {
      id: 'r3_leg_struct',
      name: 'LegacyStruct',
      enabled: true,
      rules: [
        {
          on: `<expression v="1"><value doc="${R3_DOC}" property="${P_X}"/>.changed</expression>`,
          if: [],
          actions: [
            {
              kind: 'let',
              as: '_n1',
              value: `<expression v="1"><value doc="${R3_DOC}" property="${P_X}"/> + 1</expression>`,
            },
            {
              kind: 'set',
              target: { doc: R3_DOC, property: P_OUT },
              value: '<expression v="1">2 * _n1</expression>',
            },
            {
              kind: 'set',
              target: { doc: R3_DOC, property: P_TEXT },
              value: '<expression v="1">`hello _n1 ${_n1}`</expression>',
            },
            {
              kind: 'set',
              target: { doc: R3_DOC, property: P_OBJ },
              value: '<expression v="1">#{ _n1: _n1 }</expression>',
            },
            {
              kind: 'if',
              condition: {
                op: 'and',
                items: [
                  {
                    op: 'leaf',
                    expr: `<expression v="1"><value doc="${R3_DOC}" property="${P_X}"/> &gt; 0</expression>`,
                  },
                  {
                    op: 'leaf',
                    expr: `<expression v="1"><value doc="${R3_DOC}" property="${P_Y}"/> &gt; 0</expression>`,
                  },
                ],
              },
              actions: [
                {
                  kind: 'set',
                  target: { doc: R3_DOC, property: P_OUT2 },
                  value: '<expression v="1">1</expression>',
                },
              ],
              elseActions: [
                {
                  kind: 'set',
                  target: { doc: R3_DOC, property: P_OUT2 },
                  value: '<expression v="1">2</expression>',
                },
              ],
            },
          ],
        },
      ],
    } as unknown as RulesDraft

    const hydrated = hydrateFlowGraph(legacyDraft, R3_VALUES)
    const recompiled = compileFlowWithMap(hydrated, R3_VALUES)
    const res = analyzeAndRun(recompiled.draft, {
      x: { type: 'integer', value: 5, changed: true, old: 0 },
      y: { type: 'integer', value: -1 },
      out: { type: 'integer', value: 0 },
      out2: { type: 'integer', value: 0 },
      text: { type: 'string', value: '' },
      obj: { type: 'dict', value: {} },
    })
    expect(res.report.problems).toEqual([])
    const byProp = Object.fromEntries(
      res.writes.map((w) => [w.property, w.value]),
    )
    expect(byProp.out).toEqual({ type: 'integer', value: 12 })
    expect(byProp.text).toEqual({ type: 'string', value: 'hello _n1 6' })
    expect(byProp.obj).toEqual({ type: 'dict', value: { _n1: 6 } })
    expect(byProp.out2).toEqual({ type: 'integer', value: 2 })
  })

  it('H1: does not hoist division diamond above AND(x != 0, diamond(100/x) > 0)', () => {
    let { g, t } = makeChangeGraph(P_X)
    const divN = addNode(g, 'math')!
    g = updateNode(divN.graph, divN.nodeId, (nd) =>
      nd.kind === 'transform'
        ? {
            ...nd,
            config: {
              kind: 'math',
              op: 'div',
              left: { kind: 'literal', valueType: 'integer', value: 100 },
              right: { kind: 'ref', ref: pRef(P_X) },
            },
          }
        : nd,
    )
    let cur = divN.nodeId
    for (let i = 0; i < 6; i += 1) {
      const next = addNode(g, 'math')!
      g = updateNode(next.graph, next.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'math',
                op: 'add',
                left: { kind: 'empty' },
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      g = connectPorts(g, cur, 'out', next.nodeId, 'left', R3_VALUES)
      g = connectPorts(g, cur, 'out', next.nodeId, 'right', R3_VALUES)
      cur = next.nodeId
    }
    const c1 = addNode(g, 'condition')!
    g = updateNode(c1.graph, c1.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'ref', ref: pRef(P_X) },
              operator: 'neq',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const c2 = addNode(g, 'condition')!
    g = updateNode(c2.graph, c2.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r2',
              left: { kind: 'empty' },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const andG = addNode(g, 'logic_gate', { gateOp: 'and' })!
    g = andG.graph
    const s = addNode(g, 'set')!
    g = updateNode(s.graph, s.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_OUT },
            value: { kind: 'empty' },
          }
        : nd,
    )
    g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, t, 'out', c2.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, cur, 'out', c2.nodeId, 'left', R3_VALUES)
    g = connectPorts(g, c1.nodeId, 'out', andG.nodeId, 'in:0', R3_VALUES)
    g = connectPorts(g, c2.nodeId, 'out', andG.nodeId, 'in:1', R3_VALUES)
    g = connectPorts(g, andG.nodeId, 'out', s.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, cur, 'out', s.nodeId, 'value', R3_VALUES)

    const compiled = compileFlowWithMap(g, R3_VALUES)
    const rZero = analyzeAndRun(compiled.draft, {
      x: { type: 'integer', value: 0, changed: true, old: 1 },
      out: { type: 'integer', value: 0 },
    })
    expect(rZero.report.problems).toEqual([])
    expect(rZero.run?.outcome).toBe('rules')
    expect(rZero.writes).toEqual([])
    const rTwo = analyzeAndRun(compiled.draft, {
      x: { type: 'integer', value: 2, changed: true, old: 1 },
      out: { type: 'integer', value: 0 },
    })
    expect(rTwo.writes).toEqual([
      { property: 'out', value: { type: 'integer', value: 3200 } },
    ])
  })

  it('H5 & H7: disambiguates nested lambda bindings and avoids Call.as let collisions', () => {
    let { g, t } = makeChangeGraph(P_X)
    const mapN = addNode(g, 'map_list')!
    g = updateNode(mapN.graph, mapN.nodeId, (nd) =>
      nd.kind === 'map_list'
        ? {
            ...nd,
            itemName: 'item',
            list: { kind: 'ref', ref: pRef(P_NUMS) },
          }
        : nd,
    )
    const endN = findLoopEndNode(g, mapN.nodeId)!
    const aggN = addNode(g, 'column_aggregate', { parentLoopId: mapN.nodeId })!
    g = updateNode(aggN.graph, aggN.nodeId, (nd) =>
      nd.kind === 'transform'
        ? {
            ...nd,
            config: {
              kind: 'column_aggregate',
              op: 'all',
              source: pRef(P_BOOLS),
            },
          }
        : nd,
    )
    g = connectPorts(g, aggN.nodeId, 'out', endN.id, 'result', R3_VALUES)
    const s = addNode(g, 'set')!
    g = updateNode(s.graph, s.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_BOOLS },
            value: { kind: 'empty' },
          }
        : nd,
    )
    g = connectPorts(g, t, 'out', mapN.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, mapN.nodeId, 'then', s.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, mapN.nodeId, 'out', s.nodeId, 'value', R3_VALUES)

    const compiledAgg = compileFlowWithMap(g, R3_VALUES)
    expect(
      analyzeAndRun(compiledAgg.draft, {
        x: { type: 'integer', value: 1, changed: true, old: 0 },
        nums: { type: 'list', item_type: 'integer', value: [1, 2] },
        bools: { type: 'list', item_type: 'boolean', value: [true, true] },
      }).report.problems,
    ).toEqual([])

    let { g: gObj, t: tObj } = makeChangeGraph(P_X)
    const mObj = addNode(gObj, 'map_list')!
    gObj = updateNode(mObj.graph, mObj.nodeId, (nd) =>
      nd.kind === 'map_list'
        ? {
            ...nd,
            itemName: 'entry',
            list: { kind: 'ref', ref: pRef(P_NUMS) },
          }
        : nd,
    )
    const endObj = findLoopEndNode(gObj, mObj.nodeId)!
    const objN = addNode(gObj, 'object_transform', {
      parentLoopId: mObj.nodeId,
    })!
    gObj = updateNode(objN.graph, objN.nodeId, (nd) =>
      nd.kind === 'transform'
        ? {
            ...nd,
            config: {
              kind: 'object_transform',
              source: pRef(P_RECS),
              sourceIsList: true,
              itemName: 'entry',
              mode: 'extract',
              extractField: 'id',
              fields: [],
            },
          }
        : nd,
    )
    gObj = connectPorts(gObj, objN.nodeId, 'out', endObj.id, 'result', R3_VALUES)
    const sObj = addNode(gObj, 'set')!
    gObj = updateNode(sObj.graph, sObj.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_MAT },
            value: { kind: 'empty' },
          }
        : nd,
    )
    gObj = connectPorts(gObj, tObj, 'out', mObj.nodeId, 'gate', R3_VALUES)
    gObj = connectPorts(
      gObj,
      mObj.nodeId,
      'then',
      sObj.nodeId,
      'gate',
      R3_VALUES,
    )
    gObj = connectPorts(
      gObj,
      mObj.nodeId,
      'out',
      sObj.nodeId,
      'value',
      R3_VALUES,
    )
    const compiledObj = compileFlowWithMap(gObj, R3_VALUES)
    expect(
      analyzeAndRun(compiledObj.draft, {
        x: { type: 'integer', value: 1, changed: true, old: 0 },
        nums: { type: 'list', item_type: 'integer', value: [1] },
        recs: { type: 'list', item_type: 'dict', value: [{ id: 5 }] },
        mat: { type: 'list', item_type: 'list', value: [] },
      }).report.problems,
    ).toEqual([])

    setPluginCatalog(JSON.stringify(R3_CATALOG))
    try {
      let { g: gc, t: tc } = makeSchedGraph()
      const mathN = addNode(gc, 'math', { catalog: R3_CATALOG })!
      gc = updateNode(mathN.graph, mathN.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'math',
                op: 'add',
                left: { kind: 'ref', ref: pRef(P_X) },
                right: { kind: 'literal', valueType: 'integer', value: 1 },
              },
            }
          : nd,
      )
      const callN = addNode(gc, 'call', { catalog: R3_CATALOG })!
      gc = updateNode(callN.graph, callN.nodeId, (nd) =>
        nd.kind === 'call'
          ? {
              ...nd,
              pluginInstallationId: R3_PLUGIN,
              functionName: 'do_cmd',
              as: `_${mathN.nodeId}`,
              args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
            }
          : nd,
      )
      const sC = addNode(gc, 'set', { catalog: R3_CATALOG })!
      gc = updateNode(sC.graph, sC.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      gc = connectPorts(gc, tc, 'out', callN.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      gc = connectPorts(
        gc,
        callN.nodeId,
        'then',
        mathN.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gc = connectPorts(
        gc,
        mathN.nodeId,
        'then',
        sC.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      gc = connectPorts(
        gc,
        mathN.nodeId,
        'out',
        sC.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )
      const compiledCall = compileFlowWithMap(gc, R3_VALUES, R3_CATALOG)
      const letAction = compiledCall.draft.rules[0]?.actions.find(
        (a) => a.kind === 'let',
      )
      expect(letAction?.kind === 'let' && letAction.as).not.toBe(
        `_${mathN.nodeId}`,
      )
      expect(
        analyzeAndRun(compiledCall.draft, {}, 'schedule').report.problems,
      ).toEqual([])
    } finally {
      setPluginCatalog('{"plugins":[]}')
    }
  })

  it('H6, H9, M4, M6, L3: parenthesizes operands, handles out-of-range entities/backticks/bigints/2D lists/nested sum', () => {
    expect(() =>
      decompileHeader('<expression v="1">&#x110000;</expression>'),
    ).not.toThrow()
    expect(() =>
      decompileHeader('<expression v="1">&#9999999999;</expression>'),
    ).not.toThrow()

    const btEvents = decompileHeader(
      `<expression v="1"><plugin id="${R3_PLUGIN}"/>.on_ping(\`foo\\\`, \`bar\`)</expression>`,
    )
    expect(btEvents).toHaveLength(1)
    expect(
      btEvents[0]?.kind === 'plugin_trigger' ? btEvents[0].args?.length : 0,
    ).toBe(2)

    const bigEvents = decompileHeader(
      `<expression v="1"><plugin id="${R3_PLUGIN}"/>.on_ping(9223372036854775807)</expression>`,
    )
    expect(
      bigEvents[0]?.kind === 'plugin_trigger' ? bigEvents[0].args?.[0] : null,
    ).toEqual({
      kind: 'expr',
      xml: '<expression v="1">9223372036854775807</expression>',
    })

    const bigSlot = decompileSlotXml(
      '<expression v="1">9223372036854775807</expression>',
      {
        ruleIndex: 0,
        allocId: () => 'n1',
        legacyIdMap: new Map<string, string>(),
        conditions: [],
        logicGates: [],
        transforms: [],
        transformByKey: new Map<string, string>(),
        callAliases: new Set<string>(),
        itemName: 'item',
      },
    )
    expect(bigSlot).toEqual({
      kind: 'expr',
      xml: '<expression v="1">9223372036854775807</expression>',
    })

    let { g, t } = makeChangeGraph(P_X)
    const condTx = addNode(g, 'conditional')!
    g = updateNode(condTx.graph, condTx.nodeId, (nd) =>
      nd.kind === 'transform'
        ? {
            ...nd,
            config: {
              kind: 'conditional',
              condition: {
                combinator: 'and',
                rows: [
                  {
                    kind: 'expr',
                    id: 'r1',
                    xml: '<expression v="1">true || false</expression>',
                  },
                  {
                    kind: 'compare',
                    id: 'r2',
                    left: { kind: 'literal', valueType: 'boolean', value: false },
                    operator: 'is_true',
                    right: { kind: 'empty' },
                  },
                ],
              },
              whenTrue: { kind: 'literal', valueType: 'integer', value: 111 },
              whenFalse: { kind: 'literal', valueType: 'integer', value: 222 },
            },
          }
        : nd,
    )
    const dateTx = addNode(g, 'date_calc')!
    g = updateNode(dateTx.graph, dateTx.nodeId, (nd) =>
      nd.kind === 'transform'
        ? {
            ...nd,
            config: {
              kind: 'date_calc',
              op: 'add_days',
              base: { kind: 'ref', ref: pRef(P_DUE) },
              amount: { kind: 'expr', xml: '<expression v="1">1 + 2</expression>' },
            },
          }
        : nd,
    )
    const sOut = addNode(g, 'set')!
    g = updateNode(sOut.graph, sOut.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_OUT },
            value: { kind: 'empty' },
          }
        : nd,
    )
    const sDue = addNode(g, 'set')!
    g = updateNode(sDue.graph, sDue.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_DUE },
            value: { kind: 'empty' },
          }
        : nd,
    )
    const sMat = addNode(g, 'set')!
    g = updateNode(sMat.graph, sMat.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_MAT },
            value: {
              kind: 'list',
              items: [
                {
                  kind: 'list',
                  items: [
                    { kind: 'literal', valueType: 'integer', value: 1 },
                    { kind: 'literal', valueType: 'integer', value: 2 },
                  ],
                },
                {
                  kind: 'list',
                  items: [
                    { kind: 'literal', valueType: 'integer', value: 3 },
                    { kind: 'literal', valueType: 'integer', value: 4 },
                  ],
                },
              ],
            },
          }
        : nd,
    )
    const cCmp = addNode(g, 'condition')!
    g = updateNode(cCmp.graph, cCmp.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'rc',
              left: { kind: 'literal', valueType: 'boolean', value: false },
              operator: 'eq',
              right: {
                kind: 'expr',
                xml: '<expression v="1">false || true</expression>',
              },
            },
          }
        : nd,
    )
    const sNever = addNode(g, 'set')!
    g = updateNode(sNever.graph, sNever.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_OUT2 },
            value: { kind: 'literal', valueType: 'integer', value: 99 },
          }
        : nd,
    )

    g = connectPorts(g, t, 'out', condTx.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, condTx.nodeId, 'then', sOut.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, condTx.nodeId, 'out', sOut.nodeId, 'value', R3_VALUES)
    g = connectPorts(g, t, 'out', dateTx.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, dateTx.nodeId, 'then', sDue.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, dateTx.nodeId, 'out', sDue.nodeId, 'value', R3_VALUES)
    g = connectPorts(g, t, 'out', sMat.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, t, 'out', cCmp.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, cCmp.nodeId, 'out', sNever.nodeId, 'gate', R3_VALUES)

    const compiled = compileFlowWithMap(g, R3_VALUES)
    const res = analyzeAndRun(compiled.draft, {
      x: { type: 'integer', value: 1, changed: true, old: 0 },
      out: { type: 'integer', value: 0 },
      out2: { type: 'integer', value: 0 },
      due: { type: 'date', value: '2026-01-01' },
      mat: { type: 'list', item_type: 'list', value: [] },
    })
    expect(res.report.problems).toEqual([])
    const byProp = Object.fromEntries(
      res.writes.map((w) => [w.property, w.value]),
    )
    expect(byProp.out).toEqual({ type: 'integer', value: 222 })
    expect(byProp.due).toEqual({ type: 'date', value: '2026-01-04' })
    expect(byProp.mat).toEqual({
      type: 'list',
      item_type: 'list',
      value: [
        [1, 2],
        [3, 4],
      ],
    })
    expect(byProp.out2).toBeUndefined()

    let { g: gl, t: tl } = makeChangeGraph(P_X)
    const outerM = addNode(gl, 'map_list')!
    gl = updateNode(outerM.graph, outerM.nodeId, (nd) =>
      nd.kind === 'map_list'
        ? { ...nd, list: { kind: 'ref', ref: pRef(P_MAT) } }
        : nd,
    )
    const outerEnd = findLoopEndNode(gl, outerM.nodeId)!
    const innerM = addNode(gl, 'map_list', { parentLoopId: outerM.nodeId })!
    gl = updateNode(innerM.graph, innerM.nodeId, (nd) =>
      nd.kind === 'map_list'
        ? {
            ...nd,
            list: {
              kind: 'ref',
              ref: { kind: 'item_field', item: 'item', loopId: outerM.nodeId },
            },
          }
        : nd,
    )
    const innerEnd = findLoopEndNode(gl, innerM.nodeId)!
    const mulN = addNode(gl, 'math', { parentLoopId: innerM.nodeId })!
    gl = updateNode(mulN.graph, mulN.nodeId, (nd) =>
      nd.kind === 'transform'
        ? {
            ...nd,
            config: {
              kind: 'math',
              op: 'mul',
              left: {
                kind: 'ref',
                ref: { kind: 'item_field', item: 'item', loopId: innerM.nodeId },
              },
              right: { kind: 'literal', valueType: 'integer', value: 10 },
            },
          }
        : nd,
    )
    gl = connectPorts(gl, mulN.nodeId, 'out', innerEnd.id, 'result', R3_VALUES)
    const sumN = addNode(gl, 'column_aggregate', {
      parentLoopId: outerM.nodeId,
    })!
    gl = updateNode(sumN.graph, sumN.nodeId, (nd) =>
      nd.kind === 'transform'
        ? {
            ...nd,
            config: {
              kind: 'column_aggregate',
              op: 'sum',
              source: { kind: 'transform_output', nodeId: innerM.nodeId },
            },
          }
        : nd,
    )
    gl = connectPorts(gl, sumN.nodeId, 'out', outerEnd.id, 'result', R3_VALUES)
    const sNums = addNode(gl, 'set')!
    gl = updateNode(sNums.graph, sNums.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_NUMS },
            value: { kind: 'empty' },
          }
        : nd,
    )
    gl = connectPorts(gl, tl, 'out', outerM.nodeId, 'gate', R3_VALUES)
    gl = connectPorts(
      gl,
      outerM.nodeId,
      'then',
      sNums.nodeId,
      'gate',
      R3_VALUES,
    )
    gl = connectPorts(
      gl,
      outerM.nodeId,
      'out',
      sNums.nodeId,
      'value',
      R3_VALUES,
    )

    expect(
      graphProblems(gl, R3_VALUES).filter((p) =>
        p.message.includes('Type mismatch'),
      ),
    ).toEqual([])
    const resL3 = analyzeAndRun(compileFlowToRules(gl, R3_VALUES), {
      x: { type: 'integer', value: 1, changed: true, old: 0 },
      mat: { type: 'list', item_type: 'list', value: [[1, 3], [], [4]] },
      nums: { type: 'list', item_type: 'integer', value: [] },
    })
    expect(resL3.report.problems).toEqual([])
    expect(resL3.writes).toEqual([
      {
        property: 'nums',
        value: { type: 'list', item_type: 'integer', value: [40, 0, 40] },
      },
    ])
  })

  it('attributes nested Notify empty title, broken upstream If/Else, and needs-an-action to the true source nodes', () => {
    let { g, t } = makeChangeGraph(P_X)
    const cond = addNode(g, 'condition')!
    g = updateNode(cond.graph, cond.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r1',
              left: { kind: 'ref', ref: pRef(P_X) },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    const notify = addNode(g, 'notify')!
    g = notify.graph
    const condTx = addNode(g, 'conditional')!
    g = condTx.graph
    const setElse = addNode(g, 'set')!
    g = updateNode(setElse.graph, setElse.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_OUT },
            value: { kind: 'empty' },
          }
        : nd,
    )
    g = connectPorts(g, t, 'out', cond.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, cond.nodeId, 'out', notify.nodeId, 'gate', R3_VALUES)
    g = connectPorts(g, cond.nodeId, 'else', condTx.nodeId, 'gate', R3_VALUES)
    g = connectPorts(
      g,
      condTx.nodeId,
      'then',
      setElse.nodeId,
      'gate',
      R3_VALUES,
    )
    g = connectPorts(
      g,
      condTx.nodeId,
      'out',
      setElse.nodeId,
      'value',
      R3_VALUES,
    )

    const compiled = compileFlowWithMap(g, R3_VALUES)
    const rawWasm = analyzeAndRun(compiled.draft, {}).report.problems
    const normalized = normalizeFlowRuleProblems(compiled.draft, rawWasm)
    const mapped = mapProblemsToNodes(
      g,
      normalized,
      compiled.ruleNodeMap,
      compiled.functionNodeMap,
    )
    expect(mapped.byNode[cond.nodeId] ?? []).toEqual([])
    expect(mapped.byNode[setElse.nodeId] ?? []).toEqual([])
    expect(
      (mapped.byNode[notify.nodeId] ?? []).some((p) =>
        p.message.includes('notification title'),
      ),
    ).toBe(true)
    expect((mapped.byNode[condTx.nodeId] ?? []).length).toBeGreaterThan(0)

    const emptyG = makeChangeGraph(P_X)
    const emptyCompiled = compileFlowWithMap(emptyG.g, R3_VALUES)
    const emptyRaw = analyzeAndRun(emptyCompiled.draft, {}).report.problems
    const emptyNorm = normalizeFlowRuleProblems(emptyCompiled.draft, emptyRaw)
    expect(emptyNorm.some((p) => p.message === 'needs an action')).toBe(false)
    expect(
      emptyNorm.some(
        (p) =>
          p.nodeId === emptyG.t &&
          p.message === 'Connect a trigger to at least one action',
      ),
    ).toBe(true)
  })

  it('R3-review #1: evaluates untriggered pure conditions as reachable in NOT, AND, and OR barriers', () => {
    const mkPureCond = (
      g: FlowGraph,
      propId: string,
    ): { g: FlowGraph; id: string } => {
      const c = addNode(g, 'condition')!
      return {
        id: c.nodeId,
        g: updateNode(c.graph, c.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: 'r1',
                  left: { kind: 'ref', ref: pRef(propId) },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: 0 },
                },
              }
            : nd,
        ),
      }
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const a1 = addNode(g, 'append')!
      g = updateNode(a1.graph, a1.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A1' },
            }
          : nd,
      )
      const pureP = mkPureCond(g, P_X)
      g = pureP.g
      const notG = addNode(g, 'logic_gate', { gateOp: 'not' })!
      g = notG.graph
      const andG = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = andG.graph
      const sEnd = addNode(g, 'set')!
      g = updateNode(sEnd.graph, sEnd.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'literal', valueType: 'integer', value: 11 },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', a1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, pureP.id, 'out', notG.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, a1.nodeId, 'then', andG.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, notG.nodeId, 'out', andG.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, andG.nodeId, 'out', sEnd.nodeId, 'gate', R3_VALUES)

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const blocked = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 5, changed: true, old: 0 },
        out: { type: 'integer', value: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(blocked.report.problems).toEqual([])
      expect(blocked.writes.find((w) => w.property === 'out')).toBeUndefined()

      const allowed = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: -2, changed: true, old: 0 },
        out: { type: 'integer', value: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(allowed.writes.find((w) => w.property === 'out')?.value).toEqual({
        type: 'integer',
        value: 11,
      })
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const a1 = addNode(g, 'append')!
      g = updateNode(a1.graph, a1.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A1' },
            }
          : nd,
      )
      const p1 = mkPureCond(g, P_X)
      g = p1.g
      const p2 = mkPureCond(g, P_Y)
      g = p2.g
      const pureAnd = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = pureAnd.graph
      const topAnd = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = topAnd.graph
      const sEnd = addNode(g, 'set')!
      g = updateNode(sEnd.graph, sEnd.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'literal', valueType: 'integer', value: 22 },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', a1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, p1.id, 'out', pureAnd.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, p2.id, 'out', pureAnd.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, a1.nodeId, 'then', topAnd.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(
        g,
        pureAnd.nodeId,
        'out',
        topAnd.nodeId,
        'in:1',
        R3_VALUES,
      )
      g = connectPorts(g, topAnd.nodeId, 'out', sEnd.nodeId, 'gate', R3_VALUES)

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const bothTrue = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 3, changed: true, old: 0 },
        y: { type: 'integer', value: 4 },
        out: { type: 'integer', value: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(bothTrue.report.problems).toEqual([])
      expect(bothTrue.writes.find((w) => w.property === 'out')?.value).toEqual({
        type: 'integer',
        value: 22,
      })

      const oneFalse = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 3, changed: true, old: 0 },
        y: { type: 'integer', value: -1 },
        out: { type: 'integer', value: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(oneFalse.writes.find((w) => w.property === 'out')).toBeUndefined()
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const c1 = mkPureCond(g, P_X)
      g = c1.g
      const a1 = addNode(g, 'append')!
      g = updateNode(a1.graph, a1.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A1' },
            }
          : nd,
      )
      const p2 = mkPureCond(g, P_Y)
      g = p2.g
      const orG = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = orG.graph
      const sEnd = addNode(g, 'set')!
      g = updateNode(sEnd.graph, sEnd.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'literal', valueType: 'integer', value: 33 },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', c1.id, 'gate', R3_VALUES)
      g = connectPorts(g, c1.id, 'out', a1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, a1.nodeId, 'then', orG.nodeId, 'in:0', R3_VALUES)
      g = {
        ...g,
        edges: [
          ...g.edges,
          {
            id: 'e_pure_or',
            kind: 'bool',
            fromNodeId: p2.id,
            fromPortId: 'out',
            toNodeId: orG.nodeId,
            toPortId: 'in:1',
          },
        ],
      }
      g = connectPorts(g, orG.nodeId, 'out', sEnd.nodeId, 'gate', R3_VALUES)

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const viaPure = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: -5, changed: true, old: 0 },
        y: { type: 'integer', value: 7 },
        out: { type: 'integer', value: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(viaPure.report.problems).toEqual([])
      expect(viaPure.writes.find((w) => w.property === 'out')?.value).toEqual({
        type: 'integer',
        value: 33,
      })
    }
  })

  it('R3-review #2 & #3: keeps deduped branch invokes valid on recompilation and never prunes unconditional edges through conditional PQ paths', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    {
      let { g, t } = makeSchedGraph()
      const pq = addNode(g, 'plugin_query', { catalog: R3_CATALOG })!
      g = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform' && nd.config.kind === 'plugin_query'
          ? {
              ...nd,
              config: {
                ...nd.config,
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 7 }],
              },
            }
          : nd,
      )
      const c4 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c4.graph, c4.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_FLAG) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const s = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(s.graph, s.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', pq.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'then',
        c4.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(g, t, 'out', s.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'out',
        s.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )
      g = {
        ...g,
        edges: g.edges.filter(
          (e) =>
            !(
              e.kind === 'bool' &&
              e.fromNodeId === pq.nodeId &&
              e.toNodeId === s.nodeId
            ),
        ),
      }
      g = connectPorts(
        g,
        c4.nodeId,
        'out',
        s.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )

      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
      const ruleJson = JSON.stringify(compiled.draft.rules[0])
      expect(ruleJson).not.toMatch(/^\{"trigger":.*,"if":\[.*"op":"leaf"/)
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const mkCond = (propId: string) => {
        const c = addNode(g, 'condition')!
        g = updateNode(c.graph, c.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: 'r1',
                  left: { kind: 'ref', ref: pRef(propId) },
                  operator: 'is_true',
                  right: { kind: 'empty' },
                },
              }
            : nd,
        )
        return c.nodeId
      }
      const c1 = mkCond(P_FLAG)
      const c2 = mkCond(P_FLAG2)
      const a1 = addNode(g, 'append')!
      g = updateNode(a1.graph, a1.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'M1' },
            }
          : nd,
      )
      const a2 = addNode(g, 'append')!
      g = updateNode(a2.graph, a2.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'M2' },
            }
          : nd,
      )
      const sShared1 = addNode(g, 'append')!
      g = updateNode(sShared1.graph, sShared1.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'S1' },
            }
          : nd,
      )
      const sShared2 = addNode(g, 'append')!
      g = updateNode(sShared2.graph, sShared2.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'S2' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', c1, 'gate', R3_VALUES)
      g = connectPorts(g, t, 'out', c2, 'gate', R3_VALUES)
      g = connectPorts(g, c1, 'out', a1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c2, 'out', a2.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, a1.nodeId, 'then', sShared1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c1, 'out', sShared1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, a2.nodeId, 'then', sShared1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c2, 'else', sShared2.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c1, 'else', sShared2.nodeId, 'gate', R3_VALUES)
      const compiled = compileFlowWithMap(g, R3_VALUES)
      const res = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 1, changed: true, old: 0 },
        flag: { type: 'boolean', value: true },
        flag2: { type: 'boolean', value: true },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(res.report.problems).toEqual([])
      const log =
        (res.writes.find((w) => w.property === 'log')?.value as {
          value?: string[]
        })?.value ?? []
      expect(log).toContain('S1')
    }
  })

  it('R3-review #5: preserves Call.as scope, does not re-evaluate mutated state, and keeps A1-END-A2 ordering with single execution', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    {
      let { g, t } = makeSchedGraph()
      const c1 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c1.graph, c1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_FLAG) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const callN = addNode(g, 'call', { catalog: R3_CATALOG })!
      g = updateNode(callN.graph, callN.nodeId, (nd) =>
        nd.kind === 'call'
          ? {
              ...nd,
              pluginInstallationId: R3_PLUGIN,
              functionName: 'do_cmd',
              as: 'resp',
              args: [{ kind: 'literal', valueType: 'integer', value: 5 }],
            }
          : nd,
      )
      const c3 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c3.graph, c3.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r3',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const c2 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c2.graph, c2.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: { kind: 'ref', ref: pRef(P_Y) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const andG = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = andG.graph
      const sOut = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(sOut.graph, sOut.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'ref', ref: { kind: 'call_result', alias: 'resp' } },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        c1.nodeId,
        'out',
        callN.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        callN.nodeId,
        'then',
        c3.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(g, t, 'out', c2.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        c3.nodeId,
        'out',
        andG.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        c2.nodeId,
        'out',
        andG.nodeId,
        'in:1',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        andG.nodeId,
        'out',
        sOut.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const c1 = addNode(g, 'condition')!
      g = updateNode(c1.graph, c1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'eq',
                right: { kind: 'literal', valueType: 'integer', value: 1 },
              },
            }
          : nd,
      )
      const sMut = addNode(g, 'set')!
      g = updateNode(sMut.graph, sMut.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_X },
              value: { kind: 'literal', valueType: 'integer', value: 2 },
            }
          : nd,
      )
      const c3 = addNode(g, 'condition')!
      g = updateNode(c3.graph, c3.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r3',
                left: { kind: 'ref', ref: pRef(P_FLAG) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const c2 = addNode(g, 'condition')!
      g = updateNode(c2.graph, c2.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: { kind: 'ref', ref: pRef(P_Y) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const andG = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = andG.graph
      const sEnd = addNode(g, 'set')!
      g = updateNode(sEnd.graph, sEnd.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'literal', valueType: 'integer', value: 77 },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c1.nodeId, 'out', sMut.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, sMut.nodeId, 'then', c3.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, t, 'out', c2.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c3.nodeId, 'out', andG.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, c2.nodeId, 'out', andG.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, andG.nodeId, 'out', sEnd.nodeId, 'gate', R3_VALUES)

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const res = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 1, changed: true, old: 0 },
        y: { type: 'integer', value: 5 },
        flag: { type: 'boolean', value: true },
        out: { type: 'integer', value: 0 },
      })
      expect(res.report.problems).toEqual([])
      expect(res.writes.find((w) => w.property === 'out')?.value).toEqual({
        type: 'integer',
        value: 77,
      })
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const a1 = addNode(g, 'append')!
      g = updateNode(a1.graph, a1.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A1' },
            }
          : nd,
      )
      const a2 = addNode(g, 'append')!
      g = updateNode(a2.graph, a2.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A2' },
            }
          : nd,
      )
      const c1 = addNode(g, 'condition')!
      g = updateNode(c1.graph, c1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const c2 = addNode(g, 'condition')!
      g = updateNode(c2.graph, c2.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: { kind: 'ref', ref: pRef(P_Y) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const c3 = addNode(g, 'condition')!
      g = updateNode(c3.graph, c3.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r3',
                left: { kind: 'ref', ref: pRef(P_FLAG) },
                operator: 'is_true',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const or1 = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = or1.graph
      const or2 = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = or2.graph
      const endA = addNode(g, 'append')!
      g = updateNode(endA.graph, endA.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'END' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', a1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, t, 'out', a2.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, a1.nodeId, 'then', c1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c1.nodeId, 'out', c2.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, a1.nodeId, 'then', c3.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c2.nodeId, 'out', or1.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, c3.nodeId, 'out', or1.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, or1.nodeId, 'out', or2.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, c1.nodeId, 'else', or2.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, or2.nodeId, 'out', endA.nodeId, 'gate', R3_VALUES)

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const res = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 5, changed: true, old: 0 },
        y: { type: 'integer', value: 5 },
        flag: { type: 'boolean', value: true },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(res.report.problems).toEqual([])
      expect(res.writes.find((w) => w.property === 'log')?.value).toEqual({
        type: 'list',
        item_type: 'string',
        value: ['A1', 'END', 'A2'],
      })
    }
  })

  it('R3-review #6: caps deep boolean diamond PathGuardTree without exponential blowup', () => {
    let { g, t } = makeChangeGraph(P_X)
    const cInit = addNode(g, 'condition')!
    g = updateNode(cInit.graph, cInit.nodeId, (nd) =>
      nd.kind === 'condition'
        ? {
            ...nd,
            row: {
              kind: 'compare',
              id: 'r0',
              left: { kind: 'ref', ref: pRef(P_X) },
              operator: 'gt',
              right: { kind: 'literal', valueType: 'integer', value: 0 },
            },
          }
        : nd,
    )
    g = connectPorts(g, t, 'out', cInit.nodeId, 'gate', R3_VALUES)
    let prev = cInit.nodeId
    for (let i = 0; i < 18; i += 1) {
      const ca = addNode(g, 'condition')!
      g = updateNode(ca.graph, ca.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: `ra${i}`,
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: i },
              },
            }
          : nd,
      )
      const cb = addNode(g, 'condition')!
      g = updateNode(cb.graph, cb.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: `rb${i}`,
                left: { kind: 'ref', ref: pRef(P_Y) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: i },
              },
            }
          : nd,
      )
      const join = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = join.graph
      g = connectPorts(g, prev, 'out', ca.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, prev, 'out', cb.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, ca.nodeId, 'out', join.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, cb.nodeId, 'out', join.nodeId, 'in:1', R3_VALUES)
      prev = join.nodeId
    }
    const sEnd = addNode(g, 'set')!
    g = updateNode(sEnd.graph, sEnd.nodeId, (nd) =>
      nd.kind === 'set'
        ? {
            ...nd,
            target: { doc: R3_DOC, property: P_OUT },
            value: { kind: 'literal', valueType: 'integer', value: 1 },
          }
        : nd,
    )
    g = connectPorts(g, prev, 'out', sEnd.nodeId, 'gate', R3_VALUES)

    const t0 = Date.now()
    const compiled = compileFlowWithMap(g, R3_VALUES)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(compiled.draft.rules.length).toBeGreaterThan(0)
  })

  it('R3-review #7: preserves outer C0 guard in collectPluginQueryGateGuards for NOT(OR), OR, and action-fed OR', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    const buildOuterPqGraph = (mode: 'not_or' | 'or' | 'action_or') => {
      let { g, t } = makeSchedGraph()
      const mkBoolCond = (propId: string) => {
        const c = addNode(g, 'condition', { catalog: R3_CATALOG })!
        g = updateNode(c.graph, c.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: 'r',
                  left: { kind: 'ref', ref: pRef(propId) },
                  operator: propId === P_FLAG ? 'is_true' : 'gt',
                  right:
                    propId === P_FLAG
                      ? { kind: 'empty' }
                      : { kind: 'literal', valueType: 'integer', value: 0 },
                },
              }
            : nd,
        )
        return c.nodeId
      }
      const c0 = mkBoolCond(P_FLAG)
      const c1 = mkBoolCond(P_X)
      const c2 = mkBoolCond(P_Y)
      const orG = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = orG.graph
      const pq = addNode(g, 'plugin_query', { catalog: R3_CATALOG })!
      g = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform' && nd.config.kind === 'plugin_query'
          ? {
              ...nd,
              config: {
                ...nd.config,
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
              },
            }
          : nd,
      )
      const s = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(s.graph, s.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', c0, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(g, c0, 'out', c1, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(g, c0, 'out', c2, 'gate', R3_VALUES, R3_CATALOG)
      if (mode === 'action_or') {
        const a1 = addNode(g, 'append', { catalog: R3_CATALOG })!
        g = updateNode(a1.graph, a1.nodeId, (nd) =>
          nd.kind === 'append'
            ? {
                ...nd,
                target: { doc: R3_DOC, property: P_LOG },
                value: { kind: 'literal', valueType: 'string', value: 'A1' },
              }
            : nd,
        )
        g = connectPorts(g, c1, 'out', a1.nodeId, 'gate', R3_VALUES, R3_CATALOG)
        g = connectPorts(
          g,
          a1.nodeId,
          'then',
          orG.nodeId,
          'in:0',
          R3_VALUES,
          R3_CATALOG,
        )
      } else {
        g = connectPorts(g, c1, 'out', orG.nodeId, 'in:0', R3_VALUES, R3_CATALOG)
      }
      g = connectPorts(g, c2, 'out', orG.nodeId, 'in:1', R3_VALUES, R3_CATALOG)
      if (mode === 'not_or') {
        const notG = addNode(g, 'logic_gate', { gateOp: 'not' })!
        g = notG.graph
        g = connectPorts(
          g,
          orG.nodeId,
          'out',
          notG.nodeId,
          'in:0',
          R3_VALUES,
          R3_CATALOG,
        )
        g = connectPorts(
          g,
          notG.nodeId,
          'out',
          pq.nodeId,
          'gate',
          R3_VALUES,
          R3_CATALOG,
        )
      } else {
        g = connectPorts(
          g,
          orG.nodeId,
          'out',
          pq.nodeId,
          'gate',
          R3_VALUES,
          R3_CATALOG,
        )
      }
      g = connectPorts(g, t, 'out', s.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'out',
        s.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )
      return { g, c0 }
    }

    for (const mode of ['not_or', 'or', 'action_or'] as const) {
      const { g, c0 } = buildOuterPqGraph(mode)
      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
      expect(JSON.stringify(compiled.draft.rules[0])).toContain(c0)
      const resFalse = analyzeAndRun(
        compiled.draft,
        {
          x: {
            type: 'integer',
            value: mode === 'not_or' ? -1 : 5,
            changed: true,
            old: 0,
          },
          y: { type: 'integer', value: mode === 'not_or' ? -1 : 5 },
          flag: { type: 'boolean', value: false },
          out: { type: 'integer', value: 0 },
          log: { type: 'list', item_type: 'string', value: [] },
        },
        'schedule',
      )
      expect(resFalse.writes.find((w) => w.property === 'out')).toBeUndefined()
    }
  })

  it('R3-review #8: blocks hoisting across transitive control/data chains and short-circuits OR, customCondition AND, and NOT(AND(C1, PQ -> C2))', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    {
      let { g, t } = makeChangeGraph(P_X)
      const cEq0 = addNode(g, 'condition')!
      g = updateNode(cEq0.graph, cEq0.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'eq',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const divN = addNode(g, 'math')!
      g = updateNode(divN.graph, divN.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'math',
                op: 'div',
                left: { kind: 'literal', valueType: 'integer', value: 100 },
                right: { kind: 'ref', ref: pRef(P_X) },
              },
            }
          : nd,
      )
      const cDiv = addNode(g, 'condition')!
      g = updateNode(cDiv.graph, cDiv.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: divN.nodeId },
                },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const orG = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = orG.graph
      const sOut = addNode(g, 'set')!
      g = updateNode(sOut.graph, sOut.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'literal', valueType: 'integer', value: 44 },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', cEq0.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, t, 'out', divN.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, divN.nodeId, 'then', cDiv.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, cEq0.nodeId, 'out', orG.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, cDiv.nodeId, 'out', orG.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, orG.nodeId, 'out', sOut.nodeId, 'gate', R3_VALUES)

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const resZero = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 0, changed: true, old: 1 },
        out: { type: 'integer', value: 0 },
      })
      expect(resZero.report.problems).toEqual([])
      expect(resZero.writes).toEqual([
        { property: 'out', value: { type: 'integer', value: 44 } },
      ])
    }

    {
      let { g, t } = makeSchedGraph()
      const cNe0 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(cNe0.graph, cNe0.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'neq',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const pq = addNode(g, 'plugin_query', { catalog: R3_CATALOG })!
      g = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform' && nd.config.kind === 'plugin_query'
          ? {
              ...nd,
              config: {
                ...nd.config,
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'ref', ref: pRef(P_X) }],
              },
            }
          : nd,
      )
      const cPq = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(cPq.graph, cPq.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: pq.nodeId },
                },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const andG = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = andG.graph
      const notG = addNode(g, 'logic_gate', { gateOp: 'not' })!
      g = notG.graph
      const sOut = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(sOut.graph, sOut.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'literal', valueType: 'integer', value: 55 },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', cNe0.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(g, t, 'out', pq.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'then',
        cPq.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        cNe0.nodeId,
        'out',
        andG.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        cPq.nodeId,
        'out',
        andG.nodeId,
        'in:1',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        andG.nodeId,
        'out',
        notG.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        notG.nodeId,
        'out',
        sOut.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      expect(compiled.draft.rules[0]?.actions.some((a) => a.kind === 'let')).toBe(
        false,
      )
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const cNe0 = addNode(g, 'condition')!
      g = updateNode(cNe0.graph, cNe0.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'neq',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const stepN = addNode(g, 'math')!
      g = updateNode(stepN.graph, stepN.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'math',
                op: 'add',
                left: { kind: 'ref', ref: pRef(P_X) },
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const divN = addNode(g, 'math')!
      g = updateNode(divN.graph, divN.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'math',
                op: 'div',
                left: { kind: 'literal', valueType: 'integer', value: 100 },
                right: {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: stepN.nodeId },
                },
              },
            }
          : nd,
      )
      let prev = divN.nodeId
      for (let i = 0; i < 6; i += 1) {
        const d = addNode(g, 'math')!
        g = updateNode(d.graph, d.nodeId, (nd) =>
          nd.kind === 'transform'
            ? {
                ...nd,
                config: {
                  kind: 'math',
                  op: 'add',
                  left: {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: prev },
                  },
                  right: {
                    kind: 'ref',
                    ref: { kind: 'transform_output', nodeId: prev },
                  },
                },
              }
            : nd,
        )
        prev = d.nodeId
      }
      const sOut = addNode(g, 'set')!
      g = updateNode(sOut.graph, sOut.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: {
                kind: 'ref',
                ref: { kind: 'transform_output', nodeId: prev },
              },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', cNe0.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, cNe0.nodeId, 'out', stepN.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, stepN.nodeId, 'then', divN.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, t, 'out', sOut.nodeId, 'gate', R3_VALUES)
      const compiled = compileFlowWithMap(g, R3_VALUES)
      expect(
        compiled.draft.rules[0]?.actions.some(
          (a) => a.kind === 'let' && a.value.includes('100 /'),
        ),
      ).toBe(false)
    }
  })

  it('R3-review #9, #10, #11, #12, #13, #14, #16: covers lambda scoping/raw expr/trace plan, flatten parens, balanced maps & comments, hydrator ternary/::/in, synthetic vs 2D lists, sibling diagnostics, XML surrogates, backticks, and extraActiveIds', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    {
      let { g, t } = makeSchedGraph()
      const callOther = addNode(g, 'call', { catalog: R3_CATALOG })!
      g = updateNode(callOther.graph, callOther.nodeId, (nd) =>
        nd.kind === 'call'
          ? {
              ...nd,
              pluginInstallationId: R3_PLUGIN,
              functionName: 'do_cmd',
              as: 'item',
              args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
            }
          : nd,
      )
      const mapN = addNode(g, 'map_list', { catalog: R3_CATALOG })!
      g = updateNode(mapN.graph, mapN.nodeId, (nd) =>
        nd.kind === 'map_list'
          ? {
              ...nd,
              itemName: 'item',
              list: { kind: 'ref', ref: pRef(P_NUMS) },
            }
          : nd,
      )
      const mapEnd = findLoopEndNode(g, mapN.nodeId)!
      g = updateNode(g, mapEnd.id, (nd) =>
        nd.kind === 'loop_end'
          ? {
              ...nd,
              result: {
                kind: 'ref',
                ref: { kind: 'item_field', item: 'item', loopId: mapN.nodeId },
              },
            }
          : nd,
      )
      const sNums = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(sNums.graph, sNums.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_NUMS },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(
        g,
        t,
        'out',
        callOther.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(g, t, 'out', mapN.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        mapN.nodeId,
        'then',
        sNums.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        mapN.nodeId,
        'out',
        sNums.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )
      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      expect(JSON.stringify(compiled.draft.rules[0])).toContain('.map(|item|')

      const gUpstream = connectPorts(
        g,
        callOther.nodeId,
        'then',
        mapN.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      const compiledUp = compileFlowWithMap(gUpstream, R3_VALUES, R3_CATALOG)
      expect(JSON.stringify(compiledUp.draft.rules[0])).toContain(
        '.map(|item_2|',
      )
      const storedMap = compiledUp.draft.flow?.nodes.find(
        (n) => n.id === mapN.nodeId,
      )
      const tracePlan = storedMap?.data?.trace_plan as
        | { item?: string }
        | undefined
      expect(tracePlan?.item).toBe('item_2')
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const outer = addNode(g, 'map_list')!
      g = updateNode(outer.graph, outer.nodeId, (nd) =>
        nd.kind === 'map_list'
          ? {
              ...nd,
              itemName: 'row',
              list: { kind: 'ref', ref: pRef(P_MAT) },
            }
          : nd,
      )
      const fr = addNode(g, 'filter_rows', { parentLoopId: outer.nodeId })!
      g = updateNode(fr.graph, fr.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'filter_rows',
                source: { kind: 'item_field', item: 'row', loopId: outer.nodeId },
                itemName: 'row',
                predicate: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'expr',
                      id: 'e1',
                      xml: '<expression v="1">row &gt; 5</expression>',
                    },
                  ],
                },
              },
            }
          : nd,
      )
      const outerEnd = findLoopEndNode(g, outer.nodeId)!
      g = connectPorts(g, fr.nodeId, 'out', outerEnd.id, 'result', R3_VALUES)
      const sMat = addNode(g, 'set')!
      g = updateNode(sMat.graph, sMat.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_MAT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', outer.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, outer.nodeId, 'then', sMat.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, outer.nodeId, 'out', sMat.nodeId, 'value', R3_VALUES)
      const compiled = compileFlowWithMap(g, R3_VALUES)
      expect(
        compiled.compileProblems.some((p) =>
          p.message.includes('collides with an outer binding'),
        ),
      ).toBe(true)
    }

    expect(
      flattenConditionExprToXml({
        op: 'and',
        node_id: 'n_and',
        label: 'AND',
        items: [
          '<expression v="1">a == 1 || b == 2</expression>',
          '<expression v="1">c == 3</expression>',
        ],
      }),
    ).toBe('<expression v="1">(a == 1 || b == 2) &amp;&amp; c == 3</expression>')

    {
      const gEmpty = createEmptyFlowGraph('h6_wrap', 'rules')
      const mathXml = compileSlotToXml(
        {
          kind: 'conditional',
          condition: {
            combinator: 'and',
            rows: [
              {
                kind: 'compare',
                id: 'r1',
                left: {
                  kind: 'expr',
                  xml: '<expression v="1">#{ a: 1 }.len() + 1</expression>',
                },
                operator: 'eq',
                right: {
                  kind: 'expr',
                  xml: '<expression v="1">#{ b: 2 }.len() + 1</expression>',
                },
              },
              {
                kind: 'expr',
                id: 'r2',
                xml: '<expression v="1">x == 1 // trailing note</expression>',
              },
            ],
          },
          whenTrue: { kind: 'literal', valueType: 'integer', value: 1 },
          whenFalse: { kind: 'literal', valueType: 'integer', value: 0 },
        },
        gEmpty,
        null,
        R3_VALUES,
      )
      expect(mathXml).toContain('(#{ a: 1 }.len() + 1) == (#{ b: 2 }.len() + 1)')
      expect(mathXml).toContain('(x == 1 // trailing note\n)')
    }

    {
      const hydrated = hydrateFlowGraph(
        {
          id: 'r3_h8_review',
          name: 'H8 review',
          enabled: true,
          rules: [
            {
              on: `<expression v="1"><value doc="${R3_DOC}" property="${P_X}"/>.changed</expression>`,
              if: [],
              actions: [
                {
                  kind: 'let',
                  as: '_n1',
                  value: '<expression v="1">1 + 2</expression>',
                },
                {
                  kind: 'let',
                  as: '_n2',
                  value: '<expression v="1">"a" in ["a"]</expression>',
                },
                {
                  kind: 'set',
                  target: { doc: R3_DOC, property: P_OUT },
                  value:
                    '<expression v="1">true ? _n1 : foo::_n1 + (!_n2 ? 1 : 0)</expression>',
                },
              ],
            },
          ],
        },
        R3_VALUES,
      )
      const recompiled = compileFlowToRules(hydrated, R3_VALUES)
      const setAct = recompiled.rules[0]?.actions.find((a) => a.kind === 'set')
      expect(setAct?.kind).toBe('set')
      if (setAct?.kind === 'set') {
        expect(setAct.value).toContain('true ? (1 + 2) : foo::_n1')
        expect(setAct.value).toContain('!(&quot;a&quot; in [&quot;a&quot;])')
      }
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const vs1 = addNode(g, 'value_source')!
      g = updateNode(vs1.graph, vs1.nodeId, (nd) =>
        nd.kind === 'value_source'
          ? {
              ...nd,
              value: {
                kind: 'list',
                items: [
                  { kind: 'literal', valueType: 'integer', value: 1 },
                  { kind: 'literal', valueType: 'integer', value: 2 },
                ],
              },
            }
          : nd,
      )
      const vs2 = addNode(g, 'value_source')!
      g = updateNode(vs2.graph, vs2.nodeId, (nd) =>
        nd.kind === 'value_source'
          ? {
              ...nd,
              value: { kind: 'literal', valueType: 'integer', value: 3 },
            }
          : nd,
      )
      const sNums = addNode(g, 'set')!
      g = updateNode(sNums.graph, sNums.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_NUMS },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', sNums.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, vs1.nodeId, 'out', sNums.nodeId, 'value', R3_VALUES)
      g = connectPorts(g, vs2.nodeId, 'out', sNums.nodeId, 'value', R3_VALUES)
      const compiled = compileFlowWithMap(g, R3_VALUES)
      const res = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 1, changed: true, old: 0 },
        nums: { type: 'list', item_type: 'integer', value: [] },
      })
      expect(res.report.problems).toEqual([])
      expect(res.writes).toEqual([
        {
          property: 'nums',
          value: { type: 'list', item_type: 'integer', value: [1, 2, 3] },
        },
      ])

      const heteroType = resolveSlotValueType(
        {
          kind: 'list',
          items: [
            {
              kind: 'list',
              items: [
                { kind: 'literal', valueType: 'integer', value: 1 },
                { kind: 'literal', valueType: 'integer', value: 2 },
              ],
            },
            {
              kind: 'list',
              items: [{ kind: 'literal', valueType: 'string', value: 'a' }],
            },
          ],
        },
        g,
        R3_VALUES,
      )
      expect(heteroType).toEqual({
        type: 'list',
        item: { type: 'list', item: { type: 'any' } },
      })
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const cond = addNode(g, 'condition')!
      g = updateNode(cond.graph, cond.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const vsValid = addNode(g, 'value_source')!
      g = updateNode(vsValid.graph, vsValid.nodeId, (nd) =>
        nd.kind === 'value_source'
          ? { ...nd, value: { kind: 'literal', valueType: 'integer', value: 9 } }
          : nd,
      )
      const setValid = addNode(g, 'set')!
      g = updateNode(setValid.graph, setValid.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      const setBroken = addNode(g, 'set')!
      g = updateNode(setBroken.graph, setBroken.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT2 },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', cond.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, cond.nodeId, 'out', setValid.nodeId, 'gate', R3_VALUES)
      g = connectPorts(
        g,
        vsValid.nodeId,
        'out',
        setValid.nodeId,
        'value',
        R3_VALUES,
      )
      g = connectPorts(
        g,
        cond.nodeId,
        'out',
        setBroken.nodeId,
        'gate',
        R3_VALUES,
      )

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const rawWasm = analyzeAndRun(compiled.draft, {}).report.problems
      const norm = normalizeFlowRuleProblems(compiled.draft, rawWasm)
      const mapped = mapProblemsToNodes(
        g,
        norm,
        compiled.ruleNodeMap,
        compiled.functionNodeMap,
      )
      expect(mapped.byNode[vsValid.nodeId] ?? []).toEqual([])
      expect(mapped.byNode[setValid.nodeId] ?? []).toEqual([])
      expect((mapped.byNode[setBroken.nodeId] ?? []).length).toBeGreaterThan(0)
    }

    {
      const gEmpty = createEmptyFlowGraph('xml_surrogates', 'rules')
      const makeImportCtx = () => ({
        ruleIndex: 0,
        allocId: () => 'n99',
        legacyIdMap: new Map<string, string>(),
        conditions: [],
        logicGates: [],
        transforms: [] as TransformNode[],
        transformByKey: new Map<string, string>(),
        callAliases: new Set<string>(),
        itemName: 'item',
      })
      const decoded = decompileSlotXml(
        '<expression v="1">"&#xD800;&#xDFFF;&#0;ok"</expression>',
        makeImportCtx(),
      )
      expect(decoded).toEqual({
        kind: 'literal',
        valueType: 'string',
        value: '&#xD800;&#xDFFF;&#0;ok',
      })
      const condSlot = decompileSlotXml(
        '<expression v="1">if x == `a\\` { `b``c${1 + 2}` } else { `d` }</expression>',
        makeImportCtx(),
      )
      expect(condSlot.kind).toBe('conditional')

      let { g, t } = makeChangeGraph(P_X)
      const a1 = addNode(g, 'append')!
      g = updateNode(a1.graph, a1.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A1' },
            }
          : nd,
      )
      const a2 = addNode(g, 'append')!
      g = updateNode(a2.graph, a2.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A2' },
            }
          : nd,
      )
      const orG = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = orG.graph
      const a3 = addNode(g, 'append')!
      g = updateNode(a3.graph, a3.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'A3' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', a1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, t, 'out', a2.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, a1.nodeId, 'then', orG.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, a2.nodeId, 'then', orG.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, orG.nodeId, 'out', a3.nodeId, 'gate', R3_VALUES)
      const compiledOr = compileFlowWithMap(g, R3_VALUES)
      expect(compiledOr.ruleNodeMap[0]?.extraActiveIds).toContain(orG.nodeId)
      expect(compileSlotInner({ kind: 'clear' }, { graph: gEmpty, visited: new Set() })).toBe('()')
    }
  })

  it('R3-delta #1: split customCondition AND stages never share guardEntries (top-level and inlined single-use branch)', () => {
    const buildSplitCustomAndGraph = (wrapInSingleUseBranch: boolean) => {
      let { g, t } = makeChangeGraph(P_X)
      const mkCmp = (
        propId: string,
        op: 'eq' | 'gt',
        val: number | string,
      ) => {
        const c = addNode(g, 'condition')!
        g = updateNode(c.graph, c.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: 'r',
                  left: { kind: 'ref', ref: pRef(propId) },
                  operator: op,
                  right: {
                    kind: 'literal',
                    valueType: typeof val === 'string' ? 'string' : 'integer',
                    value: val,
                  },
                },
              }
            : nd,
        )
        return c.nodeId
      }
      const mkFlag = (propId: string) => {
        const c = addNode(g, 'condition')!
        g = updateNode(c.graph, c.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: 'r',
                  left: { kind: 'ref', ref: pRef(propId) },
                  operator: 'is_true',
                  right: { kind: 'empty' },
                },
              }
            : nd,
        )
        return c.nodeId
      }
      const cA = mkCmp(P_X, 'eq', 1)
      const c1 = mkFlag(P_FLAG)
      const cB = mkCmp(P_X, 'eq', 2)
      const or1 = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = or1.graph

      const cC = mkCmp(P_Y, 'eq', 10)
      const c3 = mkFlag(P_FLAG2)
      const cD = mkCmp(P_Y, 'eq', 20)
      const or2 = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = or2.graph

      const divN = addNode(g, 'math')!
      g = updateNode(divN.graph, divN.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'math',
                op: 'div',
                left: { kind: 'literal', valueType: 'integer', value: 100 },
                right: { kind: 'ref', ref: pRef(P_OUT) },
              },
            }
          : nd,
      )
      const c5 = addNode(g, 'condition')!
      g = updateNode(c5.graph, c5.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r5',
                left: {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: divN.nodeId },
                },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 5 },
              },
            }
          : nd,
      )
      const andG = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = andG.graph
      const appEnd = addNode(g, 'append')!
      g = updateNode(appEnd.graph, appEnd.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'HIT' },
            }
          : nd,
      )

      let entryFrom = t
      let entryPort = 'out'
      if (wrapInSingleUseBranch) {
        const cOuter = mkCmp(P_X, 'gt', 0)
        const aPre = addNode(g, 'append')!
        g = updateNode(aPre.graph, aPre.nodeId, (nd) =>
          nd.kind === 'append'
            ? {
                ...nd,
                target: { doc: R3_DOC, property: P_LOG },
                value: { kind: 'literal', valueType: 'string', value: 'PRE' },
              }
            : nd,
        )
        const cDead = mkCmp(P_Y, 'gt', 99999)
        const orMerge = addNode(g, 'logic_gate', { gateOp: 'or' })!
        g = orMerge.graph
        g = connectPorts(g, t, 'out', cOuter, 'gate', R3_VALUES)
        g = connectPorts(g, cOuter, 'out', aPre.nodeId, 'gate', R3_VALUES)
        g = connectPorts(g, aPre.nodeId, 'then', orMerge.nodeId, 'in:0', R3_VALUES)
        g = connectPorts(g, t, 'out', cDead, 'gate', R3_VALUES)
        g = connectPorts(g, cDead, 'out', orMerge.nodeId, 'in:1', R3_VALUES)
        entryFrom = orMerge.nodeId
        entryPort = 'out'
      }

      g = connectPorts(g, entryFrom, entryPort, cA, 'gate', R3_VALUES)
      g = connectPorts(g, entryFrom, entryPort, c1, 'gate', R3_VALUES)
      g = connectPorts(g, c1, 'else', cB, 'gate', R3_VALUES)
      g = connectPorts(g, cA, 'out', or1.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, cB, 'out', or1.nodeId, 'in:1', R3_VALUES)

      g = connectPorts(g, entryFrom, entryPort, cC, 'gate', R3_VALUES)
      g = connectPorts(g, entryFrom, entryPort, c3, 'gate', R3_VALUES)
      g = connectPorts(g, c3, 'else', cD, 'gate', R3_VALUES)
      g = connectPorts(g, cC, 'out', or2.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, cD, 'out', or2.nodeId, 'in:1', R3_VALUES)

      g = connectPorts(g, entryFrom, entryPort, divN.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, divN.nodeId, 'then', c5.nodeId, 'gate', R3_VALUES)

      g = connectPorts(g, or1.nodeId, 'out', andG.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, or2.nodeId, 'out', andG.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, c5.nodeId, 'out', andG.nodeId, 'in:2', R3_VALUES)
      g = connectPorts(g, andG.nodeId, 'out', appEnd.nodeId, 'gate', R3_VALUES)
      return g
    }

    for (const wrapped of [false, true]) {
      const g = buildSplitCustomAndGraph(wrapped)
      const compiled = compileFlowWithMap(g, R3_VALUES)
      const or2False = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 1, changed: true, old: 0 },
        y: { type: 'integer', value: 99 },
        flag: { type: 'boolean', value: true },
        flag2: { type: 'boolean', value: true },
        out: { type: 'integer', value: 10 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(or2False.report.problems).toEqual([])
      const logFalse =
        (or2False.writes.find((w) => w.property === 'log')?.value as {
          value?: string[]
        })?.value ?? []
      expect(logFalse).not.toContain('HIT')

      const allTrue = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 1, changed: true, old: 0 },
        y: { type: 'integer', value: 10 },
        flag: { type: 'boolean', value: true },
        flag2: { type: 'boolean', value: true },
        out: { type: 'integer', value: 10 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(allTrue.report.problems).toEqual([])
      const logTrue =
        (allTrue.writes.find((w) => w.property === 'log')?.value as {
          value?: string[]
        })?.value ?? []
      expect(logTrue).toContain('HIT')

      const shortCircuitZero = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 99, changed: true, old: 0 },
        y: { type: 'integer', value: 10 },
        flag: { type: 'boolean', value: true },
        flag2: { type: 'boolean', value: true },
        out: { type: 'integer', value: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(shortCircuitZero.report.problems).toEqual([])
      const logZero =
        (shortCircuitZero.writes.find((w) => w.property === 'log')?.value as {
          value?: string[]
        })?.value ?? []
      expect(logZero).not.toContain('HIT')
    }
  })

  it('R3-delta #2 & #3: avoids exponential blowup on alternating OR/AND diamond (depth 17) and OR-diamond PQ (depth 20)', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    {
      let { g, t } = makeChangeGraph(P_X)
      let prev = t
      let prevPort = 'out'
      for (let i = 0; i < 17; i += 1) {
        const ca = addNode(g, 'condition')!
        g = updateNode(ca.graph, ca.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: `a${i}`,
                  left: { kind: 'ref', ref: pRef(P_X) },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: i },
                },
              }
            : nd,
        )
        const cb = addNode(g, 'condition')!
        g = updateNode(cb.graph, cb.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: `b${i}`,
                  left: { kind: 'ref', ref: pRef(P_Y) },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: i },
                },
              }
            : nd,
        )
        const join = addNode(g, 'logic_gate', {
          gateOp: i % 2 === 0 ? 'or' : 'and',
        })!
        g = join.graph
        g = connectPorts(g, prev, prevPort, ca.nodeId, 'gate', R3_VALUES)
        g = connectPorts(g, prev, prevPort, cb.nodeId, 'gate', R3_VALUES)
        g = connectPorts(g, ca.nodeId, 'out', join.nodeId, 'in:0', R3_VALUES)
        g = connectPorts(g, cb.nodeId, 'out', join.nodeId, 'in:1', R3_VALUES)
        prev = join.nodeId
        prevPort = 'out'
      }
      const sEnd = addNode(g, 'set')!
      g = updateNode(sEnd.graph, sEnd.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'literal', valueType: 'integer', value: 1 },
            }
          : nd,
      )
      g = connectPorts(g, prev, prevPort, sEnd.nodeId, 'gate', R3_VALUES)

      const t0 = Date.now()
      compileFlowWithMap(g, R3_VALUES)
      expect(Date.now() - t0).toBeLessThan(1000)
    }

    {
      let { g, t } = makeSchedGraph()
      let prev = t
      for (let i = 0; i < 20; i += 1) {
        const ca = addNode(g, 'condition', { catalog: R3_CATALOG })!
        g = updateNode(ca.graph, ca.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: `oa${i}`,
                  left: { kind: 'ref', ref: pRef(P_X) },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: i },
                },
              }
            : nd,
        )
        const cb = addNode(g, 'condition', { catalog: R3_CATALOG })!
        g = updateNode(cb.graph, cb.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: `ob${i}`,
                  left: { kind: 'ref', ref: pRef(P_Y) },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: i },
                },
              }
            : nd,
        )
        const orG = addNode(g, 'logic_gate', { gateOp: 'or' })!
        g = orG.graph
        g = connectPorts(g, prev, 'out', ca.nodeId, 'gate', R3_VALUES, R3_CATALOG)
        g = connectPorts(g, prev, 'out', cb.nodeId, 'gate', R3_VALUES, R3_CATALOG)
        g = connectPorts(
          g,
          ca.nodeId,
          'out',
          orG.nodeId,
          'in:0',
          R3_VALUES,
          R3_CATALOG,
        )
        g = connectPorts(
          g,
          cb.nodeId,
          'out',
          orG.nodeId,
          'in:1',
          R3_VALUES,
          R3_CATALOG,
        )
        prev = orG.nodeId
      }
      const pq = addNode(g, 'plugin_query', { catalog: R3_CATALOG })!
      g = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform' && nd.config.kind === 'plugin_query'
          ? {
              ...nd,
              config: {
                ...nd.config,
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
              },
            }
          : nd,
      )
      const sEnd = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(sEnd.graph, sEnd.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, prev, 'out', pq.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'then',
        sEnd.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        pq.nodeId,
        'out',
        sEnd.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )

      const t0 = Date.now()
      compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      expect(Date.now() - t0).toBeLessThan(1000)
    }
  })

  it('R3-delta #4, #5, #6, #7 & nits: propagates consumer Call.as into data-only lambdas, rejects side-exit domAnchor lifting, detects Call/PQ interference, prevents OR PQ double-eval, and wraps trailing line comments in flattenConditionExprToXml', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    {
      let { g, t } = makeSchedGraph()
      const callN = addNode(g, 'call', { catalog: R3_CATALOG })!
      g = updateNode(callN.graph, callN.nodeId, (nd) =>
        nd.kind === 'call'
          ? {
              ...nd,
              pluginInstallationId: R3_PLUGIN,
              functionName: 'do_cmd',
              as: 'row',
              args: [{ kind: 'literal', valueType: 'integer', value: 5 }],
            }
          : nd,
      )
      const fr = addNode(g, 'filter_rows', { catalog: R3_CATALOG })!
      g = updateNode(fr.graph, fr.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'filter_rows',
                source: pRef(P_NUMS),
                itemName: 'row',
                predicate: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'compare',
                      id: 'r1',
                      left: {
                        kind: 'ref',
                        ref: { kind: 'item_field', item: 'row' },
                      },
                      operator: 'gt',
                      right: {
                        kind: 'ref',
                        ref: { kind: 'call_result', alias: 'row' },
                      },
                    },
                  ],
                },
              },
            }
          : nd,
      )
      const setA = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(setA.graph, setA.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_NUMS },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', callN.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        callN.nodeId,
        'then',
        setA.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        fr.nodeId,
        'out',
        setA.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )
      g = {
        ...g,
        edges: g.edges.filter(
          (e) =>
            !(
              e.kind === 'bool' &&
              e.fromNodeId === fr.nodeId &&
              e.toNodeId === setA.nodeId
            ),
        ),
      }
      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      const setAct = compiled.draft.rules[0]?.actions.find(
        (a) => a.kind === 'set',
      )
      expect(setAct?.kind).toBe('set')
      if (setAct?.kind === 'set') {
        expect(setAct.value).toContain('.filter(|row_2| row_2 &gt; row)')
      }
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
    }

    {
      let { g, t } = makeChangeGraph(P_X)
      const c1 = addNode(g, 'condition')!
      g = updateNode(c1.graph, c1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const mkApp = (tag: string) => {
        const a = addNode(g, 'append')!
        g = updateNode(a.graph, a.nodeId, (nd) =>
          nd.kind === 'append'
            ? {
                ...nd,
                target: { doc: R3_DOC, property: P_LOG },
                value: { kind: 'literal', valueType: 'string', value: tag },
              }
            : nd,
        )
        return a.nodeId
      }
      const a1 = mkApp('A1')
      const or1 = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = or1.graph
      const endA = mkApp('END')
      const a2 = mkApp('A2')

      g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES)
      g = connectPorts(g, c1.nodeId, 'out', a1, 'gate', R3_VALUES)
      g = connectPorts(g, a1, 'then', or1.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, c1.nodeId, 'else', or1.nodeId, 'in:1', R3_VALUES)
      g = connectPorts(g, or1.nodeId, 'out', endA, 'gate', R3_VALUES)
      g = connectPorts(g, endA, 'then', a2, 'gate', R3_VALUES)
      g = connectPorts(g, a1, 'then', a2, 'gate', R3_VALUES)

      const compiled = compileFlowWithMap(g, R3_VALUES)
      const resTrue = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: 5, changed: true, old: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(resTrue.report.problems).toEqual([])
      expect(resTrue.writes.find((w) => w.property === 'log')?.value).toEqual({
        type: 'list',
        item_type: 'string',
        value: ['A1', 'END', 'A2'],
      })

      const resFalse = analyzeAndRun(compiled.draft, {
        x: { type: 'integer', value: -5, changed: true, old: 0 },
        log: { type: 'list', item_type: 'string', value: [] },
      })
      expect(resFalse.writes.find((w) => w.property === 'log')?.value).toEqual({
        type: 'list',
        item_type: 'string',
        value: ['END', 'A2'],
      })
    }

    {
      let { g, t } = makeSchedGraph()
      const pq = addNode(g, 'plugin_query', { catalog: R3_CATALOG })!
      g = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform' && nd.config.kind === 'plugin_query'
          ? {
              ...nd,
              config: {
                ...nd.config,
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 1 }],
              },
            }
          : nd,
      )
      const c1 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c1.graph, c1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: pq.nodeId },
                },
                operator: 'eq',
                right: { kind: 'literal', valueType: 'integer', value: 1 },
              },
            }
          : nd,
      )
      const callClose = addNode(g, 'call', { catalog: R3_CATALOG })!
      g = updateNode(callClose.graph, callClose.nodeId, (nd) =>
        nd.kind === 'call'
          ? {
              ...nd,
              pluginInstallationId: R3_PLUGIN,
              functionName: 'do_cmd',
              as: '',
              args: [{ kind: 'literal', valueType: 'integer', value: 2 }],
            }
          : nd,
      )
      const c2 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c2.graph, c2.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: { kind: 'ref', ref: pRef(P_Y) },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const or1 = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = or1.graph
      const endA = addNode(g, 'append', { catalog: R3_CATALOG })!
      g = updateNode(endA.graph, endA.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'END' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', pq.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'then',
        c1.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        c1.nodeId,
        'out',
        callClose.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        callClose.nodeId,
        'then',
        or1.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(g, t, 'out', c2.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        c2.nodeId,
        'out',
        or1.nodeId,
        'in:1',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        or1.nodeId,
        'out',
        endA.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )

      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
      const fullJson = JSON.stringify({
        rules: compiled.draft.rules,
        functions: compiled.draft.functions,
      })
      expect(fullJson.match(/fetch_num/g)?.length).toBe(1)
      expect(compiled.draft.rules[0]?.actions.length).toBeGreaterThanOrEqual(2)
      const c1Branch = compiled.draft.rules[0]?.actions.find(
        (a) => a.kind === 'if' && a.trace?.node_id === c1.nodeId,
      )
      expect(c1Branch?.kind).toBe('if')
      if (c1Branch?.kind === 'if') {
        expect(c1Branch.actions.some((a) => a.kind === 'call')).toBe(true)
        expect(
          c1Branch.actions.some(
            (a) => a.kind === 'invoke' || a.kind === 'append',
          ),
        ).toBe(true)
      }
    }

    {
      let { g, t } = makeSchedGraph()
      const c1 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c1.graph, c1.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r1',
                left: { kind: 'ref', ref: pRef(P_X) },
                operator: 'eq',
                right: { kind: 'literal', valueType: 'integer', value: 0 },
              },
            }
          : nd,
      )
      const pq = addNode(g, 'plugin_query', { catalog: R3_CATALOG })!
      g = updateNode(pq.graph, pq.nodeId, (nd) =>
        nd.kind === 'transform' && nd.config.kind === 'plugin_query'
          ? {
              ...nd,
              config: {
                ...nd.config,
                pluginInstallationId: R3_PLUGIN,
                functionName: 'fetch_num',
                args: [{ kind: 'literal', valueType: 'integer', value: 3 }],
              },
            }
          : nd,
      )
      const c2 = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(c2.graph, c2.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: pq.nodeId },
                },
                operator: 'gt',
                right: { kind: 'literal', valueType: 'integer', value: 5 },
              },
            }
          : nd,
      )
      const orG = addNode(g, 'logic_gate', { gateOp: 'or' })!
      g = orG.graph
      const sZ = addNode(g, 'set', { catalog: R3_CATALOG })!
      g = updateNode(sZ.graph, sZ.nodeId, (nd) =>
        nd.kind === 'set'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_OUT },
              value: { kind: 'empty' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', c1.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(g, t, 'out', pq.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        pq.nodeId,
        'then',
        c2.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        c1.nodeId,
        'out',
        orG.nodeId,
        'in:0',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        c2.nodeId,
        'out',
        orG.nodeId,
        'in:1',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        orG.nodeId,
        'out',
        sZ.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = connectPorts(
        g,
        pq.nodeId,
        'out',
        sZ.nodeId,
        'value',
        R3_VALUES,
        R3_CATALOG,
      )
      g = {
        ...g,
        edges: g.edges.filter(
          (e) =>
            !(
              e.kind === 'bool' &&
              e.fromNodeId === pq.nodeId &&
              e.toNodeId === sZ.nodeId
            ),
        ),
      }
      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
      const ruleJson = JSON.stringify(compiled.draft.rules[0])
      expect(ruleJson.match(/fetch_num/g)?.length).toBe(1)
    }

    expect(
      flattenConditionExprToXml({
        op: 'not',
        node_id: 'n_not',
        label: 'NOT',
        item: '<expression v="1">a == 1 // trailing</expression>',
      }),
    ).toBe('<expression v="1">!(a == 1 // trailing\n)</expression>')
    expect(
      flattenConditionExprToXml({
        op: 'and',
        node_id: 'n_and',
        label: 'AND',
        items: [
          '<expression v="1">a == 1 // note</expression>',
          '<expression v="1">b == 2</expression>',
        ],
      }),
    ).toBe('<expression v="1">(a == 1 // note\n) &amp;&amp; b == 2</expression>')
  })

  it('R3-delta2 #1 & #2: preserves Pass-1 compileProblems for empty extracted entries on Pass-2 recompile and avoids Call.as shadowing in pure gate guards', () => {
    setPluginCatalog(JSON.stringify(R3_CATALOG))
    {
      let { g, t } = makeChangeGraph(P_X)
      const mkC = (prop: string, i: number) => {
        const c = addNode(g, 'condition')!
        g = updateNode(c.graph, c.nodeId, (nd) =>
          nd.kind === 'condition'
            ? {
                ...nd,
                row: {
                  kind: 'compare',
                  id: `dc${i}`,
                  left: { kind: 'ref', ref: pRef(prop) },
                  operator: 'gt',
                  right: { kind: 'literal', valueType: 'integer', value: i },
                },
              }
            : nd,
        )
        return c.nodeId
      }
      let prevA = mkC(P_X, 0)
      let prevB = mkC(P_Y, 0)
      g = connectPorts(g, t, 'out', prevA, 'gate', R3_VALUES)
      g = connectPorts(g, t, 'out', prevB, 'gate', R3_VALUES)
      for (let i = 1; i <= 10; i += 1) {
        const g1 = addNode(g, 'logic_gate', {
          gateOp: i % 2 === 0 ? 'or' : 'and',
        })!
        g = g1.graph
        const g2 = addNode(g, 'logic_gate', {
          gateOp: i % 2 === 0 ? 'and' : 'or',
        })!
        g = g2.graph
        g = connectPorts(g, prevA, 'out', g1.nodeId, 'in:0', R3_VALUES)
        g = connectPorts(g, prevB, 'out', g1.nodeId, 'in:1', R3_VALUES)
        g = connectPorts(g, prevA, 'out', g2.nodeId, 'in:0', R3_VALUES)
        g = connectPorts(g, prevB, 'out', g2.nodeId, 'in:1', R3_VALUES)
        prevA = g1.nodeId
        prevB = g2.nodeId
      }
      const endGate = addNode(g, 'logic_gate', { gateOp: 'and' })!
      g = endGate.graph
      g = connectPorts(g, prevA, 'out', endGate.nodeId, 'in:0', R3_VALUES)
      g = connectPorts(g, prevB, 'out', endGate.nodeId, 'in:1', R3_VALUES)

      const cSide = mkC(P_X, 99)
      const mNode = addNode(g, 'append')!
      g = updateNode(mNode.graph, mNode.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'M' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', cSide, 'gate', R3_VALUES)
      g = connectPorts(g, cSide, 'out', mNode.nodeId, 'gate', R3_VALUES)
      g = connectPorts(
        g,
        endGate.nodeId,
        'out',
        mNode.nodeId,
        'gate',
        R3_VALUES,
      )

      const compiled = compileFlowWithMap(g, R3_VALUES)
      expect(
        compiled.compileProblems.some((p) =>
          p.message.includes('Condition logic exceeds maximum complexity'),
        ),
      ).toBe(true)
    }

    {
      let { g, t } = makeSchedGraph()
      const callN = addNode(g, 'call', { catalog: R3_CATALOG })!
      g = updateNode(callN.graph, callN.nodeId, (nd) =>
        nd.kind === 'call'
          ? {
              ...nd,
              pluginInstallationId: R3_PLUGIN,
              functionName: 'do_cmd',
              as: 'row',
              args: [{ kind: 'literal', valueType: 'integer', value: 5 }],
            }
          : nd,
      )
      const fr = addNode(g, 'filter_rows', { catalog: R3_CATALOG })!
      g = updateNode(fr.graph, fr.nodeId, (nd) =>
        nd.kind === 'transform'
          ? {
              ...nd,
              config: {
                kind: 'filter_rows',
                source: pRef(P_NUMS),
                itemName: 'row',
                predicate: {
                  combinator: 'and',
                  rows: [
                    {
                      kind: 'compare',
                      id: 'r1',
                      left: {
                        kind: 'ref',
                        ref: { kind: 'item_field', item: 'row' },
                      },
                      operator: 'gt',
                      right: {
                        kind: 'ref',
                        ref: { kind: 'call_result', alias: 'row' },
                      },
                    },
                  ],
                },
              },
            }
          : nd,
      )
      const pureCond = addNode(g, 'condition', { catalog: R3_CATALOG })!
      g = updateNode(pureCond.graph, pureCond.nodeId, (nd) =>
        nd.kind === 'condition'
          ? {
              ...nd,
              row: {
                kind: 'compare',
                id: 'r2',
                left: {
                  kind: 'ref',
                  ref: { kind: 'transform_output', nodeId: fr.nodeId },
                },
                operator: 'is_set',
                right: { kind: 'empty' },
              },
            }
          : nd,
      )
      const appPass = addNode(g, 'append', { catalog: R3_CATALOG })!
      g = updateNode(appPass.graph, appPass.nodeId, (nd) =>
        nd.kind === 'append'
          ? {
              ...nd,
              target: { doc: R3_DOC, property: P_LOG },
              value: { kind: 'literal', valueType: 'string', value: 'PASSED' },
            }
          : nd,
      )
      g = connectPorts(g, t, 'out', callN.nodeId, 'gate', R3_VALUES, R3_CATALOG)
      g = connectPorts(
        g,
        callN.nodeId,
        'then',
        appPass.nodeId,
        'gate',
        R3_VALUES,
        R3_CATALOG,
      )
      g = {
        ...g,
        edges: [
          ...g.edges,
          {
            id: 'e_pure_gate',
            kind: 'bool',
            fromNodeId: pureCond.nodeId,
            fromPortId: 'out',
            toNodeId: appPass.nodeId,
            toPortId: 'gate',
          },
        ],
      }

      const compiled = compileFlowWithMap(g, R3_VALUES, R3_CATALOG)
      const ruleJson = JSON.stringify(compiled.draft.rules[0])
      expect(ruleJson).toContain('.filter(|row_2| row_2 &gt; row)')
      const { report } = analyzeAndRun(compiled.draft, {}, 'schedule')
      expect(report.problems).toEqual([])
    }
  })
})
