/**
 * Decompiles a stored shape-2 `RulesDraft` into an interactive Flow Data-Graph
 * v2 `FlowGraph` with left-side `ValueSourceNode` blocks, atomic single-predicate
 * `ConditionNode` blocks, explicit `AND`/`OR`/`NOT` `LogicGateNode` trees,
 * converging multi-trigger shared branches, chained Transform blocks, For-Each
 * loops, Actions, and Plugin Calls (DR-0076, FR-AUTO-229–FR-AUTO-236).
 *
 * Preserves arbitrary hand-written Rhai losslessly in `expr` mode and retains
 * persisted manual `ui.nodes` coordinates across reload.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import { handleType, scheduleFromTrigger } from './automations'
import {
  type AggregateOp,
  actionNodeId,
  type CallNode,
  type ChangeOf,
  type ConditionGroup,
  type ConditionNode,
  type ConditionOperator,
  type ConditionRow,
  computeTransformOutputType,
  conditionNodeId,
  createEmptyConditionRow,
  type FlowGraph,
  type FlowLane,
  type FlowNode,
  type ForEachNode,
  finalizeGraph,
  findVariableByAttrs,
  type LogicGateNode,
  type LogicGateOp,
  logicGateNodeId,
  loopBodyNodeId,
  type MathOp,
  type SlotValue,
  type StringOp,
  type TemplateSegment,
  type TransformConfig,
  type TransformNode,
  type TriggerEvent,
  transformNodeId,
  triggerNodeId,
  type ValueRef,
} from './flowGraph'
import {
  type RuleActionDraft,
  type RulesDraft,
  sanitizeFlowUi,
} from './rulesDraft'

// ---------------------------------------------------------------------------
// Linear XML parser for `<expression v="1">` documents
// ---------------------------------------------------------------------------

type XmlPiece =
  | { kind: 'text'; text: string }
  | { kind: 'value'; attrs: Record<string, string> }
  | { kind: 'column'; id: string }
  | { kind: 'user'; id: string }
  | { kind: 'item'; attrs: Record<string, string> }

type XmlTemplatePart =
  | { kind: 'text'; text: string }
  | { kind: 'value'; attrs: Record<string, string> }
  | { kind: 'item'; attrs: Record<string, string> }
  | { kind: 'code'; pieces: XmlPiece[] }

type ParsedXml =
  | { kind: 'empty' }
  | { kind: 'code'; pieces: XmlPiece[] }
  | { kind: 'template'; parts: XmlTemplatePart[] }
  | { kind: 'invalid' }

function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g,
    (_, entity: string) => {
      switch (entity) {
        case 'amp':
          return '&'
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        default:
          if (entity.startsWith('#x')) {
            return String.fromCodePoint(Number.parseInt(entity.slice(2), 16))
          }
          return String.fromCodePoint(Number.parseInt(entity.slice(1), 10))
      }
    },
  )
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  const re = /([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*"([^"]*)"/g
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    attrs[m[1]] = decodeXmlEntities(m[2])
  }
  return attrs
}

function parseCodePieces(inner: string): XmlPiece[] | null {
  const pieces: XmlPiece[] = []
  let i = 0
  while (i < inner.length) {
    const lt = inner.indexOf('<', i)
    if (lt < 0) {
      pieces.push({ kind: 'text', text: decodeXmlEntities(inner.slice(i)) })
      break
    }
    if (lt > i) {
      pieces.push({ kind: 'text', text: decodeXmlEntities(inner.slice(i, lt)) })
    }
    const gt = inner.indexOf('/>', lt)
    if (gt < 0) return null
    const tagBody = inner.slice(lt + 1, gt).trim()
    const space = tagBody.search(/\s/)
    const name = space < 0 ? tagBody : tagBody.slice(0, space)
    const attrs = space < 0 ? {} : parseAttrs(tagBody.slice(space + 1))
    if (name === 'value') pieces.push({ kind: 'value', attrs })
    else if (name === 'column' && attrs.id) {
      pieces.push({ kind: 'column', id: attrs.id })
    } else if (name === 'user' && attrs.id) {
      pieces.push({ kind: 'user', id: attrs.id })
    } else if (name === 'item') pieces.push({ kind: 'item', attrs })
    else return null
    i = gt + 2
  }
  return pieces
}

function parseExpressionXml(xml: string): ParsedXml {
  const trimmed = xml.trim()
  if (trimmed === '' || trimmed === '<expression v="1"/>') {
    return { kind: 'empty' }
  }
  const root = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(trimmed)
  if (!root) return { kind: 'invalid' }
  const inner = root[1]
  if (inner === '<template/>') return { kind: 'template', parts: [] }
  const tpl = /^<template>([\s\S]*)<\/template>$/.exec(inner)
  if (tpl) {
    const body = tpl[1]
    const parts: XmlTemplatePart[] = []
    let i = 0
    while (i < body.length) {
      const lt = body.indexOf('<', i)
      if (lt < 0) {
        parts.push({ kind: 'text', text: decodeXmlEntities(body.slice(i)) })
        break
      }
      if (lt > i) {
        parts.push({ kind: 'text', text: decodeXmlEntities(body.slice(i, lt)) })
      }
      if (body.startsWith('<code>', lt)) {
        const close = body.indexOf('</code>', lt + 6)
        if (close < 0) return { kind: 'invalid' }
        const codePieces = parseCodePieces(body.slice(lt + 6, close))
        if (!codePieces) return { kind: 'invalid' }
        parts.push({ kind: 'code', pieces: codePieces })
        i = close + 7
        continue
      }
      const gt = body.indexOf('/>', lt)
      if (gt < 0) return { kind: 'invalid' }
      const tagBody = body.slice(lt + 1, gt).trim()
      const space = tagBody.search(/\s/)
      const name = space < 0 ? tagBody : tagBody.slice(0, space)
      const attrs = space < 0 ? {} : parseAttrs(tagBody.slice(space + 1))
      if (name === 'value') parts.push({ kind: 'value', attrs })
      else if (name === 'item') parts.push({ kind: 'item', attrs })
      else return { kind: 'invalid' }
      i = gt + 2
    }
    return { kind: 'template', parts }
  }
  const pieces = parseCodePieces(inner)
  return pieces ? { kind: 'code', pieces } : { kind: 'invalid' }
}

function serializePiecesToXml(pieces: readonly XmlPiece[]): string {
  const esc = (s: string) =>
    s
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll('\r', '&#xD;')
  const escAttr = (s: string) =>
    esc(s).replaceAll('\t', '&#x9;').replaceAll('\n', '&#xA;')
  const tag = (name: string, attrs: Record<string, string>) => {
    const pairs = Object.entries(attrs)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => ` ${k}="${escAttr(v)}"`)
      .join('')
    return `<${name}${pairs}/>`
  }
  const inner = pieces
    .map((p) => {
      if (p.kind === 'text') return esc(p.text)
      if (p.kind === 'value') return tag('value', p.attrs)
      if (p.kind === 'column') return tag('column', { id: p.id })
      if (p.kind === 'user') return tag('user', { id: p.id })
      return tag('item', p.attrs)
    })
    .join('')
  return inner.trim() === '' ? '' : `<expression v="1">${inner}</expression>`
}

// ---------------------------------------------------------------------------
// Token-level structural utilities (respecting strings, parens, and nodes)
// ---------------------------------------------------------------------------

/** Replaces XML leaf nodes with sentinel tokens `\uE000N\uE001` so standard string splitting never breaks inside node attributes. */
interface MaskedExpr {
  text: string
  nodes: XmlPiece[]
}

