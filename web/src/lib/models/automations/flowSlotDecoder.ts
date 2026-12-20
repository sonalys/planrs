import type { ExpressionValues } from './expressionValues'
import {
  type ConditionExpr,
  handleType,
  isConditionExprNode,
  type PluginCatalog,
} from './automations'
import {
  type AggregateOp,
  type CallNode,
  type ChangeOf,
  type ConditionGroup,
  type ConditionNode,
  type ConditionOperator,
  type ConditionRow,
  createEmptyConditionRow,
  findVariableByAttrs,
  type LogicGateNode,
  type LogicGateOp,
  type MathOp,
  type ObjectTransformField,
  type SlotValue,
  type StringOp,
  type TemplateSegment,
  type TransformConfig,
  type TransformNode,
  type ValueRef,
} from './flowCatalog'
import type { RuleActionDraft } from './rulesDraft'
import {
  isSingleBalancedParens,
  maskPieces,
  parseExpressionXml,
  serializePiecesToXml,
  singleNode,
  splitTopLevel,
  stripOuterParens,
  unmaskToPieces,
  unquoteRhaiString,
  type XmlPiece,
} from './flowDecompileCodec'

export interface ImportRuleCtx {
  ruleIndex: number
  allocId: () => string
  legacyIdMap: Map<string, string>
  conditions: ConditionNode[]
  logicGates: Array<{ node: LogicGateNode; inputIds: string[] }>
  transforms: TransformNode[]
  transformByKey: Map<string, string>
  callAliases: Set<string>

  triggerNodeId?: string
  itemName: string
  inLoop?: boolean
  lambdaItem?: string
  values?: ExpressionValues
  catalog?: PluginCatalog | null
}

const AGG_METHODS = new Set<AggregateOp>([
  'sum',
  'avg',
  'min',
  'max',
  'median',
  'percentile',
  'count',
  'unique',
  'join',
  'first',
  'last',
  'sort',
  'reverse',
  'take',
  'all',
  'any',
])

const STRING_METHODS = new Set<StringOp>(['trim', 'lower', 'upper', 'length'])

function registerTransform(
  config: TransformConfig,
  key: string,
  ctx: ImportRuleCtx,
): ValueRef {
  const existing = ctx.transformByKey.get(key)
  if (existing) return { kind: 'transform_output', nodeId: existing }
  const idx = ctx.transforms.length
  const id = ctx.allocId()
  ctx.legacyIdMap.set(`r${ctx.ruleIndex}:tx:${idx}`, id)
  const node: TransformNode = {
    id,
    category: config.kind === 'plugin_query' ? 'plugin' : 'transform',
    pos: { x: 0, y: 0 },
    kind: 'transform',
    config,
    outputType: { type: 'any' },
  }
  ctx.transforms.push(node)
  ctx.transformByKey.set(key, id)
  return { kind: 'transform_output', nodeId: id }
}

function lastTopLevelDot(text: string): number {
  let paren = 0
  let brace = 0
  let bracket = 0
  let inStr: string | null = null
  let found = -1
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inStr) {
      if (inStr === '`') {
        if (ch === '`') {
          if (text[i + 1] === '`') i += 1
          else inStr = null
        }
      } else if (ch === '\\') {
        i += 1
      } else if (ch === inStr) {
        inStr = null
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '(') paren += 1
    else if (ch === ')') paren -= 1
    else if (ch === '{') brace += 1
    else if (ch === '}') brace -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket -= 1
    else if (paren === 0 && brace === 0 && bracket === 0 && ch === '.') {
      found = i
    }
  }
  return found
}

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0
  for (let j = index - 1; j >= 0 && text[j] === '\\'; j -= 1) {
    slashes += 1
  }
  return slashes % 2 === 1
}

function splitTrailingMethodCall(
  text: string,
): { receiver: string; method: string; argsText: string } | null {
  if (!text.endsWith(')')) return null
  let depth = 0
  let inStr: string | null = null
  let openParen = -1
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const ch = text[i]
    if (inStr) {
      if (inStr === '`') {
        if (ch === '`') {
          if (i > 0 && text[i - 1] === '`') i -= 1
          else inStr = null
        }
      } else if (ch === inStr && !isEscapedAt(text, i)) {
        inStr = null
      }
      continue
    }
    if (ch === '`') {
      inStr = ch
      continue
    }
    if ((ch === '"' || ch === "'") && !isEscapedAt(text, i)) {
      inStr = ch
      continue
    }
    if (ch === ')') depth += 1
    else if (ch === '(') {
      depth -= 1
      if (depth === 0) {
        openParen = i
        break
      }
    }
  }
  if (openParen <= 0) return null
  const beforeParen = text.slice(0, openParen)
  const dot = lastTopLevelDot(beforeParen)
  if (dot <= 0) return null
  const method = beforeParen.slice(dot + 1).trim()
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) return null
  return {
    receiver: beforeParen.slice(0, dot).trim(),
    method,
    argsText: text.slice(openParen + 1, -1),
  }
}

