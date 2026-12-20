import { describe, expect, it } from 'vitest'
import type { ExpressionValues } from './expressionValues'
import { computeTidyPositions } from './flowAutoLayout'
import { compileFlowWithMap } from './flowCompile'
import { compileSlotInner, compileSlotToXml } from './flowCompileCodec'
import { decompileHeader } from './flowDecompileCodec'
import { removeNode } from './flowGraphMutations'
import { hydrateFlowGraph } from './flowLegacyHydrator'
import {
  deserializeFlowGraph,
  migrateLegacyCausality,
} from './flowSerialization'
import { decompileSlotXml } from './flowSlotDecoder'
import {
  loopItemFieldOutputs,
  mapInputFieldOutputs,
  transformFieldOutputs,
} from './flowTypeResolver'
import type { FlowGraph, MapListNode, TransformNode } from './flowTypes'
import {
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