function maskPieces(pieces: readonly XmlPiece[]): MaskedExpr {
  const nodes: XmlPiece[] = []
  let text = ''
  for (const piece of pieces) {
    if (piece.kind === 'text') {
      text += piece.text
    } else {
      const idx = nodes.length
      nodes.push(piece)
      text += `\uE000${idx}\uE001`
    }
  }
  return { text: text.trim(), nodes }
}

function unmaskToPieces(
  maskedText: string,
  nodes: readonly XmlPiece[],
): XmlPiece[] {
  const out: XmlPiece[] = []
  const re = /\uE000(\d+)\uE001/g
  let last = 0
  for (let m = re.exec(maskedText); m !== null; m = re.exec(maskedText)) {
    if (m.index > last) {
      out.push({ kind: 'text', text: maskedText.slice(last, m.index) })
    }
    const node = nodes[Number(m[1])]
    if (node) out.push(node)
    last = m.index + m[0].length
  }
  if (last < maskedText.length) {
    out.push({ kind: 'text', text: maskedText.slice(last) })
  }
  return out
}

function isSingleBalancedParens(text: string): boolean {
  const s = text.trim()
  if (s.length <= 2 || !s.startsWith('(') || !s.endsWith(')')) return false
  let depth = 0
  let inStr: string | null = null
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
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
      if (depth === 0 && i < s.length - 1) return false
    }
  }
  return depth === 0
}