function tryParseValueRef(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
): ValueRef | null {
  const s = stripOuterParens(rawText)
  if (s === 'today' || s === 'now') return { kind: 'clock', which: s }

  const direct = singleNode(s, nodes)
  if (direct?.kind === 'value') {
    const { of, ...cleanAttrs } = direct.attrs
    return {
      kind: 'page_value',
      attrs: cleanAttrs,
      ...(of ? { of: of as ChangeOf } : {}),
    }
  }
  if (direct?.kind === 'item') {
    return {
      kind: 'item_field',
      item: ctx.itemName,
      ...(direct.attrs.column ? { column: direct.attrs.column } : {}),
      ...(direct.attrs.field ? { field: direct.attrs.field } : {}),
      ...(direct.attrs.of === 'old' ? { old: true } : {}),
    }
  }

  if (ctx.lambdaItem) {
    if (s === ctx.lambdaItem) {
      return { kind: 'item_field', item: ctx.lambdaItem }
    }
    const oldLambda = /^old\(([\s\S]+)\)$/.exec(s)
    if (oldLambda) {
      const inner = tryParseValueRef(oldLambda[1], nodes, ctx)
      if (inner?.kind === 'item_field') return { ...inner, old: true }
    }
    const prefix = `${ctx.lambdaItem}.`
    if (s.startsWith(prefix)) {
      const rest = s.slice(prefix.length)
      const colNode = singleNode(rest, nodes)
      if (colNode?.kind === 'column') {
        return { kind: 'item_field', item: ctx.lambdaItem, column: colNode.id }
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(rest)) {
        return { kind: 'item_field', item: ctx.lambdaItem, field: rest }
      }
    }
  } else if (ctx.inLoop && s === ctx.itemName) {
    return { kind: 'item_field', item: ctx.itemName }
  }

  const callHit =
    /^([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?$/.exec(s)
  if (callHit && callHit[1] === 'trigger') {
    return {
      kind: 'trigger_payload',
      nodeId: ctx.triggerNodeId ?? '',
      ...(callHit[2] ? { field: callHit[2] } : {}),
    }
  }
  if (callHit && ctx.callAliases.has(callHit[1])) {
    return {
      kind: 'call_result',
      alias: callHit[1],
      ...(callHit[2] ? { field: callHit[2] } : {}),
    }
  }

  const clampMatch = /^clamp\(([\s\S]+)\)$/.exec(s)
  if (clampMatch) {
    const args = splitTopLevel(clampMatch[1], ',')
    if (args.length === 3 && args.every((a) => a !== '')) {
      return registerTransform(
        {
          kind: 'math',
          op: 'clamp',
          left: parseSlotMasked(args[0], nodes, ctx),
          min: parseSlotMasked(args[1], nodes, ctx),
          max: parseSlotMasked(args[2], nodes, ctx),
        },
        `math:${s}`,
        ctx,
      )
    }
  }

  const sinceMatch = /^time\.since\(([\s\S]+)\)$/.exec(s)
  if (sinceMatch) {
    return registerTransform(
      {
        kind: 'date_calc',
        op: 'since_now',
        base: parseSlotMasked(sinceMatch[1], nodes, ctx),
      },
      `date:${s}`,
      ctx,
    )
  }

  const methodSplit = splitTrailingMethodCall(s)
  if (methodSplit) {
    const { receiver, method, argsText } = methodSplit
    if (STRING_METHODS.has(method as StringOp) && argsText.trim() === '') {
      return registerTransform(
        {
          kind: 'string_op',
          op: method as StringOp,
          input: parseSlotMasked(receiver, nodes, ctx),
        },
        `str:${s}`,
        ctx,
      )
    }
    if (
      (method === 'round' ||
        method === 'floor' ||
        method === 'ceil' ||
        method === 'abs') &&
      argsText.trim() === ''
    ) {
      return registerTransform(
        {
          kind: 'math',
          op: method,
          left: parseSlotMasked(receiver, nodes, ctx),
        },
        `math:${s}`,
        ctx,
      )
    }
    if (method === 'clamp') {
      const args = splitTopLevel(argsText, ',')
      if (args.length === 2 && args[0] !== '' && args[1] !== '') {
        return registerTransform(
          {
            kind: 'math',
            op: 'clamp',
            left: parseSlotMasked(receiver, nodes, ctx),
            min: parseSlotMasked(args[0], nodes, ctx),
            max: parseSlotMasked(args[1], nodes, ctx),
          },
          `math:${s}`,
          ctx,
        )
      }
    }
    if (method === 'format') {
      const fmt = unquoteRhaiString(argsText)
      if (fmt !== null) {
        return registerTransform(
          {
            kind: 'date_calc',
            op: 'format',
            base: parseSlotMasked(receiver, nodes, ctx),
            format: fmt,
          },
          `date:${s}`,
          ctx,
        )
      }
    }
    if (method === 'nth' && argsText.trim() !== '') {
      const source = tryParseValueRef(receiver, nodes, ctx)
      if (source) {
        return registerTransform(
          {
            kind: 'list_item',
            source,
            mode: 'index',
            index: parseSlotMasked(argsText, nodes, ctx),
          },
          `nth:${s}`,
          ctx,
        )
      }
    }
    if (method === 'map') {
      const lambda = /^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*([\s\S]+)$/.exec(
        argsText.trim(),
      )
      if (lambda) {
        const source = tryParseValueRef(receiver, nodes, ctx)
        if (source) {
          const itemVar = lambda[1]
          const body = stripOuterParens(lambda[2])
          const lambdaCtx: ImportRuleCtx = { ...ctx, lambdaItem: itemVar }
          const plusParts = splitTopLevel(body, '+')
          if (
            plusParts.length === 2 &&
            plusParts[0].trim() === itemVar &&
            plusParts[1].trim().startsWith('#{')
          ) {
            const fields = parseObjectTransformFields(
              plusParts[1].trim(),
              itemVar,
              nodes,
              lambdaCtx,
            )
            if (fields) {
              return registerTransform(
                {
                  kind: 'object_transform',
                  source,
                  itemName: itemVar,
                  mode: 'merge',
                  fields,
                  sourceIsList: true,
                },
                `obj:${s}`,
                ctx,
              )
            }
          }
          if (body.startsWith('#{') && body.endsWith('}')) {
            const fields = parseObjectTransformFields(
              body,
              itemVar,
              nodes,
              lambdaCtx,
            )
            if (fields) {
              return registerTransform(
                {
                  kind: 'object_transform',
                  source,
                  itemName: itemVar,
                  mode: 'object',
                  fields,
                  sourceIsList: true,
                },
                `obj:${s}`,
                ctx,
              )
            }
          }
          const pref = `${itemVar}.`
          if (body.startsWith(pref)) {
            const tail = body.slice(pref.length)
            const colNode = singleNode(tail, nodes)
            if (colNode?.kind === 'column') {
              return registerTransform(
                {
                  kind: 'object_transform',
                  source,
                  itemName: itemVar,
                  mode: 'extract',
                  fields: [],
                  extractColumn: colNode.id,
                  sourceIsList: true,
                },
                `obj:${s}`,
                ctx,
              )
            }
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tail)) {
              return registerTransform(
                {
                  kind: 'object_transform',
                  source,
                  itemName: itemVar,
                  mode: 'extract',
                  fields: [],
                  extractField: tail,
                  sourceIsList: true,
                },
                `obj:${s}`,
                ctx,
              )
            }
          }
        }
      }
    }
    if (method === 'filter') {
      const lambda = /^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*([\s\S]+)$/.exec(
        argsText.trim(),
      )
      if (lambda) {
        const source = tryParseValueRef(receiver, nodes, ctx)
        if (source) {
          let bodyExpr = lambda[2].trim()
          let negated = false
          if (bodyExpr.startsWith('!(') && bodyExpr.endsWith(')')) {
            let depth = 0
            let wrapsAll = true
            let inStr: string | null = null
            for (let i = 1; i < bodyExpr.length; i += 1) {
              const ch = bodyExpr[i]
              if (inStr) {
                if (ch === '\\') i += 1
                else if (ch === inStr) inStr = null
                continue
              }
              if (ch === '"' || ch === "'" || ch === '`') {
                inStr = ch
                continue
              }
              if (ch === '(') depth += 1
              else if (ch === ')') {
                depth -= 1
                if (depth === 0 && i < bodyExpr.length - 1) {
                  wrapsAll = false
                  break
                }
              }
            }
            if (wrapsAll && depth === 0) {
              bodyExpr = bodyExpr.slice(2, -1).trim()
              negated = true
            }
          }
          if (bodyExpr === 'true' || bodyExpr === 'false') {
            const discard = bodyExpr === 'false' ? !negated : negated
            return registerTransform(
              {
                kind: 'filter_rows',
                source,
                itemName: lambda[1],
                predicate: { combinator: 'and', rows: [] },
                ...(discard ? { negated: true } : {}),
              },
              `filter:${s}`,
              ctx,
            )
          }
          const predicate = parseConditionGroupMasked(bodyExpr, nodes, {
            ...ctx,
            lambdaItem: lambda[1],
          })
          return registerTransform(
            {
              kind: 'filter_rows',
              source,
              itemName: lambda[1],
              predicate,
              ...(negated ? { negated: true } : {}),
            },
            `filter:${s}`,
            ctx,
          )
        }
      }
    }
    if (AGG_METHODS.has(method as AggregateOp)) {
      const op = method as AggregateOp
      if ((op === 'all' || op === 'any') && argsText.trim() !== '') {
        const lambda = /^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*([\s\S]+)$/.exec(
          argsText.trim(),
        )
        if (lambda) {
          const source = tryParseValueRef(receiver, nodes, ctx)
          if (source) {
            const body = lambda[2].trim()
            const pref = `${lambda[1]}.`
            let column: string | undefined
            let field: string | undefined
            if (body.startsWith(pref)) {
              const tail = body.slice(pref.length)
              const colNode = singleNode(tail, nodes)
              if (colNode?.kind === 'column') column = colNode.id
              else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tail)) field = tail
            }
            if (body === lambda[1] || column || field) {
              return registerTransform(
                { kind: 'column_aggregate', source, column, field, op },
                `agg:${s}`,
                ctx,
              )
            }
          }
        }
      } else {
        let listReceiver = receiver
        let column: string | undefined
        let field: string | undefined
        const mapCall = splitTrailingMethodCall(receiver)
        if (mapCall?.method === 'map') {
          const mapLambda =
            /^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*([\s\S]+)$/.exec(
              mapCall.argsText.trim(),
            )
          if (mapLambda) {
            const pref = `${mapLambda[1]}.`
            const body = mapLambda[2].trim()
            if (body.startsWith(pref)) {
              const tail = body.slice(pref.length)
              const colNode = singleNode(tail, nodes)
              if (colNode?.kind === 'column') {
                listReceiver = mapCall.receiver
                column = colNode.id
              } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tail)) {
                listReceiver = mapCall.receiver
                field = tail
              }
            }
          }
        }
        if (!column && !field) {
          const dotPos = lastTopLevelDot(receiver)
          if (dotPos > 0) {
            const left = receiver.slice(0, dotPos)
            const right = receiver.slice(dotPos + 1)
            const colNode = singleNode(right, nodes)
            if (colNode?.kind === 'column') {
              listReceiver = left
              column = colNode.id
            } else if (right === 'checked' || right === 'label') {
              listReceiver = left
              field = right
            }
          }
        }
        const source = tryParseValueRef(listReceiver, nodes, ctx)
        if (source) {
          const trimmedArg = argsText.trim()
          let param: string | number | undefined
          if (op === 'percentile' || op === 'take') {
            const n = Number(trimmedArg)
            if (trimmedArg === '' || !Number.isFinite(n)) return null
            param = n
          } else if (op === 'join') {
            const sep = unquoteRhaiString(trimmedArg)
            if (sep === null) return null
            param = sep
          } else if (trimmedArg !== '') {
            return null
          }
          return registerTransform(
            {
              kind: 'column_aggregate',
              source,
              ...(column ? { column } : {}),
              ...(field ? { field } : {}),
              op,
              ...(param !== undefined ? { param } : {}),
            },
            `agg:${s}`,
            ctx,
          )
        }
      }
    }
  }

  const dotParts = splitTopLevel(s, '.')
  if (dotParts.length >= 2) {
    const head = singleNode(dotParts[0], nodes)
    if (head?.kind === 'value') {
      const { of, ...cleanAttrs } = head.attrs
      if (dotParts.length === 2) {
        const second = singleNode(dotParts[1], nodes)
        if (second?.kind === 'column') {
          return {
            kind: 'page_value',
            attrs: cleanAttrs,
            ...(of ? { of: of as ChangeOf } : {}),
            column: second.id,
          }
        }
        if (dotParts[1] === 'checked' || dotParts[1] === 'label') {
          return {
            kind: 'page_value',
            attrs: cleanAttrs,
            ...(of ? { of: of as ChangeOf } : {}),
            field: dotParts[1],
          }
        }
      }
      if (dotParts.slice(1).every((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p))) {
        return {
          kind: 'page_value',
          attrs: cleanAttrs,
          ...(of ? { of: of as ChangeOf } : {}),
          path: dotParts.slice(1),
        }
      }
    }
  }
  const pqDot = lastTopLevelDot(s)
  let pqCallText = s
  let pqField: string | undefined
  if (pqDot > 0) {
    const tail = s.slice(pqDot + 1).trim()
    const head = s.slice(0, pqDot).trim()
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tail) && head.endsWith(')')) {
      pqCallText = head
      pqField = tail
    }
  }
  const pqSplit = splitTrailingMethodCall(pqCallText)
  if (pqSplit) {
    const pluginNode = singleNode(pqSplit.receiver, nodes)
    if (pluginNode?.kind === 'plugin') {
      const pluginInstallationId = pluginNode.id
      const functionName = pqSplit.method
      const pluginInCatalog = ctx.catalog?.plugins.find(
        (p) => p.id === pluginInstallationId,
      )
      const catalogMatches = pluginInCatalog
        ? pluginInCatalog.functions.some(
            (f) => f.name === functionName && f.kind === 'query',
          )
        : true
      if (catalogMatches) {
        const argTexts =
          pqSplit.argsText.trim() === ''
            ? []
            : splitTopLevel(pqSplit.argsText, ',')
        return registerTransform(
          {
            kind: 'plugin_query',
            pluginInstallationId,
            functionName,
            args: argTexts.map((a) => parseSlotMasked(a, nodes, ctx)),
            ...(pqField ? { field: pqField } : {}),
          },
          `pq:${s}`,
          ctx,
        )
      }
    }
  }

  const dateArith =
    /^([\s\S]+?)\s*([+-])\s*([\s\S]+?)\s*\*\s*time\.(day|hour)$/.exec(s)
  if (
    dateArith &&
    !s.includes(';') &&
    splitTopLevel(s, dateArith[2]).length === 2
  ) {
    const op =
      dateArith[4] === 'hour'
        ? dateArith[2] === '+'
          ? 'add_hours'
          : null
        : dateArith[2] === '+'
          ? 'add_days'
          : 'sub_days'
    if (op) {
      return registerTransform(
        {
          kind: 'date_calc',
          op,
          base: parseSlotMasked(dateArith[1], nodes, ctx),
          amount: parseSlotMasked(dateArith[3], nodes, ctx),
        },
        `date:${s}`,
        ctx,
      )
    }
  }

  if (
    !s.includes(';') &&
    !s.startsWith('if ') &&
    splitTopLevel(s, '&&').length === 1 &&
    splitTopLevel(s, '||').length === 1 &&
    splitTopLevel(s, '==').length === 1 &&
    splitTopLevel(s, '!=').length === 1
  ) {
    const mathOps: Array<[string, MathOp]> = [
      ['+', 'add'],
      ['-', 'sub'],
      ['*', 'mul'],
      ['/', 'div'],
    ]
    for (const [sym, op] of mathOps) {
      const parts = splitTopLevel(s, sym)
      if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') {
        if (sym === '+' && parts[1].trim().startsWith('#{')) {
          const objSource = tryParseValueRef(parts[0], nodes, ctx)
          const fields = parseObjectTransformFields(
            parts[1].trim(),
            null,
            nodes,
            ctx,
          )
          if (objSource && fields) {
            return registerTransform(
              {
                kind: 'object_transform',
                source: objSource,
                itemName: 'entry',
                mode: 'merge',
                fields,
                sourceIsList: false,
              },
              `obj:${s}`,
              ctx,
            )
          }
        }
        const left = parseSlotMasked(parts[0], nodes, ctx)
        const right = parseSlotMasked(parts[1], nodes, ctx)
        if (
          left.kind !== 'expr' &&
          right.kind !== 'expr' &&
          left.kind !== 'record' &&
          right.kind !== 'record' &&
          !(left.kind === 'literal' && left.valueType === 'string') &&
          !(right.kind === 'literal' && right.valueType === 'string')
        ) {
          return registerTransform(
            { kind: 'math', op, left, right },
            `math:${s}`,
            ctx,
          )
        }
      }
    }
  }

  return null
}

