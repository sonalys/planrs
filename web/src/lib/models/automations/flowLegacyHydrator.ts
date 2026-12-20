import type { ExpressionValues } from './expressionValues'
import {
  type ConditionExpr,
  flattenConditionExprToXml,
  isConditionExprNode,
  normalizeConcurrencyPolicy,
  type PluginCatalog,
} from './automations'
import {
  deserializeFlowGraph,
  migrateLegacyCausality,
  migrateLegacyFilterRows,
} from './flowSerialization'
import {
  CHECKLIST_ENTRY_TYPE,
  findLoopStartNode,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  isBlockTriggerEvent,
  isItemTarget,
  isLoopContainerNode,
  loopContainerItemName,
  makeEdgeId,
  type MapListNode,
  type ObjectTransformField,
  resolveMapListOutputType,
  resolveTransformOutputType,
  type RuleTarget,
  type SlotValue,
  targetExpectedType,
  type TransformNode,
  type ValueRef,
  valueRefCanonicalKey,
  type ValueSourceNode,
} from './flowCatalog'
import { computeTidyPositions } from './flowLayout'
import {
  type RuleActionDraft,
  type RulesDraft,
  sanitizeFlowUi,
} from './rulesDraft'
import { decompileHeader } from './flowDecompileCodec'
import {
  decompileSlotXml,
  importCallAction,
  importRuleConditions,
  type ImportRuleCtx,
} from './flowSlotDecoder'

function unwrapExprInner(xml: string): string {
  if (typeof xml !== 'string') return ''
  const trimmed = xml.trim()
  if (trimmed === '' || trimmed === '<expression v="1"/>') return ''
  const match = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(trimmed)
  return match ? match[1] : trimmed
}

function needsParensForSubstitution(inner: string): boolean {
  const s = inner.trim()
  if (s === '') return false
  if (
    /^(?:if|switch)\b/.test(s) ||
    s.startsWith('!') ||
    s.startsWith('-') ||
    s.startsWith('#{')
  ) {
    return true
  }
  let paren = 0
  let bracket = 0
  let brace = 0
  let inTag = false
  let inQuote: '"' | "'" | '`' | null = null
  const templateBraceDepths: number[] = []
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (inTag) {
      if (ch === '>') inTag = false
      continue
    }
    if (inQuote === '`') {
      if (ch === '`') {
        if (s[i + 1] === '`') {
          i += 1
          continue
        }
        inQuote = null
        continue
      }
      if (ch === '\\' && s[i + 1] === '$' && s[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && s[i + 1] === '{') {
        templateBraceDepths.push(brace)
        brace += 1
        inQuote = null
        i += 1
        continue
      }
      continue
    }
    if (inQuote) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '<') {
      inTag = true
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch
      continue
    }
    if (ch === '(') paren += 1
    else if (ch === ')' && paren > 0) paren -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']' && bracket > 0) bracket -= 1
    else if (ch === '{') brace += 1
    else if (ch === '}') {
      if (brace > 0) brace -= 1
      if (
        templateBraceDepths.length > 0 &&
        brace === templateBraceDepths[templateBraceDepths.length - 1]
      ) {
        templateBraceDepths.pop()
        inQuote = '`'
      }
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === '&') {
        if (
          s.startsWith('&amp;', i) ||
          s.startsWith('&lt;', i) ||
          s.startsWith('&gt;', i)
        ) {
          return true
        }
      } else if (
        ch === '+' ||
        ch === '-' ||
        ch === '*' ||
        ch === '/' ||
        ch === '%' ||
        ch === '=' ||
        ch === '!' ||
        ch === '|' ||
        ch === '?' ||
        ch === '^' ||
        (ch === '.' && s[i + 1] === '.') ||
        (ch === 'i' &&
          s[i + 1] === 'n' &&
          i > 0 &&
          !/[A-Za-z0-9_.]/.test(s[i - 1]) &&
          i + 2 < s.length &&
          !/[A-Za-z0-9_]/.test(s[i + 2]))
      ) {
        return true
      }
    }
  }
  return false
}