/** Strips redundant balanced outer parentheses `( ... )`, preserving unit `()`. */
function stripOuterParens(text: string): string {
  let s = text.trim()
  while (isSingleBalancedParens(s)) {
    s = s.slice(1, -1).trim()
  }
  return s
}

/** Splits `text` on a top-level delimiter (outside quotes, parens, brackets, braces). */
function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = []
  let start = 0
  let paren = 0
  let brace = 0
  let bracket = 0
  let inStr: string | null = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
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
    else if (ch === ')') paren -= 1
    else if (ch === '{') brace += 1
    else if (ch === '}') brace -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket -= 1
    else if (
      paren === 0 &&
      brace === 0 &&
      bracket === 0 &&
      text.startsWith(delimiter, i)
    ) {
      parts.push(text.slice(start, i).trim())
      i += delimiter.length - 1
      start = i + 1
    }
  }
  parts.push(text.slice(start).trim())
  return parts
}

function unquoteRhaiString(raw: string): string | null {
  const s = raw.trim()
  if (s.length < 2 || !s.startsWith('"') || !s.endsWith('"')) return null
  let out = ''
  for (let i = 1; i < s.length - 1; i += 1) {
    const ch = s[i]
    if (ch === '\\') {
      i += 1
      if (i >= s.length - 1) return null
      const esc = s[i]
      if (esc === 'n') out += '\n'
      else if (esc === 'r') out += '\r'
      else if (esc === 't') out += '\t'
      else out += esc
    } else if (ch === '"') {
      return null
    } else {
      out += ch
    }
  }
  return out
}

function singleNode(text: string, nodes: readonly XmlPiece[]): XmlPiece | null {
  const m = /^\uE000(\d+)\uE001$/.exec(text.trim())
  return m ? (nodes[Number(m[1])] ?? null) : null
}

// ---------------------------------------------------------------------------
// Header / Trigger decompilation
// ---------------------------------------------------------------------------

function parseDurationMinutes(raw: string): number | null {
  const s = raw.trim()
  const unitMinutes: Record<string, number> = {
    minute: 1,
    hour: 60,
    day: 1440,
    week: 10080,
  }
  const simple = /^time\.(minute|hour|day|week)$/.exec(s)
  if (simple) return unitMinutes[simple[1]]
  const mult = /^(\d+)\s*\*\s*time\.(minute|hour|day|week)$/.exec(s)
  if (mult) return Number.parseInt(mult[1], 10) * unitMinutes[mult[2]]
  return null
}

function decompileSingleEvent(
  eventText: string,
  nodes: readonly XmlPiece[],
): TriggerEvent {
  const rawXml = serializePiecesToXml(unmaskToPieces(eventText, nodes))
  const s = eventText.trim()

  // Schedule calls: every(...), schedule(...), at(...)
  const callMatch = /^(every|schedule|at)\(([\s\S]*)\)$/.exec(s)
  if (callMatch) {
    const fn = callMatch[1]
    const args = splitTopLevel(callMatch[2], ',')
    if (fn === 'every' && args.length === 1) {
      const minutes = parseDurationMinutes(args[0])
      if (minutes !== null) {
        return {
          kind: 'schedule',
          schedule: scheduleFromTrigger({
            kind: 'schedule',
            every_minutes: minutes,
          }),
        }
      }
    } else if (fn === 'schedule' && (args.length === 1 || args.length === 2)) {
      const cron = unquoteRhaiString(args[0])
      const tz = args[1] ? unquoteRhaiString(args[1]) : 'UTC'
      if (cron !== null && tz !== null) {
        return {
          kind: 'schedule',
          schedule: scheduleFromTrigger({
            kind: 'schedule',
            cron,
            time_zone: tz,
          }),
        }
      }
    } else if (fn === 'at' && (args.length === 1 || args.length === 2)) {
      const dateTime = unquoteRhaiString(args[0])
      const tz = args[1] ? unquoteRhaiString(args[1]) : 'UTC'
      if (dateTime !== null && tz !== null) {
        const at = dateTime.trim().replace(' ', 'T')
        return {
          kind: 'schedule',
          schedule: scheduleFromTrigger({
            kind: 'schedule',
            at,
            time_zone: tz,
          }),
        }
      }
    }
    return { kind: 'expr', xml: rawXml }
  }

  // Value/Column/Field/Key change event: `<value/>[.<col/> | .field | .k1.k2].(changed|added|removed)`
  const evMatch = /^([\s\S]+)\.(changed|added|removed)$/.exec(s)
  if (evMatch) {
    const event = evMatch[2] as 'changed' | 'added' | 'removed'
    const segments = splitTopLevel(evMatch[1], '.')
    const head = singleNode(segments[0], nodes)
    if (head?.kind === 'value') {
      const { of: _, ...cleanAttrs } = head.attrs
      if (segments.length === 1) {
        return { kind: 'value_change', attrs: cleanAttrs, event }
      }
      if (segments.length === 2) {
        const secondNode = singleNode(segments[1], nodes)
        if (secondNode?.kind === 'column') {
          return {
            kind: 'value_change',
            attrs: cleanAttrs,
            column: secondNode.id,
            event,
          }
        }
        if (segments[1] === 'checked' || segments[1] === 'label') {
          return {
            kind: 'value_change',
            attrs: cleanAttrs,
            field: segments[1],
            event,
          }
        }
      }
      if (
        segments.slice(1).every((seg) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg))
      ) {
        return {
          kind: 'value_change',
          attrs: cleanAttrs,
          keys: segments.slice(1),
          event,
        }
      }
    }
  }

  return { kind: 'expr', xml: rawXml }
}