function matchingBrace(s: string, openIndex: number): number {
  let depth = 0
  let inStr: '"' | "'" | '`' | null = null
  const templateBraceDepths: number[] = []
  for (let i = openIndex; i < s.length; i += 1) {
    const ch = s[i]
    if (inStr === '`') {
      if (ch === '`') {
        if (s[i + 1] === '`') {
          i += 1
          continue
        }
        inStr = null
        continue
      }
      if (ch === '\\' && s[i + 1] === '$' && s[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && s[i + 1] === '{') {
        templateBraceDepths.push(depth)
        depth += 1
        inStr = null
        i += 1
        continue
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') i += 1
      else if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (
        templateBraceDepths.length > 0 &&
        depth === templateBraceDepths[templateBraceDepths.length - 1]
      ) {
        templateBraceDepths.pop()
        inStr = '`'
        continue
      }
      if (depth === 0) return i
    }
  }
  return -1
}

function parseConditionalValue(
  s: string,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
): SlotValue | null {
  if (!s.startsWith('if ')) return null
  let paren = 0
  let brace = 0
  let inStr: '"' | "'" | '`' | null = null
  const templateBraceDepths: number[] = []
  let firstOpen = -1
  for (let i = 3; i < s.length; i += 1) {
    const ch = s[i]
    if (inStr === '`') {
      if (ch === '`') {
        if (s[i + 1] === '`') {
          i += 1
          continue
        }
        inStr = null
        continue
      }
      if (ch === '\\' && s[i + 1] === '$' && s[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && s[i + 1] === '{') {
        templateBraceDepths.push(brace)
        brace += 1
        inStr = null
        i += 1
        continue
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') i += 1
      else if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '(') paren += 1
    else if (ch === ')' && paren > 0) paren -= 1
    else if (ch === '{') {
      if (paren === 0 && brace === 0) {
        firstOpen = i
        break
      }
      brace += 1
    } else if (ch === '}') {
      if (brace > 0) brace -= 1
      if (
        templateBraceDepths.length > 0 &&
        brace === templateBraceDepths[templateBraceDepths.length - 1]
      ) {
        templateBraceDepths.pop()
        inStr = '`'
      }
    }
  }
  if (firstOpen < 0) return null
  const firstClose = matchingBrace(s, firstOpen)
  if (firstClose < 0) return null
  const afterFirst = s.slice(firstClose + 1).trim()
  if (!afterFirst.startsWith('else')) return null
  const restAfterElse = afterFirst.slice(4).trim()
  if (!restAfterElse.startsWith('{') || !restAfterElse.endsWith('}')) {
    return null
  }
  const secondClose = matchingBrace(restAfterElse, 0)
  if (secondClose !== restAfterElse.length - 1) return null

  const condText = s.slice(3, firstOpen).trim()
  const trueText = s.slice(firstOpen + 1, firstClose).trim()
  const falseText = restAfterElse.slice(1, -1).trim()
  return {
    kind: 'conditional',
    condition: parseConditionGroupMasked(condText, nodes, ctx),
    whenTrue: parseSlotMasked(trueText, nodes, ctx),
    whenFalse: parseSlotMasked(falseText, nodes, ctx),
  }
}

function parseRecordMapEntries(
  raw: string,
): Array<{ key: string; valueText: string }> | null {
  const s = raw.trim()
  if (!s.startsWith('#{') || !s.endsWith('}')) return null
  if (matchingBrace(s, 1) !== s.length - 1) return null
  const inner = s.slice(2, -1).trim()
  if (inner === '') return []
  const parts = splitTopLevel(inner, ',').filter((p) => p !== '')
  const out: Array<{ key: string; valueText: string }> = []
  for (const part of parts) {
    const colon = part.indexOf(':')
    if (colon <= 0) return null
    const rawKey = part.slice(0, colon).trim()
    const key = unquoteRhaiString(rawKey) ?? rawKey
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return null
    const valueText = part.slice(colon + 1).trim()
    if (valueText === '') return null
    out.push({ key, valueText })
  }
  return out
}

function parseObjectTransformFields(
  raw: string,
  itemVar: string | null,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
): ObjectTransformField[] | null {
  const entries = parseRecordMapEntries(raw)
  if (!entries || entries.length === 0) return null
  return entries.map((entry, idx) => {
    const id = `f${idx + 1}`
    const vt = stripOuterParens(entry.valueText)
    if (itemVar) {
      if (vt === itemVar) {
        return {
          id,
          key: entry.key,
          fromField: '$self',
          value: { kind: 'empty' },
        }
      }
      const pref = `${itemVar}.`
      if (vt.startsWith(pref)) {
        const tail = vt.slice(pref.length)
        const colNode = singleNode(tail, nodes)
        if (colNode?.kind === 'column') {
          return {
            id,
            key: entry.key,
            fromColumn: colNode.id,
            value: { kind: 'empty' },
          }
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tail)) {
          return {
            id,
            key: entry.key,
            fromField: tail,
            value: { kind: 'empty' },
          }
        }
      }
    }
    return {
      id,
      key: entry.key,
      value: parseSlotMasked(entry.valueText, nodes, ctx),
    }
  })
}

function parseSlotMasked(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
): SlotValue {
  const s = stripOuterParens(rawText)
  if (s === '') return { kind: 'empty' }
  if (s === '()') return { kind: 'clear' }
  if (s.startsWith('#{') && s.endsWith('}')) {
    const entries = parseRecordMapEntries(s)
    if (entries) {
      const fields: Record<string, SlotValue> = {}
      for (const entry of entries) {
        fields[entry.key] = parseSlotMasked(entry.valueText, nodes, ctx)
      }
      return { kind: 'record', fields }
    }
  }
  if (s === 'true' || s === 'false') {
    return { kind: 'literal', valueType: 'boolean', value: s === 'true' }
  }
  if (/^-?\d+$/.test(s)) {
    const num = Number(s)
    if (Number.isSafeInteger(num)) {
      return {
        kind: 'literal',
        valueType: 'integer',
        value: num,
      }
    }
  }
  if (/^-?\d+\.\d+$/.test(s)) {
    return {
      kind: 'literal',
      valueType: 'float',
      value: Number.parseFloat(s),
    }
  }
  const str = unquoteRhaiString(s)
  if (str !== null) {
    return { kind: 'literal', valueType: 'string', value: str }
  }
  const dateCall =
    /^time\.date\(\s*(\d{4})\s*,\s*(\d{1,2})\s*,\s*(\d{1,2})\s*\)$/.exec(s)
  if (dateCall) {
    const pad = (n: string) => n.padStart(2, '0')
    return {
      kind: 'literal',
      valueType: 'date',
      value: `${dateCall[1]}-${pad(dateCall[2])}-${pad(dateCall[3])}`,
    }
  }
  const directNode = singleNode(s, nodes)
  if (directNode?.kind === 'user') {
    return { kind: 'literal', valueType: 'user', value: directNode.id }
  }
  const groupCall = /^group\(\s*("(?:[^"\\]|\\.)*")\s*\)$/.exec(s)
  if (groupCall) {
    const name = unquoteRhaiString(groupCall[1])
    if (name !== null && name.trim() !== '') {
      return { kind: 'literal', valueType: 'group', value: name }
    }
  }

  const condVal = parseConditionalValue(s, nodes, ctx)
  if (condVal) return condVal

  const ref = tryParseValueRef(s, nodes, ctx)
  if (ref) return { kind: 'ref', ref }

  return {
    kind: 'expr',
    xml: serializePiecesToXml(unmaskToPieces(rawText.trim(), nodes)),
  }
}

function isListOperand(slot: SlotValue, ctx: ImportRuleCtx): boolean {
  if (slot.kind === 'literal' && slot.valueType === 'group') return true
  if (slot.kind !== 'ref') return false
  const ref = slot.ref
  if (ref.kind === 'page_value') {
    if (ref.column || ref.field) return true
    if (ref.of === 'added' || ref.of === 'removed' || ref.of === 'edited') {
      return true
    }
    if (ctx.values) {
      const hit = findVariableByAttrs(ref.attrs, ctx.values)
      if (hit?.variable) return handleType(hit.variable.handle).type === 'list'
      if (hit) {
        return (
          hit.exprValue.type === 'list' ||
          hit.exprValue.type === 'table' ||
          hit.exprValue.type === 'checklist' ||
          hit.exprValue.type === 'comments' ||
          hit.exprValue.type === 'recurring'
        )
      }
    }
    return false
  }
  if (ref.kind === 'transform_output') {
    const tx = ctx.transforms.find((t) => t.id === ref.nodeId)
    if (!tx) return false
    if (tx.config.kind === 'filter_rows') return true
    if (tx.config.kind === 'column_aggregate') {
      return (
        tx.config.op === 'unique' ||
        tx.config.op === 'sort' ||
        tx.config.op === 'reverse' ||
        tx.config.op === 'take'
      )
    }
  }
  return false
}

function parseConditionRowMasked(
  rawText: string,
  index: number,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
): ConditionRow {
  const s = stripOuterParens(rawText)
  const id = `row-${index}`

  if (splitTopLevel(s, ';').length > 1) {
    return {
      kind: 'expr',
      id,
      xml: serializePiecesToXml(unmaskToPieces(rawText.trim(), nodes)),
    }
  }

  const method = splitTrailingMethodCall(s)
  if (method) {
    const { receiver, method: name, argsText } = method
    if ((name === 'is_empty' || name === 'is_set') && argsText.trim() === '') {
      return {
        kind: 'compare',
        id,
        left: parseSlotMasked(receiver, nodes, ctx),
        operator: name,
        right: { kind: 'empty' },
      }
    }
    if ((name === 'any' || name === 'all') && argsText.trim().startsWith('|')) {
      const lambda = /^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*([\s\S]+)$/.exec(
        argsText.trim(),
      )
      if (lambda) {
        return {
          kind: 'compare',
          id,
          left: parseSlotMasked(receiver, nodes, ctx),
          operator: name === 'any' ? 'list_any' : 'list_all',
          right: { kind: 'empty' },
          itemName: lambda[1],
          itemPredicate: parseConditionGroupMasked(lambda[2], nodes, {
            ...ctx,
            lambdaItem: lambda[1],
          }),
        }
      }
    }
    if (
      (name === 'contains' || name === 'starts_with' || name === 'ends_with') &&
      argsText.trim() !== ''
    ) {
      const left = parseSlotMasked(receiver, nodes, ctx)
      const operator: ConditionOperator =
        name === 'contains' && isListOperand(left, ctx) ? 'list_contains' : name
      return {
        kind: 'compare',
        id,
        left,
        operator,
        right: parseSlotMasked(argsText, nodes, ctx),
      }
    }
  }

  const ops: Array<[string, ConditionOperator]> = [
    ['==', 'eq'],
    ['!=', 'neq'],
    ['>=', 'gte'],
    ['<=', 'lte'],
    ['>', 'gt'],
    ['<', 'lt'],
  ]
  for (const [sym, op] of ops) {
    const parts = splitTopLevel(s, sym)
    if (parts.length === 2 && parts[0] !== '' && parts[1] !== '') {
      if (
        (sym === '>' || sym === '<') &&
        (parts[1].startsWith('=') || parts[0].endsWith('='))
      ) {
        continue
      }
      const left = parseSlotMasked(parts[0], nodes, ctx)
      if (op === 'eq' && parts[1] === 'true') {
        return {
          kind: 'compare',
          id,
          left,
          operator: 'is_true',
          right: { kind: 'empty' },
        }
      }
      if (op === 'eq' && parts[1] === 'false') {
        return {
          kind: 'compare',
          id,
          left,
          operator: 'is_false',
          right: { kind: 'empty' },
        }
      }
      return {
        kind: 'compare',
        id,
        left,
        operator: op,
        right: parseSlotMasked(parts[1], nodes, ctx),
      }
    }
  }

  return {
    kind: 'expr',
    id,
    xml: serializePiecesToXml(unmaskToPieces(rawText.trim(), nodes)),
  }
}

function parseConditionGroupMasked(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
): ConditionGroup {
  const s = stripOuterParens(rawText)
  if (splitTopLevel(s, ';').length > 1) {
    return {
      combinator: 'and',
      rows: [
        {
          kind: 'expr',
          id: 'row-0',
          xml: serializePiecesToXml(unmaskToPieces(rawText.trim(), nodes)),
        },
      ],
    }
  }
  const orParts = splitTopLevel(s, '||')
  if (orParts.length > 1) {
    const mixed = orParts.some((p) => splitTopLevel(p, '&&').length > 1)
    if (!mixed) {
      return {
        combinator: 'or',
        rows: orParts.map((part, i) =>
          parseConditionRowMasked(part, i, nodes, ctx),
        ),
      }
    }
  }
  const andParts = splitTopLevel(s, '&&')
  if (andParts.length > 1) {
    return {
      combinator: 'and',
      rows: andParts.map((part, i) =>
        parseConditionRowMasked(part, i, nodes, ctx),
      ),
    }
  }
  return {
    combinator: 'and',
    rows: [parseConditionRowMasked(s, 0, nodes, ctx)],
  }
}

function hasTopLevelBinaryOp(text: string): boolean {
  const ops = [
    '||',
    '&&',
    '==',
    '!=',
    '>=',
    '<=',
    '>',
    '<',
    ';',
    '+',
    '-',
    '*',
    '/',
    '%',
  ]
  return ops.some((op) => splitTopLevel(text, op).length > 1)
}

function addConditionNode(row: ConditionRow, ctx: ImportRuleCtx): string {
  const idx = ctx.conditions.length
  const id = ctx.allocId()
  ctx.legacyIdMap.set(`r${ctx.ruleIndex}:cond:${idx}`, id)
  ctx.conditions.push({
    id,
    category: 'condition',
    pos: { x: 0, y: 0 },
    kind: 'condition',
    row,
  })
  return id
}

function addLogicGateNode(
  op: LogicGateOp,
  inputIds: string[],
  ctx: ImportRuleCtx,
): string {
  const idx = ctx.logicGates.length
  const id = ctx.allocId()
  ctx.legacyIdMap.set(`r${ctx.ruleIndex}:gate:${idx}`, id)
  ctx.logicGates.push({
    node: {
      id,
      category: 'logic_gate',
      pos: { x: 0, y: 0 },
      kind: 'logic_gate',
      op,
      inputCount: op === 'not' ? 1 : Math.max(2, inputIds.length),
    },
    inputIds,
  })
  return id
}

function parseBoolTreeMasked(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
): string {
  const s = stripOuterParens(rawText)

  if (splitTopLevel(s, ';').length > 1) {
    return addConditionNode(
      {
        kind: 'expr',
        id: 'row-0',
        xml: serializePiecesToXml(unmaskToPieces(rawText.trim(), nodes)),
      },
      ctx,
    )
  }

  const orParts = splitTopLevel(s, '||')
  if (orParts.length > 1 && orParts.every((p) => p !== '')) {
    const childIds = orParts.map((part) =>
      parseBoolTreeMasked(part, nodes, ctx),
    )
    return addLogicGateNode('or', childIds, ctx)
  }

  const andParts = splitTopLevel(s, '&&')
  if (andParts.length > 1 && andParts.every((p) => p !== '')) {
    const childIds = andParts.map((part) =>
      parseBoolTreeMasked(part, nodes, ctx),
    )
    return addLogicGateNode('and', childIds, ctx)
  }

  if (s.startsWith('!') && !s.startsWith('!=')) {
    const rest = s.slice(1).trim()
    if (
      rest !== '' &&
      (isSingleBalancedParens(rest) || !hasTopLevelBinaryOp(rest))
    ) {
      const childId = parseBoolTreeMasked(rest, nodes, ctx)
      return addLogicGateNode('not', [childId], ctx)
    }
  }

  const row = parseConditionRowMasked(s, 0, nodes, ctx)
  return addConditionNode(row, ctx)
}

function isStructuredConditionExpr(
  value: unknown,
): value is
  | { op: 'leaf'; expr: string }
  | { op: 'not'; item: ConditionExpr }
  | { op: 'and' | 'or'; items: ConditionExpr[] } {
  if (!value || typeof value !== 'object') return false
  const rec = value as Record<string, unknown>
  if (rec.op === 'leaf') return typeof rec.expr === 'string'
  if (rec.op === 'not') return rec.item !== undefined
  if (rec.op === 'and' || rec.op === 'or') return Array.isArray(rec.items)
  return false
}

function importSingleCondition(
  cond: ConditionExpr,
  ctx: ImportRuleCtx,
): string {
  if (isConditionExprNode(cond) || isStructuredConditionExpr(cond)) {
    if (cond.op === 'leaf') {
      return importSingleCondition(cond.expr, ctx)
    }
    if (cond.op === 'not') {
      const innerId = importSingleCondition(cond.item, ctx)
      return addLogicGateNode('not', [innerId], ctx)
    }
    const itemIds = cond.items.map((item) => importSingleCondition(item, ctx))
    if (itemIds.length === 0) {
      return addConditionNode(createEmptyConditionRow(0), ctx)
    }
    if (itemIds.length === 1) return itemIds[0]
    return addLogicGateNode(cond.op, itemIds, ctx)
  }
  if (typeof cond !== 'string') {
    return addConditionNode(createEmptyConditionRow(0), ctx)
  }
  const parsed = parseExpressionXml(cond)
  if (parsed.kind === 'empty') {
    return addConditionNode(createEmptyConditionRow(0), ctx)
  }
  if (parsed.kind !== 'code') {
    return addConditionNode({ kind: 'expr', id: 'row-0', xml: cond }, ctx)
  }
  const masked = maskPieces(parsed.pieces)
  return parseBoolTreeMasked(masked.text, masked.nodes, ctx)
}

export function importRuleConditions(
  conds: readonly ConditionExpr[],
  ctx: ImportRuleCtx,
): string[] {
  if (conds.length === 0) return []

  const entryRootIds = conds.map((cond) => importSingleCondition(cond, ctx))

  if (entryRootIds.length === 1) return entryRootIds
  const flattenedInputs: string[] = []
  const droppedGateIds = new Set<string>()
  for (const rootId of entryRootIds) {
    const gate = ctx.logicGates.find((g) => g.node.id === rootId)
    if (gate?.node.op === 'and') {
      flattenedInputs.push(...gate.inputIds)
      droppedGateIds.add(gate.node.id)
    } else {
      flattenedInputs.push(rootId)
    }
  }
  if (droppedGateIds.size > 0) {
    ctx.logicGates = ctx.logicGates.filter(
      (g) => !droppedGateIds.has(g.node.id),
    )
  }
  return [addLogicGateNode('and', flattenedInputs, ctx)]
}

export function decompileSlotXml(xml: string, ctx: ImportRuleCtx): SlotValue {
  const parsed = parseExpressionXml(xml)
  if (parsed.kind === 'empty') return { kind: 'empty' }
  if (parsed.kind === 'invalid') return { kind: 'expr', xml }
  if (parsed.kind === 'template') {
    const segments: TemplateSegment[] = parsed.parts.map((part) => {
      if (part.kind === 'text') return { kind: 'text', text: part.text }
      if (part.kind === 'value') {
        const { of, ...cleanAttrs } = part.attrs
        return {
          kind: 'ref',
          ref: {
            kind: 'page_value',
            attrs: cleanAttrs,
            ...(of ? { of: of as ChangeOf } : {}),
          },
        }
      }
      if (part.kind === 'item') {
        return {
          kind: 'ref',
          ref: {
            kind: 'item_field',
            item: ctx.itemName,
            ...(part.attrs.column ? { column: part.attrs.column } : {}),
            ...(part.attrs.field ? { field: part.attrs.field } : {}),
            ...(part.attrs.of === 'old' ? { old: true } : {}),
          },
        }
      }
      const masked = maskPieces(part.pieces)
      const ref = tryParseValueRef(masked.text, masked.nodes, ctx)
      if (ref) return { kind: 'ref', ref }
      return { kind: 'expr', xml: serializePiecesToXml(part.pieces) }
    })
    return { kind: 'template', segments }
  }
  const masked = maskPieces(parsed.pieces)
  return parseSlotMasked(masked.text, masked.nodes, ctx)
}

export function importCallAction(
  action: Extract<RuleActionDraft, { kind: 'call' }>,
  id: string,
  parentLoopId: string | undefined,
  ctx: ImportRuleCtx,
): CallNode {
  const parsed = parseExpressionXml(action.value)
  if (parsed.kind === 'code') {
    const masked = maskPieces(parsed.pieces)
    const call =
      /^(\uE000\d+\uE001)\.([A-Za-z_][A-Za-z0-9_]*)\(([\s\S]*)\)$/.exec(
        masked.text,
      )
    if (call) {
      const pluginNode = singleNode(call[1], masked.nodes)
      if (pluginNode?.kind === 'plugin') {
        const argTexts =
          call[3].trim() === '' ? [] : splitTopLevel(call[3], ',')
        return {
          id,
          category: 'plugin',
          pos: { x: 0, y: 0 },
          ...(parentLoopId ? { parentLoopId } : {}),
          kind: 'call',
          pluginInstallationId: pluginNode.id,
          functionName: call[2],
          args: argTexts.map((a) => parseSlotMasked(a, masked.nodes, ctx)),
          as: action.as,
        }
      }
    }
  }
  return {
    id,
    category: 'plugin',
    pos: { x: 0, y: 0 },
    ...(parentLoopId ? { parentLoopId } : {}),
    kind: 'call',
    pluginInstallationId: '',
    functionName: '',
    args: [],
    as: action.as,
    rawXml: action.value,
  }
}
