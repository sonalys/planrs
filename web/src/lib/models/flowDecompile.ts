/**
 * Graph-First hydration (`hydrateFlowGraph`) and one-time legacy shape-2
 * importer (`DR-0077`, `FR-AUTO-237`):
 *
 * - When `draft.flow` is present: deserializes `draft.flow` directly with
 *   ZERO code-to-graph reconstruction (preserving every stable node ID,
 *   coordinate, explicit wire, unconnected draft block, and custom topology).
 * - When `draft.flow` is absent (legacy shape-2 automation): performs a
 *   one-time import from `draft.rules` into explicit nodes (`n1`, `n2`, …)
 *   and explicit `exec`/`bool`/`data` edges, computes crisp 20px-grid Tidy
 *   positions, and migrates any legacy `draft.ui.nodes` coordinates.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import { handleType, scheduleFromTrigger } from './automations'
import {
  type AggregateOp,
  type CallNode,
  CHECKLIST_ENTRY_TYPE,
  type ChangeOf,
  type ConditionGroup,
  type ConditionNode,
  type ConditionOperator,
  type ConditionRow,
  createEmptyConditionRow,
  deserializeFlowGraph,
  type FlowEdge,
  type FlowGraph,
  type FlowNode,
  type ForEachNode,
  findLoopStartNode,
  findVariableByAttrs,
  isItemTarget,
  type LogicGateNode,
  type LogicGateOp,
  type MathOp,
  makeEdgeId,
  type ObjectTransformField,
  type RuleTarget,
  resolveMapListOutputType,
  resolveTransformOutputType,
  type SlotValue,
  type StringOp,
  type TemplateSegment,
  type TransformConfig,
  type TransformNode,
  type TriggerEvent,
  targetExpectedType,
  type ValueRef,
  type ValueSourceNode,
  valueRefCanonicalKey,
} from './flowCatalog'
import { computeTidyPositions } from './flowLayout'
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

function stripOuterParens(text: string): string {
  let s = text.trim()
  while (isSingleBalancedParens(s)) {
    s = s.slice(1, -1).trim()
  }
  return s
}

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
// One-time legacy shape-2 importer internals
// ---------------------------------------------------------------------------

interface ImportRuleCtx {
  ruleIndex: number
  allocId: () => string
  legacyIdMap: Map<string, string>
  conditions: ConditionNode[]
  logicGates: Array<{ node: LogicGateNode; inputIds: string[] }>
  transforms: TransformNode[]
  transformByKey: Map<string, string>
  callAliases: Set<string>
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
          // Merge inside map: `entry + #{ ... }`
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
          // Object literal inside map: `#{ ... }`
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
          // Extract inside map: `entry.<col>` or `entry.<field>`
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

  // Plugin query: `alias.fn(arg0, arg1)` or `alias.fn(arg0, arg1).field`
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
  if (
    pqSplit &&
    /^[A-Za-z_][A-Za-z0-9_]*$/.test(pqSplit.receiver) &&
    !/^__NODE_\d+__$/.test(pqSplit.receiver) &&
    pqSplit.receiver !== 'time' &&
    pqSplit.receiver !== 'math' &&
    pqSplit.receiver !== 'list' &&
    pqSplit.receiver !== 'text' &&
    pqSplit.receiver !== 'date' &&
    pqSplit.receiver !== ctx.lambdaItem &&
    pqSplit.receiver !== ctx.itemName &&
    !ctx.callAliases.has(pqSplit.receiver)
  ) {
    const pluginAlias = pqSplit.receiver
    const functionName = pqSplit.method
    const catalogMatches = ctx.catalog
      ? ctx.catalog.plugins.some(
          (p) =>
            p.alias === pluginAlias &&
            p.functions.some(
              (f) => f.name === functionName && f.kind === 'query',
            ),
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
          pluginAlias,
          functionName,
          args: argTexts.map((a) => parseSlotMasked(a, nodes, ctx)),
          ...(pqField ? { field: pqField } : {}),
        },
        `pq:${s}`,
        ctx,
      )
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

function parseConditionalValue(
  s: string,
  nodes: readonly XmlPiece[],
  ctx: ImportRuleCtx,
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

function importRuleConditions(
  condXmls: readonly string[],
  ctx: ImportRuleCtx,
): string[] {
  if (condXmls.length === 0) return []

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

  if (entryRootIds.length === 1) return entryRootIds

  // Multiple `rule.if` entries are implicitly ANDed -> materialize ONE explicit top-level `Match All (AND)` gate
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

function decompileSlotXml(xml: string, ctx: ImportRuleCtx): SlotValue {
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

function importCallAction(
  action: Extract<RuleActionDraft, { kind: 'call' }>,
  id: string,
  parentLoopId: string | undefined,
  ctx: ImportRuleCtx,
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
        category: 'plugin',
        pos: { x: 0, y: 0 },
        ...(parentLoopId ? { parentLoopId } : {}),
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
    category: 'plugin',
    pos: { x: 0, y: 0 },
    ...(parentLoopId ? { parentLoopId } : {}),
    kind: 'call',
    pluginAlias: '',
    functionName: '',
    args: [],
    as: action.as,
    rawXml: action.value,
  }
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

/**
 * Hydrates a `RulesDraft` into an interactive Graph-First `FlowGraph`
 * (`DR-0077`, `FR-AUTO-237`):
 * - If `draft.flow` is present: deserializes it directly (zero decompilation!).
 * - Otherwise: performs a one-time legacy import from `draft.rules` into
 *   explicit nodes (`n1`, `n2`, …) + explicit edges + 20px-grid Tidy layout.
 */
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
    )
  }

  const isFormula =
    draft.rules.length === 1 &&
    draft.rules[0].on.trim() === '' &&
    draft.rules[0].if.length === 0 &&
    draft.rules[0].actions.length > 0 &&
    draft.rules[0].actions.every((a) => a.kind === 'set')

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

  // Shared helper function subgraphs (DR-0078, FR-AUTO-243): imported once in
  // callee-first topological order so every `invoke` converges onto the same
  // canvas blocks!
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

  const importActionTree = (
    actions: readonly RuleActionDraft[],
    initialConnectors: readonly FlowConnector[],
    ctx: ImportRuleCtx,
    callIdByAlias: Map<string, string>,
    actionIds: string[],
    loopBodyIds: string[],
    ruleIndexForLegacy: number | null,
    isTopLevelOfBlock: boolean,
  ): string[] => {
    const firstEntryIds: string[] = []
    let currentConnectors: FlowConnector[] = [...initialConnectors]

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
          action.condition ? [action.condition] : [],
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
            )
          }
          return
        }
        // Fallback for compound pure-guard `if` (AND/OR/NOT): attach guard roots alongside current connectors.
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
        )
        return
      }

      const aId = allocId()
      if (isTopLevelOfBlock && ruleIndexForLegacy !== null) {
        legacyIdMap.set(`r${ruleIndexForLegacy}:act:${actIndex}`, aId)
      }
      if (action.kind === 'for_each') {
        const listSlot = decompileSlotXml(action.list, ctx)
        const loopCtx: ImportRuleCtx = {
          ...ctx,
          itemName: action.item || 'item',
          inLoop: true,
        }
        const bodyNodeIds: string[] = []
        const flattenLoopBody = (
          items: readonly RuleActionDraft[],
          isDirect: boolean,
        ): void => {
          items.forEach((inner, bodyIndex) => {
            if (inner.kind === 'if') {
              flattenLoopBody(inner.actions, false)
              if (inner.elseActions) flattenLoopBody(inner.elseActions, false)
              return
            }
            if (
              inner.kind !== 'call' &&
              inner.kind !== 'set' &&
              inner.kind !== 'append'
            ) {
              return
            }
            const bId = allocId()
            if (isDirect && isTopLevelOfBlock && ruleIndexForLegacy !== null) {
              legacyIdMap.set(
                `r${ruleIndexForLegacy}:act:${actIndex}:body:${bodyIndex}`,
                bId,
              )
            }
            if (inner.kind === 'call') {
              const cn = importCallAction(inner, bId, aId, loopCtx)
              if (cn.as.trim()) {
                loopCtx.callAliases.add(cn.as.trim())
                callIdByAlias.set(cn.as.trim(), bId)
              }
              nodes[bId] = cn
              bodyNodeIds.push(bId)
              loopBodyIds.push(bId)
            } else {
              nodes[bId] = {
                id: bId,
                category: 'action',
                pos: { x: 0, y: 0 },
                parentLoopId: aId,
                kind: inner.kind,
                target: inner.target,
                value: decompileSlotXml(inner.value, loopCtx),
              }
              bodyNodeIds.push(bId)
              loopBodyIds.push(bId)
            }
          })
        }
        const startId = allocId()
        nodes[startId] = {
          id: startId,
          category: 'for_each',
          pos: { x: 0, y: 0 },
          parentLoopId: aId,
          kind: 'loop_start',
        }
        flattenLoopBody(action.actions, true)
        const endId = allocId()
        nodes[endId] = {
          id: endId,
          category: 'for_each',
          pos: { x: 0, y: 0 },
          parentLoopId: aId,
          kind: 'loop_end',
        }
        const loopNode: ForEachNode = {
          id: aId,
          category: 'for_each',
          pos: { x: 0, y: 0 },
          kind: 'for_each',
          list: listSlot,
          item: action.item || 'item',
          bodyNodeIds,
        }
        nodes[aId] = loopNode
        if (bodyNodeIds.length === 0) {
          pushEdge('bool', startId, 'run', endId, 'done')
        } else {
          pushEdge('bool', startId, 'run', bodyNodeIds[0], 'gate')
          for (let i = 0; i < bodyNodeIds.length - 1; i += 1) {
            pushEdge('bool', bodyNodeIds[i], 'then', bodyNodeIds[i + 1], 'gate')
          }
          pushEdge(
            'bool',
            bodyNodeIds[bodyNodeIds.length - 1],
            'then',
            endId,
            'done',
          )
        }
        wireFromCurrent(aId)
        actionIds.push(aId)
        currentConnectors = [{ fromNodeId: aId, fromPortId: 'then' }]
        return
      }
      if (action.kind === 'call') {
        const cn = importCallAction(action, aId, undefined, ctx)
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
      nodes[aId] = {
        id: aId,
        category: 'action',
        pos: { x: 0, y: 0 },
        kind: action.kind,
        target: action.target,
        value: decompileSlotXml(action.value, ctx),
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
  ): void => {
    for (const c of ctx.conditions) nodes[c.id] = c
    for (const tx of ctx.transforms) nodes[tx.id] = tx

    const valNodeByScopeKey = new Map<string, string>()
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

    const wireTargetToPort = (
      target: RuleTarget | null,
      consumerId: string,
      consumerLoopId?: string,
    ): RuleTarget | null => {
      if (!target) return null
      let ref: ValueRef
      if (isItemTarget(target)) {
        const parentLoop = consumerLoopId ? nodes[consumerLoopId] : undefined
        const item =
          parentLoop?.kind === 'for_each' ? parentLoop.item || 'item' : 'item'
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
    ): SlotValue => {
      if (slot.kind === 'empty' || slot.kind === 'conditional') return slot
      if (slot.kind === 'ref') {
        if (wireRefToPort(slot.ref, consumerId, 'value', consumerLoopId)) {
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
      pushEdge('data', id, 'out', consumerId, 'value')
      return { kind: 'empty' }
    }

    const consumerIds = [
      ...ctx.conditions.map((c) => c.id),
      ...ctx.transforms.map((t) => t.id),
      ...actionIds,
      ...loopBodyIds,
    ]
    for (const cid of consumerIds) {
      const node = nodes[cid]
      if (!node) continue
      switch (node.kind) {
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
              cfg.source && wireRefToPort(cfg.source, node.id, 'source')
                ? null
                : cfg.source
            const nextFields = cfg.fields.map((f) => ({
              ...f,
              value:
                !f.fromField && !f.fromColumn
                  ? wireSlotPort(f.value, node.id, `field:${f.id}`)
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
        case 'for_each':
          node.list = wireSlotPort(node.list, node.id, 'list')
          break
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
        default:
          break
      }
    }
  }

  // Import helper functions first in callee-first order so `invoke` wires straight to them.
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
        // Strictly one trigger event per Trigger block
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

    const ctx: ImportRuleCtx = {
      ruleIndex,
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

    // Compute initial flow-control connectors entering `rule.actions`:
    // - 1 atomic Condition guard: Trigger(s) -> Condition (When) -> first action(s)
    // - 0 guards or LogicGate guards: Trigger(s) -> first action(s) + guard(s) -> first action(s)
    let entryConnectors: FlowConnector[]
    if (
      triggerIds.length > 0 &&
      boolRootIds.length === 1 &&
      nodes[boolRootIds[0]]?.kind === 'condition'
    ) {
      const condId = boolRootIds[0]
      for (const tid of triggerIds) {
        pushEdge('bool', tid, 'out', condId, 'gate')
      }
      entryConnectors = [{ fromNodeId: condId, fromPortId: 'out' }]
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

    wireConsumersForScope(ruleIndex, ctx, callIdByAlias, actionIds, loopBodyIds)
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

  const imported: FlowGraph = {
    id: draft.id,
    name: draft.name,
    enabled: draft.enabled,
    mode: isFormula ? 'formula' : 'rules',
    nextId: Math.max(2, nextNum),
    nodes,
    edges,
  }

  // Hydrate transform and map_list output types before Tidy positioning
  if (values || catalog) {
    for (const node of Object.values(imported.nodes)) {
      if (node.kind === 'transform') {
        node.outputType = resolveTransformOutputType(
          node,
          imported,
          values,
          catalog,
        )
      } else if (node.kind === 'map_list') {
        node.outputType = resolveMapListOutputType(
          node,
          imported,
          values,
          catalog,
        )
      }
    }
  }

  // Assign crisp 20px-grid Tidy positions, then apply any legacy `draft.ui.nodes` overrides
  const tidy = computeTidyPositions(imported, values, catalog)
  for (const [id, pos] of Object.entries(tidy)) {
    if (imported.nodes[id]) imported.nodes[id].pos = pos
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