export function decompileHeader(xml: string): TriggerEvent[] {
  const parsed = parseExpressionXml(xml)
  if (parsed.kind === 'empty') return []
  if (parsed.kind !== 'code') return [{ kind: 'expr', xml }]
  const masked = maskPieces(parsed.pieces)
  if (masked.text === '') return []
  return splitTopLevel(masked.text, ',')
    .filter((part) => part !== '')
    .map((part) => decompileSingleEvent(part, masked.nodes))
}

// ---------------------------------------------------------------------------
// Expression / Pipeline / Boolean Tree / Slot decompilation
// ---------------------------------------------------------------------------

interface DecompileLaneCtx {
  laneIndex: number
  conditions: ConditionNode[]
  logicGates: LogicGateNode[]
  transforms: TransformNode[]
  transformByKey: Map<string, string>
  callAliases: Set<string>
  itemName: string
  lambdaItem?: string
  values?: ExpressionValues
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
  ctx: DecompileLaneCtx,
): ValueRef {
  const existing = ctx.transformByKey.get(key)
  if (existing) return { kind: 'transform_output', nodeId: existing }
  const idx = ctx.transforms.length
  const id = transformNodeId(ctx.laneIndex, idx)
  const node: TransformNode = {
    id,
    laneIndex: ctx.laneIndex,
    category: 'transform',
    orderIndex: idx,
    kind: 'transform',
    config,
    outputType: { type: 'any' },
  }
  ctx.transforms.push(node)
  ctx.transformByKey.set(key, id)
  return { kind: 'transform_output', nodeId: id }
}