function expandLetInText(
  text: string,
  letBindings: ReadonlyMap<string, string>,
): string {
  if (letBindings.size === 0 || text === '') return text
  let out = ''
  let i = 0
  let inTag = false
  let inQuote: '"' | "'" | '`' | null = null
  const delimStack: Array<'map' | 'block' | 'template' | 'paren' | 'bracket'> =
    []
  while (i < text.length) {
    const ch = text[i]
    if (inTag) {
      out += ch
      if (ch === '>') inTag = false
      i += 1
      continue
    }
    if (inQuote === '`') {
      if (ch === '`') {
        if (text[i + 1] === '`') {
          out += '``'
          i += 2
          continue
        }
        out += ch
        inQuote = null
        i += 1
        continue
      }
      if (ch === '\\' && text[i + 1] === '$' && text[i + 2] === '{') {
        out += '\\${'
        i += 3
        continue
      }
      if (ch === '$' && text[i + 1] === '{') {
        delimStack.push('template')
        inQuote = null
        out += '${'
        i += 2
        continue
      }
      out += ch
      i += 1
      continue
    }
    if (inQuote) {
      out += ch
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1]
        i += 2
        continue
      }
      if (ch === inQuote) inQuote = null
      i += 1
      continue
    }
    if (ch === '<') {
      inTag = true
      out += ch
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch
      out += ch
      i += 1
      continue
    }
    if (ch === '#' && text[i + 1] === '{') {
      delimStack.push('map')
      out += '#{'
      i += 2
      continue
    }
    if (ch === '{') {
      delimStack.push('block')
      out += ch
      i += 1
      continue
    }
    if (ch === '(') {
      delimStack.push('paren')
      out += ch
      i += 1
      continue
    }
    if (ch === '[') {
      delimStack.push('bracket')
      out += ch
      i += 1
      continue
    }
    if (ch === ')') {
      if (delimStack[delimStack.length - 1] === 'paren') delimStack.pop()
      out += ch
      i += 1
      continue
    }
    if (ch === ']') {
      if (delimStack[delimStack.length - 1] === 'bracket') delimStack.pop()
      out += ch
      i += 1
      continue
    }
    if (ch === '}') {
      const top = delimStack.pop()
      if (top === 'template') inQuote = '`'
      out += ch
      i += 1
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i
      const prev = start > 0 ? text[start - 1] : ''
      const prev2 = start > 1 ? text[start - 2] : ''
      const isPathSegment = prev === ':' && prev2 === ':'
      i += 1
      while (i < text.length && /[A-Za-z0-9_]/.test(text[i])) i += 1
      const ident = text.slice(start, i)
      let look = i
      while (look < text.length && (text[look] === ' ' || text[look] === '\t')) {
        look += 1
      }
      let prevNonSpaceIdx = start - 1
      while (
        prevNonSpaceIdx >= 0 &&
        (text[prevNonSpaceIdx] === ' ' ||
          text[prevNonSpaceIdx] === '\t' ||
          text[prevNonSpaceIdx] === '\n' ||
          text[prevNonSpaceIdx] === '\r')
      ) {
        prevNonSpaceIdx -= 1
      }
      const prevNonSpace = prevNonSpaceIdx >= 0 ? text[prevNonSpaceIdx] : ''
      const inMapFrame = delimStack[delimStack.length - 1] === 'map'
      const isMapKey =
        inMapFrame &&
        (prevNonSpace === '{' || prevNonSpace === ',') &&
        text[look] === ':' &&
        text[look + 1] !== ':'
      const replacement =
        prev !== '.' && prev !== '#' && !isPathSegment && !isMapKey
          ? letBindings.get(ident)
          : undefined
      if (replacement !== undefined) {
        const isStandalone =
          text.slice(0, start).trim() === '' && text.slice(i).trim() === ''
        out +=
          !isStandalone && needsParensForSubstitution(replacement)
            ? `(${replacement})`
            : replacement
      } else {
        out += ident
      }
      continue
    }
    out += ch
    i += 1
  }
  return out
}

function expandLetInXml(
  xml: string,
  letBindings: ReadonlyMap<string, string>,
): string {
  if (typeof xml !== 'string' || letBindings.size === 0 || xml === '') {
    return xml
  }
  const trimmed = xml.trim()
  const tplMatch =
    /^<expression\s+v="1"><template>([\s\S]*)<\/template><\/expression>$/.exec(
      trimmed,
    )
  if (tplMatch) {
    const expanded = tplMatch[1].replace(
      /<code>([\s\S]*?)<\/code>/g,
      (_m, body: string) =>
        `<code>${expandLetInText(body, letBindings)}</code>`,
    )
    return `<expression v="1"><template>${expanded}</template></expression>`
  }
  const codeMatch = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(
    trimmed,
  )
  if (!codeMatch) return xml
  return `<expression v="1">${expandLetInText(codeMatch[1], letBindings)}</expression>`
}

function expandLetInConditionExpr(
  expr: ConditionExpr,
  letBindings: ReadonlyMap<string, string>,
): ConditionExpr {
  if (letBindings.size === 0) return expr
  if (typeof expr === 'string') return expandLetInXml(expr, letBindings)
  if (!expr || typeof expr !== 'object') return expr
  const rec = expr as Record<string, unknown>
  if (rec.op === 'leaf' && typeof rec.expr === 'string') {
    return {
      ...rec,
      expr: expandLetInXml(rec.expr, letBindings),
    } as ConditionExpr
  }
  if (rec.op === 'not' && rec.item !== undefined) {
    return {
      ...rec,
      item: expandLetInConditionExpr(rec.item as ConditionExpr, letBindings),
    } as ConditionExpr
  }
  if ((rec.op === 'and' || rec.op === 'or') && Array.isArray(rec.items)) {
    return {
      ...rec,
      items: (rec.items as ConditionExpr[]).map((item) =>
        expandLetInConditionExpr(item, letBindings),
      ),
    } as ConditionExpr
  }
  if (!isConditionExprNode(expr)) return expr
  return expr
}

function legacyValueSourceId(
  ruleIndex: number,
  ref: ValueRef,
  parentLoopId?: string,
): string {
  const raw = valueRefCanonicalKey(ref)
  let hash = 0x811c9dc5
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const hex = (hash >>> 0).toString(36)
  return parentLoopId
    ? `${parentLoopId}:val:${hex}`
    : `r${ruleIndex}:val:${hex}`
}