/** Tries to parse a direct `ValueRef` (including Stage 3 `#Table.#Col`, `.filter()`, `.<agg>()`, `string_op`, `math`/`clamp`, `date_calc`). */
function tryParseValueRef(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: DecompileLaneCtx,
): ValueRef | null {
  const s = stripOuterParens(rawText)
  if (s === 'today' || s === 'now') return { kind: 'clock', which: s }

  // Direct leaf `<value .../>` or `<item .../>`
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

  // Lambda item field: `row.<column id="..."/>`, `row.checked`, or `old(row.<col/>)`
  if (ctx.lambdaItem) {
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
  }

  // Plugin call result alias (`res` or `res.field`)
  const callHit =
    /^([A-Za-z_][A-Za-z0-9_]*)(?:\.([A-Za-z_][A-Za-z0-9_]*))?$/.exec(s)
  if (callHit && ctx.callAliases.has(callHit[1])) {
    return {
      kind: 'call_result',
      alias: callHit[1],
      ...(callHit[2] ? { field: callHit[2] } : {}),
    }
  }

  // Math clamp function call: `clamp(left, min, max)`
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

  // Date calc: `time.since(<base>)`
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

  // Postfix method call: `<receiver>.<method>(<args>)`
  const methodSplit = splitTrailingMethodCall(s)
  if (methodSplit) {
    const { receiver, method, argsText } = methodSplit
    // Unary text transforms: `.trim()`, `.lower()`, `.upper()`, `.length()`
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
    // Unary math: `.round()`, `.floor()`, `.ceil()`, `.abs()`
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
    // Method-form clamp: `<receiver>.clamp(min, max)`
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
    // Date format: `<base>.format("...")`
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
    // Filter Rows: `<source>.filter(|row| <pred>)`
    if (method === 'filter') {
      const lambda = /^\|\s*([A-Za-z_][A-Za-z0-9_]*)\s*\|\s*([\s\S]+)$/.exec(
        argsText.trim(),
      )
      if (lambda) {
        const source = tryParseValueRef(receiver, nodes, ctx)
        if (source) {
          const predicate = parseConditionGroupMasked(lambda[2], nodes, {
            ...ctx,
            lambdaItem: lambda[1],
          })
          return registerTransform(
            {
              kind: 'filter_rows',
              source,
              itemName: lambda[1],
              predicate,
            },
            `filter:${s}`,
            ctx,
          )
        }
      }
    }

    // Column / List aggregation: `<source>[.<col/> | .field].<op>([arg])` or `<source>.(all|any)(|x| x.<col|field>)`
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

  // Dotted page_value: `<value/>.<column id="..."/>`, `<value/>.checked`, `<value/>.k1.k2`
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

  // Date arithmetic: `base + amt * time.day | time.hour`, `base - amt * time.day`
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

  // Binary math: `left + right`, `left - right`, `left * right`, `left / right`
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
        const left = parseSlotMasked(parts[0], nodes, ctx)
        const right = parseSlotMasked(parts[1], nodes, ctx)
        if (
          left.kind !== 'expr' &&
          right.kind !== 'expr' &&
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

function lastTopLevelDot(text: string): number {
  let paren = 0
  let brace = 0
  let bracket = 0
  let inStr: string | null = null
  let found = -1
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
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
      if (ch === inStr && text[i - 1] !== '\\') inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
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

function parseSlotMasked(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: DecompileLaneCtx,
): SlotValue {
  const s = stripOuterParens(rawText)
  if (s === '') return { kind: 'empty' }
  if (s === '()') return { kind: 'clear' }
  if (s === 'true' || s === 'false') {
    return { kind: 'literal', valueType: 'boolean', value: s === 'true' }
  }
  if (/^-?\d+$/.test(s)) {
    return {
      kind: 'literal',
      valueType: 'integer',
      value: Number.parseInt(s, 10),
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

  // If / Else conditional value: `if <cond> { <whenTrue> } else { <whenFalse> }`
  const condVal = parseConditionalValue(s, nodes, ctx)
  if (condVal) return condVal

  const ref = tryParseValueRef(s, nodes, ctx)
  if (ref) return { kind: 'ref', ref }

  return {
    kind: 'expr',
    xml: serializePiecesToXml(unmaskToPieces(rawText.trim(), nodes)),
  }
}

function parseConditionalValue(
  s: string,
  nodes: readonly XmlPiece[],
  ctx: DecompileLaneCtx,
): SlotValue | null {
  if (!s.startsWith('if ')) return null
  let paren = 0
  let inStr: string | null = null
  let firstOpen = -1
  for (let i = 3; i < s.length; i += 1) {
    const ch = s[i]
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
    else if (ch === ')') paren -= 1
    else if (ch === '{' && paren === 0) {
      firstOpen = i
      break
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

function matchingBrace(s: string, openIndex: number): number {
  let depth = 0
  let inStr: string | null = null
  for (let i = openIndex; i < s.length; i += 1) {
    const ch = s[i]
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
      if (depth === 0) return i
    }
  }
  return -1
}

function isListOperand(slot: SlotValue, ctx: DecompileLaneCtx): boolean {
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
          hit.exprValue.type === 'checklist'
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
  ctx: DecompileLaneCtx,
): ConditionRow {
  const s = stripOuterParens(rawText)
  const id = `row-${index}`

  // Multi-statement expressions always remain lossless `expr` rows
  if (splitTopLevel(s, ';').length > 1) {
    return {
      kind: 'expr',
      id,
      xml: serializePiecesToXml(unmaskToPieces(rawText.trim(), nodes)),
    }
  }

  // Method predicates: `.is_empty()`, `.is_set()`, `.contains(x)`, `.starts_with(x)`, `.ends_with(x)`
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

  // Binary comparison operators (longest first so `>=`, `<=`, `==`, `!=` win over `>`, `<`)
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

/** Used for `filter_rows` predicates and `If / Else` conditional value slots. */
function parseConditionGroupMasked(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: DecompileLaneCtx,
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

function addConditionNode(row: ConditionRow, ctx: DecompileLaneCtx): string {
  const idx = ctx.conditions.length
  const id = conditionNodeId(ctx.laneIndex, idx)
  ctx.conditions.push({
    id,
    laneIndex: ctx.laneIndex,
    category: 'condition',
    orderIndex: idx,
    kind: 'condition',
    row,
  })
  return id
}

function addLogicGateNode(
  op: LogicGateOp,
  inputs: string[],
  ctx: DecompileLaneCtx,
): string {
  const idx = ctx.logicGates.length
  const id = logicGateNodeId(ctx.laneIndex, idx)
  ctx.logicGates.push({
    id,
    laneIndex: ctx.laneIndex,
    category: 'logic_gate',
    orderIndex: idx,
    kind: 'logic_gate',
    op,
    inputs,
  })
  return id
}

/**
 * Recursively parses a boolean condition expression into atomic `ConditionNode`s
 * and explicit `AND`/`OR`/`NOT` `LogicGateNode`s (respecting Rhai precedence:
 * `||` < `&&` < unary `!` < comparison/predicate).
 */
function parseBoolTreeMasked(
  rawText: string,
  nodes: readonly XmlPiece[],
  ctx: DecompileLaneCtx,
): string {
  const s = stripOuterParens(rawText)

  // Multi-statement Rhai blocks stay lossless as a single Expression ConditionNode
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

  // 1. Lowest precedence: top-level `||` -> `OR` gate
  const orParts = splitTopLevel(s, '||')
  if (orParts.length > 1 && orParts.every((p) => p !== '')) {
    const childIds = orParts.map((part) =>
      parseBoolTreeMasked(part, nodes, ctx),
    )
    return addLogicGateNode('or', childIds, ctx)
  }

  // 2. Next precedence: top-level `&&` -> `AND` gate
  const andParts = splitTopLevel(s, '&&')
  if (andParts.length > 1 && andParts.every((p) => p !== '')) {
    const childIds = andParts.map((part) =>
      parseBoolTreeMasked(part, nodes, ctx),
    )
    return addLogicGateNode('and', childIds, ctx)
  }

  // 3. Prefix unary `!` -> `NOT` gate (only when `!` applies to the entire expression)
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

  // 4. Atomic predicate -> single `ConditionNode`
  const row = parseConditionRowMasked(s, 0, nodes, ctx)
  return addConditionNode(row, ctx)
}

function decompileRuleConditions(
  condXmls: readonly string[],
  ctx: DecompileLaneCtx,
): void {
  if (condXmls.length === 0) return

  const entryRootIds: string[] = []
  for (const xml of condXmls) {
    const parsed = parseExpressionXml(xml)
    if (parsed.kind === 'empty') {
      entryRootIds.push(addConditionNode(createEmptyConditionRow(0), ctx))
    } else if (parsed.kind !== 'code') {
      entryRootIds.push(
        addConditionNode({ kind: 'expr', id: 'row-0', xml }, ctx),
      )
    } else {
      const masked = maskPieces(parsed.pieces)
      entryRootIds.push(parseBoolTreeMasked(masked.text, masked.nodes, ctx))
    }
  }

  // Multiple `rule.if` entries are implicitly ANDed -> materialize ONE explicit top-level `Match All (AND)` gate
  if (entryRootIds.length > 1) {
    const flattenedInputs: string[] = []
    const droppedGateIds = new Set<string>()
    for (const rootId of entryRootIds) {
      const gate = ctx.logicGates.find((g) => g.id === rootId)
      if (gate?.op === 'and') {
        flattenedInputs.push(...gate.inputs)
        droppedGateIds.add(gate.id)
      } else {
        flattenedInputs.push(rootId)
      }
    }
    if (droppedGateIds.size > 0) {
      ctx.logicGates = ctx.logicGates.filter((g) => !droppedGateIds.has(g.id))
      // Compact remaining gate IDs and update any nested references
      const gateRemap = new Map<string, string>()
      ctx.logicGates.forEach((g, idx) => {
        const nextId = logicGateNodeId(ctx.laneIndex, idx)
        gateRemap.set(g.id, nextId)
        g.id = nextId
        g.orderIndex = idx
      })
      for (const g of ctx.logicGates) {
        g.inputs = g.inputs.map((id) => gateRemap.get(id) ?? id)
      }
      const remappedInputs = flattenedInputs.map(
        (id) => gateRemap.get(id) ?? id,
      )
      addLogicGateNode('and', remappedInputs, ctx)
    } else {
      addLogicGateNode('and', flattenedInputs, ctx)
    }
  }
}

function decompileSlotXml(xml: string, ctx: DecompileLaneCtx): SlotValue {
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

function decompileCallAction(
  action: Extract<RuleActionDraft, { kind: 'call' }>,
  id: string,
  laneIndex: number,
  orderIndex: number,
  parentLoopId: string | undefined,
  ctx: DecompileLaneCtx,
): CallNode {
  const parsed = parseExpressionXml(action.value)
  if (parsed.kind === 'code') {
    const masked = maskPieces(parsed.pieces)
    const call =
      /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)\(([\s\S]*)\)$/.exec(
        masked.text,
      )
    if (call) {
      const argTexts = call[3].trim() === '' ? [] : splitTopLevel(call[3], ',')
      return {
        id,
        laneIndex,
        category: 'plugin',
        parentLoopId,
        orderIndex,
        kind: 'call',
        pluginAlias: call[1],
        functionName: call[2],
        args: argTexts.map((a) => parseSlotMasked(a, masked.nodes, ctx)),
        as: action.as,
      }
    }
  }
  return {
    id,
    laneIndex,
    category: 'plugin',
    parentLoopId,
    orderIndex,
    kind: 'call',
    pluginAlias: '',
    functionName: '',
    args: [],
    as: action.as,
    rawXml: action.value,
  }
}

/** Canonical identity key of a `value_change` trigger event's target value (ignoring `of`). */
function triggerEventValueKey(ev: TriggerEvent): string | null {
  if (ev.kind !== 'value_change') return null
  const entries = Object.entries(ev.attrs)
    .filter(([k, v]) => k !== 'of' && v !== '')
    .sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) return null
  return entries.map(([k, v]) => `${k}=${v}`).join('&')
}

/**
 * Decompiles a shape-2 `RulesDraft` into an interactive visual Flow Data-Graph v2:
 * - Keeps multi-event `value_change` headers watching the SAME value on ONE exclusive
 *   `TriggerNode` (preserving Rust `Header::scope`), while splitting distinct values or
 *   schedules/expressions into converging `TriggerNode` blocks.
 * - Reconstructs atomic `ConditionNode`s and `AND`/`OR`/`NOT` `LogicGateNode` trees.
 * - Extracts chained `TransformNode`s (`filter_rows`, `column_aggregate`, `math`/`clamp`, `date_calc`, `string_op`).
 * - Auto-materializes deduplicated left-side `ValueSourceNode` blocks and typed wires via `finalizeGraph`.
 * - Restores persisted manual `ui.nodes` coordinates across reload.
 */
export function decompileRulesToFlow(
  draft: RulesDraft,
  values?: ExpressionValues,
  watches: readonly string[] = [],
  catalog?: PluginCatalog | null,
): FlowGraph {
  const isFormula =
    draft.rules.length === 1 &&
    draft.rules[0].on.trim() === '' &&
    draft.rules[0].if.length === 0 &&
    draft.rules[0].actions.length > 0 &&
    draft.rules[0].actions.every((a) => a.kind === 'set')

  const nodes: Record<string, FlowNode> = {}
  const lanes: FlowLane[] = []

  draft.rules.forEach((rule, laneIndex) => {
    const laneFormula = isFormula && laneIndex === 0
    const triggerNodeIds: string[] = []

    if (laneFormula) {
      const tId = triggerNodeId(laneIndex)
      nodes[tId] = {
        id: tId,
        laneIndex,
        category: 'formula',
        orderIndex: 0,
        kind: 'formula_source',
        watches: [...watches],
      }
      triggerNodeIds.push(tId)
    } else {
      const events = decompileHeader(rule.on)
      if (events.length <= 1) {
        const tId = triggerNodeId(laneIndex, 0)
        nodes[tId] = {
          id: tId,
          laneIndex,
          category: 'trigger',
          orderIndex: 0,
          kind: 'trigger',
          events,
        }
        triggerNodeIds.push(tId)
      } else {
        const groups: TriggerEvent[][] = []
        const byValueKey = new Map<string, TriggerEvent[]>()
        for (const ev of events) {
          const key = triggerEventValueKey(ev)
          if (key) {
            const existing = byValueKey.get(key)
            if (existing) {
              existing.push(ev)
              continue
            }
            const group = [ev]
            byValueKey.set(key, group)
            groups.push(group)
          } else {
            groups.push([ev])
          }
        }
        groups.forEach((groupEvents, trigIdx) => {
          const tId = triggerNodeId(laneIndex, trigIdx)
          nodes[tId] = {
            id: tId,
            laneIndex,
            category: 'trigger',
            orderIndex: trigIdx,
            kind: 'trigger',
            events: groupEvents,
          }
          triggerNodeIds.push(tId)
        })
      }
    }

    const ctx: DecompileLaneCtx = {
      laneIndex,
      conditions: [],
      logicGates: [],
      transforms: [],
      transformByKey: new Map(),
      callAliases: new Set(),
      itemName: 'item',
      values,
    }

    decompileRuleConditions(rule.if, ctx)

    const conditionNodeIds = ctx.conditions.map((c) => {
      nodes[c.id] = c
      return c.id
    })
    const logicGateNodeIds = ctx.logicGates.map((g) => {
      nodes[g.id] = g
      return g.id
    })

    const actionNodeIds: string[] = rule.actions.map((action, actIndex) => {
      const aId = actionNodeId(laneIndex, actIndex)
      if (action.kind === 'for_each') {
        const listSlot = decompileSlotXml(action.list, ctx)
        const loopCtx: DecompileLaneCtx = {
          ...ctx,
          itemName: action.item || 'item',
        }
        const bodyNodeIds: string[] = action.actions.map((inner, bodyIndex) => {
          const bId = loopBodyNodeId(laneIndex, actIndex, bodyIndex)
          if (inner.kind === 'call') {
            const cn = decompileCallAction(
              inner,
              bId,
              laneIndex,
              bodyIndex,
              aId,
              loopCtx,
            )
            if (cn.as.trim()) loopCtx.callAliases.add(cn.as.trim())
            nodes[bId] = cn
          } else if (inner.kind === 'set' || inner.kind === 'append') {
            nodes[bId] = {
              id: bId,
              laneIndex,
              category: 'action',
              parentLoopId: aId,
              orderIndex: bodyIndex,
              kind: inner.kind,
              target: inner.target,
              value: decompileSlotXml(inner.value, loopCtx),
            }
          }
          return bId
        })
        const loopNode: ForEachNode = {
          id: aId,
          laneIndex,
          category: 'for_each',
          orderIndex: actIndex,
          kind: 'for_each',
          list: listSlot,
          item: action.item || 'item',
          bodyNodeIds,
        }
        nodes[aId] = loopNode
        return aId
      }
      if (action.kind === 'call') {
        const cn = decompileCallAction(
          action,
          aId,
          laneIndex,
          actIndex,
          undefined,
          ctx,
        )
        if (cn.as.trim()) ctx.callAliases.add(cn.as.trim())
        nodes[aId] = cn
        return aId
      }
      nodes[aId] = {
        id: aId,
        laneIndex,
        category: 'action',
        orderIndex: actIndex,
        kind: action.kind,
        target: action.target,
        value: decompileSlotXml(action.value, ctx),
      }
      return aId
    })

    const transformNodeIds = ctx.transforms.map((tx) => {
      nodes[tx.id] = tx
      return tx.id
    })

    lanes.push({
      index: laneIndex,
      isFormula: laneFormula,
      triggerNodeId: triggerNodeIds[0] ?? triggerNodeId(laneIndex, 0),
      triggerNodeIds,
      valueSourceNodeIds: [],
      conditionNodeIds,
      logicGateNodeIds,
      transformNodeIds,
      actionNodeIds,
      scope: null,
      hasSchedule: false,
      hasPluginCall: false,
    })
  })

  const baseGraph: FlowGraph = {
    id: draft.id,
    name: draft.name,
    enabled: draft.enabled,
    mode: isFormula ? 'formula' : 'rules',
    lanes,
    nodes,
    edges: [],
    ui: sanitizeFlowUi(draft.ui) ?? { nodes: {} },
  }

  // Hydrate exact output types for all extracted transforms before edge materialization.
  if (values) {
    for (const node of Object.values(baseGraph.nodes)) {
      if (node.kind === 'transform') {
        node.outputType = computeTransformOutputType(
          node.config,
          baseGraph,
          values,
          catalog,
        )
      }
    }
  }

  return finalizeGraph(baseGraph, values, catalog)
}