export function hydrateFlowGraph(
  draft: RulesDraft,
  values?: ExpressionValues,
  watches: readonly string[] = [],
  catalog?: PluginCatalog | null,
): FlowGraph {
  if (draft.flow) {
    return deserializeFlowGraph(
      draft.flow,
      draft.id,
      draft.name,
      draft.enabled,
      watches,
      values,
      catalog,
      draft.concurrency,
    )
  }

  const isFormula =
    draft.rules.length === 1 &&
    draft.rules[0].on.trim() === '' &&
    draft.rules[0].if.length === 0 &&
    draft.rules[0].actions.some((a) => a.kind === 'set') &&
    draft.rules[0].actions.every((a) => a.kind === 'set' || a.kind === 'let')

  let nextNum = 1
  const allocId = (): string => {
    const id = `n${nextNum}`
    nextNum += 1
    return id
  }

  const nodes: Record<string, FlowNode> = {}
  const edges: FlowEdge[] = []
  const legacyIdMap = new Map<string, string>()

  const pushEdge = (
    kind: FlowEdge['kind'],
    fromNodeId: string,
    fromPortId: string,
    toNodeId: string,
    toPortId: string,
  ): void => {
    if (
      edges.some(
        (e) =>
          e.kind === kind &&
          e.fromNodeId === fromNodeId &&
          e.fromPortId === fromPortId &&
          e.toNodeId === toNodeId &&
          e.toPortId === toPortId,
      )
    ) {
      return
    }
    edges.push({
      id: makeEdgeId(kind, fromNodeId, fromPortId, toNodeId, toPortId, edges),
      kind,
      fromNodeId,
      fromPortId,
      toNodeId,
      toPortId,
    })
  }

  const rulesToImport =
    draft.rules.length > 0 ? draft.rules : [{ on: '', if: [], actions: [] }]
  interface ImportedFnSubgraph {
    entryIds: string[]
  }
  const importedFns = new Map<string, ImportedFnSubgraph>()
  const fnConsumerNodes: Array<{
    ctx: ImportRuleCtx
    callIdByAlias: Map<string, string>
    actionIds: string[]
    loopBodyIds: string[]
  }> = []

  type FlowConnector = { fromNodeId: string; fromPortId: string }

  const collectLeafConditions = (rootIds: readonly string[]): string[] => {
    const leaves: string[] = []
    const seen = new Set<string>()
    const queue = [...rootIds]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined || seen.has(cur)) continue
      seen.add(cur)
      const n = nodes[cur]
      if (!n || n.parentLoopId) continue
      if (n.kind === 'condition') {
        leaves.push(n.id)
      } else if (n.kind === 'logic_gate') {
        for (const e of edges) {
          if (e.kind === 'bool' && e.toNodeId === n.id) {
            queue.push(e.fromNodeId)
          }
        }
      }
    }
    return leaves
  }

  const importActionTree = (
    actions: readonly RuleActionDraft[],
    initialConnectors: readonly FlowConnector[],
    ctx: ImportRuleCtx,
    callIdByAlias: Map<string, string>,
    actionIds: string[],
    loopBodyIds: string[],
    ruleIndexForLegacy: number | null,
    isTopLevelOfBlock: boolean,
    outerLetBindings: ReadonlyMap<string, string> = new Map(),
  ): string[] => {
    const firstEntryIds: string[] = []
    let currentConnectors: FlowConnector[] = [...initialConnectors]
    const letBindings = new Map<string, string>(outerLetBindings)

    const wireFromCurrent = (toNodeId: string): void => {
      if (currentConnectors.length === 0) {
        if (!firstEntryIds.includes(toNodeId)) firstEntryIds.push(toNodeId)
        return
      }
      for (const c of currentConnectors) {
        pushEdge('bool', c.fromNodeId, c.fromPortId, toNodeId, 'gate')
      }
    }

    actions.forEach((action, actIndex) => {
      if (action.kind === 'let') {
        const expanded = expandLetInXml(action.value, letBindings)
        const inner = unwrapExprInner(expanded).trim()
        if (action.as.trim() && inner !== '') {
          letBindings.set(action.as.trim(), inner)
        }
        return
      }
      if (action.kind === 'invoke') {
        const targetFn = importedFns.get(action.function)
        if (targetFn) {
          for (const entryId of targetFn.entryIds) {
            wireFromCurrent(entryId)
          }
        }
        return
      }
      if (action.kind === 'if') {
        const condRoots = importRuleConditions(
          action.condition
            ? [expandLetInConditionExpr(action.condition, letBindings)]
            : [],
          ctx,
        )
        for (const c of ctx.conditions) nodes[c.id] = c
        for (const g of ctx.logicGates) {
          nodes[g.node.id] = g.node
          g.inputIds.forEach((childId, idx) => {
            pushEdge('bool', childId, 'out', g.node.id, `in:${idx}`)
          })
        }
        if (
          condRoots.length === 1 &&
          nodes[condRoots[0]]?.kind === 'condition'
        ) {
          const condId = condRoots[0]
          wireFromCurrent(condId)
          importActionTree(
            action.actions,
            [{ fromNodeId: condId, fromPortId: 'out' }],
            ctx,
            callIdByAlias,
            actionIds,
            loopBodyIds,
            null,
            false,
            letBindings,
          )
          if (action.elseActions && action.elseActions.length > 0) {
            importActionTree(
              action.elseActions,
              [{ fromNodeId: condId, fromPortId: 'else' }],
              ctx,
              callIdByAlias,
              actionIds,
              loopBodyIds,
              null,
              false,
              letBindings,
            )
          }
          return
        }
        const leafConds = collectLeafConditions(condRoots)
        if (leafConds.length > 0) {
          for (const leafId of leafConds) wireFromCurrent(leafId)
          const gateConnectors: FlowConnector[] = condRoots.map((id) => ({
            fromNodeId: id,
            fromPortId: 'out',
          }))
          importActionTree(
            action.actions,
            gateConnectors,
            ctx,
            callIdByAlias,
            actionIds,
            loopBodyIds,
            null,
            false,
            letBindings,
          )
          if (action.elseActions && action.elseActions.length > 0) {
            const notId = allocId()
            nodes[notId] = {
              id: notId,
              category: 'logic_gate',
              pos: { x: 0, y: 0 },
              kind: 'logic_gate',
              op: 'not',
              inputCount: 1,
            }
            pushEdge('bool', condRoots[0], 'out', notId, 'in:0')
            importActionTree(
              action.elseActions,
              [{ fromNodeId: notId, fromPortId: 'out' }],
              ctx,
              callIdByAlias,
              actionIds,
              loopBodyIds,
              null,
              false,
              letBindings,
            )
          }
          return
        }
        const guardConnectors: FlowConnector[] = [
          ...currentConnectors,
          ...condRoots.map((id) => ({ fromNodeId: id, fromPortId: 'out' })),
        ]
        importActionTree(
          action.actions,
          guardConnectors,
          ctx,
          callIdByAlias,
          actionIds,
          loopBodyIds,
          null,
          false,
          letBindings,
        )
        return
      }

      const aId = allocId()
      if (isTopLevelOfBlock && ruleIndexForLegacy !== null) {
        legacyIdMap.set(`r${ruleIndexForLegacy}:act:${actIndex}`, aId)
      }
      if (action.kind === 'for_each') {
        const listSlot = decompileSlotXml(
          expandLetInXml(action.list, letBindings),
          ctx,
        )
        const itemName = action.item || 'item'
        const loopCtx: ImportRuleCtx = {
          ...ctx,
          itemName,
          inLoop: true,
        }
        const mapId = allocId()
        const startId = allocId()
        const endId = allocId()
        const bodyNodeIds: string[] = []

        const mergeFields: ObjectTransformField[] = []
        let guardConditionXml: string | null = null
        const collectItemSets = (items: readonly RuleActionDraft[]): void => {
          for (const inner of items) {
            if (inner.kind === 'if') {
              const condXml = flattenConditionExprToXml(inner.condition)
              if (!guardConditionXml && condXml) {
                guardConditionXml = condXml
              }
              collectItemSets(inner.actions)
              continue
            }
            if (
              inner.kind === 'set' &&
              inner.target &&
              isItemTarget(inner.target)
            ) {
              const fid = `f${mergeFields.length + 1}`
              const valSlot = decompileSlotXml(inner.value, loopCtx)
              if ('column' in inner.target.item) {
                const colId = inner.target.item.column
                const colName =
                  values?.columns.find((c) => c.attrs.id === colId)?.name ??
                  `col_${mergeFields.length + 1}`
                mergeFields.push({
                  id: fid,
                  key: colName,
                  keyColumn: colId,
                  value: valSlot,
                })
              } else {
                mergeFields.push({
                  id: fid,
                  key: inner.target.item.field,
                  value: valSlot,
                })
              }
            }
          }
        }
        collectItemSets(action.actions)

        nodes[startId] = {
          id: startId,
          category: 'trigger',
          pos: { x: 40, y: 80 },
          parentLoopId: mapId,
          kind: 'loop_start',
        }
        nodes[endId] = {
          id: endId,
          category: 'transform',
          pos: { x: 560, y: 80 },
          parentLoopId: mapId,
          kind: 'loop_end',
          result: { kind: 'empty' },
        }

        if (mergeFields.length > 0) {
          const mergeId = allocId()
          nodes[mergeId] = {
            id: mergeId,
            category: 'transform',
            pos: { x: 300, y: 80 },
            parentLoopId: mapId,
            kind: 'transform',
            config: {
              kind: 'object_transform',
              source: null,
              itemName,
              mode: 'merge',
              fields: mergeFields,
            },
          }
          bodyNodeIds.push(mergeId)
          loopBodyIds.push(mergeId)
          pushEdge('data', startId, 'item', mergeId, 'source')

          if (guardConditionXml) {
            const condId = allocId()
            nodes[condId] = {
              id: condId,
              category: 'condition',
              pos: { x: 300, y: 240 },
              parentLoopId: mapId,
              kind: 'condition',
              row: { kind: 'expr', id: 'row-0', xml: guardConditionXml },
            }
            const ifId = allocId()
            nodes[ifId] = {
              id: ifId,
              category: 'transform',
              pos: { x: 560, y: 80 },
              parentLoopId: mapId,
              kind: 'transform',
              config: {
                kind: 'conditional',
                whenTrue: { kind: 'empty' },
                whenFalse: { kind: 'empty' },
              },
            }
            nodes[endId].pos = { x: 860, y: 80 }
            bodyNodeIds.push(condId, ifId)
            pushEdge('bool', condId, 'out', ifId, 'when')
            pushEdge('data', mergeId, 'out', ifId, 'then')
            pushEdge('data', startId, 'item', ifId, 'else')
            pushEdge('data', ifId, 'out', endId, 'result')
          } else {
            pushEdge('data', mergeId, 'out', endId, 'result')
          }
        } else {
          pushEdge('data', startId, 'item', endId, 'result')
        }

        const mapNode: MapListNode = {
          id: mapId,
          category: 'transform',
          pos: { x: 0, y: 0 },
          kind: 'map_list',
          list: listSlot,
          itemName,
          bodyNodeIds,
        }
        nodes[mapId] = mapNode
        actionIds.push(mapId)

        const setTarget: RuleTarget | null =
          listSlot.kind === 'ref' && listSlot.ref.kind === 'page_value'
            ? { ...listSlot.ref.attrs }
            : null
        if (
          setTarget &&
          !isItemTarget(setTarget) &&
          Object.keys(setTarget).length > 0
        ) {
          nodes[aId] = {
            id: aId,
            category: 'value_source',
            pos: { x: 0, y: 0 },
            kind: 'value_source',
            ref: { kind: 'page_value', attrs: setTarget },
            writeOp: 'set',
            writeValue: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: mapId },
            },
          }
        } else {
          nodes[aId] = {
            id: aId,
            category: 'action',
            pos: { x: 0, y: 0 },
            kind: 'set',
            target: setTarget,
            value: {
              kind: 'ref',
              ref: { kind: 'transform_output', nodeId: mapId },
            },
          }
        }
        wireFromCurrent(mapId)
        pushEdge('bool', mapId, 'then', aId, 'gate')
        actionIds.push(aId)
        currentConnectors = [{ fromNodeId: aId, fromPortId: 'then' }]
        return
      }
      if (action.kind === 'call') {
        const expandedCall =
          letBindings.size > 0
            ? { ...action, value: expandLetInXml(action.value, letBindings) }
            : action
        const cn = importCallAction(expandedCall, aId, undefined, ctx)
        if (cn.as.trim()) {
          ctx.callAliases.add(cn.as.trim())
          callIdByAlias.set(cn.as.trim(), aId)
        }
        nodes[aId] = cn
        wireFromCurrent(aId)
        actionIds.push(aId)
        currentConnectors = [{ fromNodeId: aId, fromPortId: 'then' }]
        return
      }
      if (action.kind === 'notify') {
        const expandedTitle = expandLetInXml(action.title, letBindings)
        const expandedBody = action.body
          ? expandLetInXml(action.body, letBindings)
          : ''
        const expandedRecipient = action.recipient
          ? expandLetInXml(action.recipient, letBindings)
          : ''
        const expandedActionLabel = action.action_label
          ? expandLetInXml(action.action_label, letBindings)
          : ''
        const expandedLink =
          typeof action.link === 'string' && action.link
            ? expandLetInXml(action.link, letBindings)
            : ''
        const linkTarget =
          action.link && typeof action.link === 'object' ? action.link : null
        nodes[aId] = {
          id: aId,
          category: 'action',
          pos: { x: 0, y: 0 },
          kind: 'notify',
          title: decompileSlotXml(expandedTitle, ctx),
          body: expandedBody
            ? decompileSlotXml(expandedBody, ctx)
            : { kind: 'empty' },
          recipient: expandedRecipient
            ? decompileSlotXml(expandedRecipient, ctx)
            : { kind: 'empty' },
          actionLabel: expandedActionLabel
            ? decompileSlotXml(expandedActionLabel, ctx)
            : { kind: 'empty' },
          link: expandedLink
            ? decompileSlotXml(expandedLink, ctx)
            : { kind: 'empty' },
          ...(linkTarget ? { linkTarget } : {}),
        }
        wireFromCurrent(aId)
        actionIds.push(aId)
        currentConnectors = [{ fromNodeId: aId, fromPortId: 'then' }]
        return
      }
      const expandedValue = expandLetInXml(action.value, letBindings)
      if (
        action.target &&
        !isItemTarget(action.target) &&
        Object.keys(action.target).length > 0
      ) {
        nodes[aId] = {
          id: aId,
          category: 'value_source',
          pos: { x: 0, y: 0 },
          kind: 'value_source',
          ref: { kind: 'page_value', attrs: { ...action.target } },
          writeOp: action.kind,
          writeValue: decompileSlotXml(expandedValue, ctx),
        }
      } else {
        nodes[aId] = {
          id: aId,
          category: 'action',
          pos: { x: 0, y: 0 },
          kind: action.kind,
          target: action.target,
          value: decompileSlotXml(expandedValue, ctx),
        }
      }
      wireFromCurrent(aId)
      actionIds.push(aId)
      currentConnectors = [{ fromNodeId: aId, fromPortId: 'then' }]
    })

    return firstEntryIds
  }

  const wireConsumersForScope = (
    ruleIndex: number,
    ctx: ImportRuleCtx,
    callIdByAlias: Map<string, string>,
    actionIds: readonly string[],
    loopBodyIds: readonly string[],
    triggerIds: readonly string[] = [],
  ): void => {
    for (const c of ctx.conditions) nodes[c.id] = c
    for (const tx of ctx.transforms) nodes[tx.id] = tx

    const valNodeByScopeKey = new Map<string, string>()
    const unpackNodeByTrigger = new Map<string, string>()
    const ensureTriggerUnpack = (triggerId: string): string => {
      const existing = unpackNodeByTrigger.get(triggerId)
      if (existing) return existing
      const id = allocId()
      const unpackNode: TransformNode = {
        id,
        category: 'transform',
        pos: { x: 0, y: 0 },
        kind: 'transform',
        config: {
          kind: 'object_transform',
          source: null,
          itemName: 'entry',
          mode: 'extract',
          fields: [],
        },
      }
      nodes[id] = unpackNode
      unpackNodeByTrigger.set(triggerId, id)
      pushEdge('bool', triggerId, 'out', id, 'gate')
      pushEdge('data', triggerId, 'payload', id, 'source')
      return id
    }
    const ensureValueSource = (
      ref: ValueRef,
      consumerLoopId?: string,
    ): string => {
      const canonical = valueRefCanonicalKey(ref)
      const loopScope = ref.kind === 'item_field' ? consumerLoopId : undefined
      const key = `${loopScope ?? ''}::${canonical}`
      const existing = valNodeByScopeKey.get(key)
      if (existing) return existing
      const id = allocId()
      const legacyLoopKey = loopScope
        ? [...legacyIdMap.entries()].find(([, v]) => v === loopScope)?.[0]
        : undefined
      legacyIdMap.set(legacyValueSourceId(ruleIndex, ref, legacyLoopKey), id)
      const valNode: ValueSourceNode = {
        id,
        category: 'value_source',
        pos: { x: 0, y: 0 },
        ...(loopScope ? { parentLoopId: loopScope } : {}),
        kind: 'value_source',
        ref,
      }
      nodes[id] = valNode
      valNodeByScopeKey.set(key, id)
      return id
    }

    const wireRefToPort = (
      ref: ValueRef,
      consumerId: string,
      portId: string,
      consumerLoopId?: string,
    ): boolean => {
      if (ref.kind === 'item_field' && !ref.old && consumerLoopId) {
        const startNode = findLoopStartNode({ nodes }, consumerLoopId)
        if (startNode && startNode.id !== consumerId) {
          const fromPortId = ref.column
            ? `col_out:${ref.column}`
            : ref.field
              ? `field_out:${ref.field}`
              : 'item'
          pushEdge('data', startNode.id, fromPortId, consumerId, portId)
          return true
        }
      }
      if (ref.kind === 'transform_output') {
        if (!nodes[ref.nodeId] || ref.nodeId === consumerId) return false
        pushEdge('data', ref.nodeId, 'out', consumerId, portId)
        return true
      }
      if (ref.kind === 'call_result' && !ref.field) {
        const callId = callIdByAlias.get(ref.alias.trim())
        if (callId && callId !== consumerId) {
          pushEdge('data', callId, 'result', consumerId, portId)
          return true
        }
      }
      if (
        ref.kind === 'trigger_payload' &&
        ref.nodeId &&
        nodes[ref.nodeId]?.kind === 'trigger'
      ) {
        if (ref.field) {
          const unpackId = ensureTriggerUnpack(ref.nodeId)
          pushEdge(
            'data',
            unpackId,
            `field_out:${ref.field}`,
            consumerId,
            portId,
          )
        } else {
          pushEdge('data', ref.nodeId, 'payload', consumerId, portId)
        }
        return true
      }
      const valId = ensureValueSource(ref, consumerLoopId)
      pushEdge('data', valId, 'out', consumerId, portId)
      return true
    }

    const wireSlotPort = (
      slot: SlotValue | undefined,
      consumerId: string,
      portId: string,
      consumerLoopId?: string,
    ): SlotValue => {
      if (!slot) return { kind: 'empty' }
      if (slot.kind === 'ref') {
        if (wireRefToPort(slot.ref, consumerId, portId, consumerLoopId)) {
          return { kind: 'empty' }
        }
      }
      return slot
    }

    const wireObjectFieldPort = (
      slot: SlotValue | undefined,
      consumerId: string,
      portId: string,
      consumerLoopId?: string,
    ): SlotValue => {
      if (!slot || slot.kind === 'empty') return { kind: 'empty' }
      if (slot.kind === 'ref') {
        if (wireRefToPort(slot.ref, consumerId, portId, consumerLoopId)) {
          return { kind: 'empty' }
        }
      }
      const id = allocId()
      const valNode: ValueSourceNode = {
        id,
        category: 'value_source',
        pos: { x: 0, y: 0 },
        ...(consumerLoopId ? { parentLoopId: consumerLoopId } : {}),
        kind: 'value_source',
        ref: { kind: 'clock', which: 'today' },
        value: slot,
      }
      nodes[id] = valNode
      if (consumerLoopId) {
        const parentMap = nodes[consumerLoopId]
        if (isLoopContainerNode(parentMap)) {
          parentMap.bodyNodeIds.push(id)
        }
      }
      pushEdge('data', id, 'out', consumerId, portId)
      return { kind: 'empty' }
    }

    const wireTargetToPort = (
      target: RuleTarget | null,
      consumerId: string,
      consumerLoopId?: string,
    ): RuleTarget | null => {
      if (!target) return null
      let ref: ValueRef
      if (isItemTarget(target)) {
        const parentLoop = consumerLoopId ? nodes[consumerLoopId] : undefined
        const item = isLoopContainerNode(parentLoop)
          ? loopContainerItemName(parentLoop)
          : 'item'
        ref =
          'column' in target.item
            ? { kind: 'item_field', item, column: target.item.column }
            : { kind: 'item_field', item, field: target.item.field }
      } else {
        ref = { kind: 'page_value', attrs: { ...target } }
      }
      if (wireRefToPort(ref, consumerId, 'target', consumerLoopId)) {
        return null
      }
      return target
    }

    const wireActionValuePort = (
      slot: SlotValue,
      consumerId: string,
      target: RuleTarget | null,
      kind: 'set' | 'append',
      consumerLoopId?: string,
      targetPortId: 'value' | 'set' | 'append' = 'value',
    ): SlotValue => {
      if (slot.kind === 'empty' || slot.kind === 'conditional') return slot
      if (slot.kind === 'ref') {
        if (wireRefToPort(slot.ref, consumerId, targetPortId, consumerLoopId)) {
          return { kind: 'empty' }
        }
        return slot
      }
      const id = allocId()
      const expected =
        values && target ? targetExpectedType(target, kind, values) : null
      const recordType =
        slot.kind === 'record'
          ? expected?.type === 'record'
            ? expected
            : 'label' in slot.fields || 'checked' in slot.fields
              ? CHECKLIST_ENTRY_TYPE
              : undefined
          : undefined
      const valNode: ValueSourceNode = {
        id,
        category: 'value_source',
        pos: { x: 0, y: 0 },
        ...(consumerLoopId ? { parentLoopId: consumerLoopId } : {}),
        kind: 'value_source',
        ref: { kind: 'clock', which: 'today' },
        value: slot,
        ...(recordType ? { recordType } : {}),
      }
      nodes[id] = valNode
      pushEdge('data', id, 'out', consumerId, targetPortId)
      return { kind: 'empty' }
    }

    const consumerIds = [
      ...triggerIds,
      ...ctx.conditions.map((c) => c.id),
      ...ctx.transforms.map((t) => t.id),
      ...actionIds,
      ...loopBodyIds,
    ]
    for (const cid of consumerIds) {
      const node = nodes[cid]
      if (!node) continue
      switch (node.kind) {
        case 'trigger':
          if (
            node.events.length === 1 &&
            node.events[0].kind === 'plugin_trigger' &&
            node.events[0].args?.length
          ) {
            const ev = node.events[0]
            const triggerParams =
              catalog?.plugins
                .find((p) => p.id === ev.pluginInstallationId)
                ?.triggers.find((t) => t.name === ev.triggerName)?.params ?? []
            const wiredArgs = (ev.args ?? []).map((arg, idx) => {
              const typedArg: SlotValue =
                triggerParams[idx]?.type.type === 'url' &&
                arg.kind === 'literal' &&
                arg.valueType === 'string'
                  ? { ...arg, valueType: 'url' }
                  : arg
              return wireSlotPort(typedArg, node.id, `arg:${idx}`)
            })
            node.events = [{ ...ev, args: wiredArgs }]
          }
          break
        case 'condition':
          if (node.row.kind === 'compare') {
            node.row = {
              ...node.row,
              left: wireSlotPort(node.row.left, node.id, 'left'),
              right: wireSlotPort(node.row.right, node.id, 'right'),
            }
          }
          break
        case 'transform': {
          const cfg = node.config
          if (cfg.kind === 'filter_rows' && cfg.source) {
            if (wireRefToPort(cfg.source, node.id, 'source')) {
              node.config = { ...cfg, source: null }
            }
          } else if (cfg.kind === 'column_aggregate' && cfg.source) {
            if (wireRefToPort(cfg.source, node.id, 'source')) {
              node.config = { ...cfg, source: null }
            }
          } else if (cfg.kind === 'list_item') {
            const nextSource =
              cfg.source && wireRefToPort(cfg.source, node.id, 'source')
                ? null
                : cfg.source
            node.config = {
              ...cfg,
              source: nextSource,
              index: wireSlotPort(cfg.index, node.id, 'index'),
            }
          } else if (cfg.kind === 'object_transform') {
            const nextSource =
              cfg.source &&
              wireRefToPort(cfg.source, node.id, 'source', node.parentLoopId)
                ? null
                : cfg.source
            const nextFields = cfg.fields.map((f) => ({
              ...f,
              value:
                !f.fromField && !f.fromColumn
                  ? wireObjectFieldPort(
                      f.value,
                      node.id,
                      `field:${f.id}`,
                      node.parentLoopId,
                    )
                  : f.value,
            }))
            node.config = {
              ...cfg,
              source: nextSource,
              fields: nextFields,
            }
          } else if (cfg.kind === 'math') {
            node.config = {
              ...cfg,
              left: wireSlotPort(cfg.left, node.id, 'left'),
              ...(cfg.right !== undefined
                ? { right: wireSlotPort(cfg.right, node.id, 'right') }
                : {}),
              ...(cfg.min !== undefined
                ? { min: wireSlotPort(cfg.min, node.id, 'min') }
                : {}),
              ...(cfg.max !== undefined
                ? { max: wireSlotPort(cfg.max, node.id, 'max') }
                : {}),
            }
          } else if (cfg.kind === 'date_calc') {
            node.config = {
              ...cfg,
              base: wireSlotPort(cfg.base, node.id, 'base'),
              ...(cfg.amount !== undefined
                ? { amount: wireSlotPort(cfg.amount, node.id, 'amount') }
                : {}),
            }
          } else if (cfg.kind === 'string_op') {
            node.config = {
              ...cfg,
              input: wireSlotPort(cfg.input, node.id, 'input'),
            }
          } else if (cfg.kind === 'plugin_query') {
            node.config = {
              ...cfg,
              args: cfg.args.map((arg, idx) =>
                wireSlotPort(arg, node.id, `arg:${idx}`),
              ),
            }
          }
          break
        }
        case 'map_list':
        case 'filter_list':
          node.list = wireSlotPort(node.list, node.id, 'list')
          break
        case 'value_source': {
          if (
            node.writeOp &&
            node.writeValue &&
            node.ref.kind === 'page_value'
          ) {
            const remaining = wireActionValuePort(
              node.writeValue,
              node.id,
              node.ref.attrs,
              node.writeOp,
              node.parentLoopId,
              node.writeOp,
            )
            if (remaining.kind === 'empty') {
              delete node.writeValue
            } else {
              node.writeValue = remaining
            }
          }
          break
        }
        case 'set':
        case 'append': {
          const origTarget = node.target
          node.target = wireTargetToPort(origTarget, node.id, node.parentLoopId)
          node.value = wireActionValuePort(
            node.value,
            node.id,
            origTarget,
            node.kind,
            node.parentLoopId,
          )
          break
        }
        case 'call':
          node.args = node.args.map((arg, idx) =>
            wireSlotPort(arg, node.id, `arg:${idx}`, node.parentLoopId),
          )
          break
        case 'notify':
          node.title = wireSlotPort(node.title, node.id, 'title', node.parentLoopId)
          node.body = wireSlotPort(node.body, node.id, 'body', node.parentLoopId)
          node.recipient = wireSlotPort(
            node.recipient,
            node.id,
            'recipient',
            node.parentLoopId,
          )
          node.actionLabel = wireSlotPort(
            node.actionLabel,
            node.id,
            'action_label',
            node.parentLoopId,
          )
          node.link = wireSlotPort(node.link, node.id, 'link', node.parentLoopId)
          break
        default:
          break
      }
    }
  }
  if (draft.functions && draft.functions.length > 0) {
    const fnByName = new Map(draft.functions.map((f) => [f.name, f] as const))
    const collectFnCalls = (
      actions: readonly RuleActionDraft[],
      out: string[],
    ): void => {
      for (const a of actions) {
        if (a.kind === 'invoke') out.push(a.function)
        else if (a.kind === 'if') {
          collectFnCalls(a.actions, out)
          if (a.elseActions) collectFnCalls(a.elseActions, out)
        } else if (a.kind === 'for_each') {
          collectFnCalls(a.actions, out)
        }
      }
    }
    const orderedFns: typeof draft.functions = []
    const visitedFns = new Set<string>()
    const visitFn = (name: string): void => {
      if (visitedFns.has(name)) return
      visitedFns.add(name)
      const fn = fnByName.get(name)
      if (!fn) return
      const callees: string[] = []
      collectFnCalls(fn.actions, callees)
      for (const c of callees) visitFn(c)
      orderedFns.push(fn)
    }
    for (const fn of draft.functions) visitFn(fn.name)

    orderedFns.forEach((fn, fnIdx) => {
      const ctx: ImportRuleCtx = {
        ruleIndex: rulesToImport.length + fnIdx,
        allocId,
        legacyIdMap,
        conditions: [],
        logicGates: [],
        transforms: [],
        transformByKey: new Map(),
        callAliases: new Set(),
        itemName: 'item',
        values,
        catalog,
      }
      const callIdByAlias = new Map<string, string>()
      const actionIds: string[] = []
      const loopBodyIds: string[] = []
      const entryIds = importActionTree(
        fn.actions,
        [],
        ctx,
        callIdByAlias,
        actionIds,
        loopBodyIds,
        null,
        false,
      )
      importedFns.set(fn.name, { entryIds })
      fnConsumerNodes.push({ ctx, callIdByAlias, actionIds, loopBodyIds })
    })
  }

  rulesToImport.forEach((rule, ruleIndex) => {
    const ruleIsFormula = isFormula && ruleIndex === 0
    const triggerIds: string[] = []

    if (ruleIsFormula) {
      const tId = allocId()
      legacyIdMap.set(`r${ruleIndex}:trigger`, tId)
      nodes[tId] = {
        id: tId,
        category: 'formula',
        pos: { x: 0, y: 0 },
        kind: 'formula_source',
        watches: [...watches],
      }
      triggerIds.push(tId)
    } else {
      const events = decompileHeader(rule.on)
      if (events.length === 0) {
        const tId = allocId()
        legacyIdMap.set(`r${ruleIndex}:trigger`, tId)
        nodes[tId] = {
          id: tId,
          category: 'trigger',
          pos: { x: 0, y: 0 },
          kind: 'trigger',
          events: [],
        }
        triggerIds.push(tId)
      } else {
        events.forEach((ev, trigIdx) => {
          const tId = allocId()
          legacyIdMap.set(
            trigIdx === 0
              ? `r${ruleIndex}:trigger`
              : `r${ruleIndex}:trigger:${trigIdx}`,
            tId,
          )
          nodes[tId] = {
            id: tId,
            category: 'trigger',
            pos: { x: 0, y: 0 },
            kind: 'trigger',
            events: [ev],
          }
          triggerIds.push(tId)
        })
      }
    }

    const pluginTriggerNodeId = triggerIds.find((tid) => {
      const tn = nodes[tid]
      if (tn?.kind !== 'trigger' || tn.events.length === 0) return false
      return tn.events.some(
        (ev) =>
          ev.kind === 'plugin_trigger' ||
          (ev.kind === 'value_change' && isBlockTriggerEvent(ev.event)),
      )
    })

    const ctx: ImportRuleCtx = {
      ruleIndex,
      allocId,
      legacyIdMap,
      conditions: [],
      logicGates: [],
      transforms: [],
      transformByKey: new Map(),
      callAliases: new Set(),
      ...(pluginTriggerNodeId ? { triggerNodeId: pluginTriggerNodeId } : {}),
      itemName: 'item',
      values,
      catalog,
    }

    const boolRootIds = importRuleConditions(rule.if, ctx)

    for (const c of ctx.conditions) nodes[c.id] = c
    for (const g of ctx.logicGates) {
      nodes[g.node.id] = g.node
      g.inputIds.forEach((childId, idx) => {
        pushEdge('bool', childId, 'out', g.node.id, `in:${idx}`)
      })
    }

    const callIdByAlias = new Map<string, string>()
    const actionIds: string[] = []
    const loopBodyIds: string[] = []
    let entryConnectors: FlowConnector[]
    const ruleLeafConds =
      triggerIds.length > 0 ? collectLeafConditions(boolRootIds) : []
    if (ruleLeafConds.length > 0 && boolRootIds.length > 0) {
      for (const leafId of ruleLeafConds) {
        for (const tid of triggerIds) {
          pushEdge('bool', tid, 'out', leafId, 'gate')
        }
      }
      entryConnectors = boolRootIds.map((rid) => ({
        fromNodeId: rid,
        fromPortId: 'out',
      }))
    } else {
      entryConnectors = [
        ...triggerIds.map((tid) => ({ fromNodeId: tid, fromPortId: 'out' })),
        ...boolRootIds.map((rid) => ({ fromNodeId: rid, fromPortId: 'out' })),
      ]
    }

    importActionTree(
      rule.actions,
      entryConnectors,
      ctx,
      callIdByAlias,
      actionIds,
      loopBodyIds,
      ruleIndex,
      true,
    )

    wireConsumersForScope(
      ruleIndex,
      ctx,
      callIdByAlias,
      actionIds,
      loopBodyIds,
      triggerIds,
    )
  })

  fnConsumerNodes.forEach(({ ctx, callIdByAlias, actionIds, loopBodyIds }) => {
    wireConsumersForScope(
      ctx.ruleIndex,
      ctx,
      callIdByAlias,
      actionIds,
      loopBodyIds,
    )
  })

  const normalizedConcurrency = normalizeConcurrencyPolicy(draft.concurrency)
  const imported: FlowGraph = {
    id: draft.id,
    name: draft.name,
    enabled: draft.enabled,
    ...(normalizedConcurrency !== 'single'
      ? { concurrency: normalizedConcurrency }
      : {}),
    mode: isFormula ? 'formula' : 'rules',
    nextId: Math.max(2, nextNum),
    nodes,
    edges,
  }
  migrateLegacyFilterRows(imported)
  migrateLegacyCausality(imported)
  if (values || catalog) {
    for (const node of Object.values(imported.nodes)) {
      if (node.kind === 'transform') {
        node.outputType = resolveTransformOutputType(
          node,
          imported,
          values,
          catalog,
        )
      } else if (isLoopContainerNode(node)) {
        node.outputType = resolveMapListOutputType(
          node,
          imported,
          values,
          catalog,
        )
      }
    }
  }
  const tidy = computeTidyPositions(imported, values, catalog, null)
  for (const [id, pos] of Object.entries(tidy)) {
    if (imported.nodes[id]) imported.nodes[id].pos = pos
  }
  for (const node of Object.values(imported.nodes)) {
    if (!isLoopContainerNode(node)) continue
    const innerTidy = computeTidyPositions(imported, values, catalog, node.id)
    for (const [id, pos] of Object.entries(innerTidy)) {
      if (imported.nodes[id]) imported.nodes[id].pos = pos
    }
  }

  const legacyUi = sanitizeFlowUi(draft.ui)
  if (legacyUi) {
    for (const [legacyKey, pos] of Object.entries(legacyUi.nodes)) {
      const mappedId = legacyIdMap.get(legacyKey) ?? legacyKey
      const target = imported.nodes[mappedId]
      if (target && !target.parentLoopId) {
        target.pos = { x: pos.x, y: pos.y }
      }
    }
  }

  return imported
}
