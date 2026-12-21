import type { ExpressionValues } from './expressionValues'
import {
  type ConditionExpr,
  type ConditionExprNode,
  isValidRhaiBindingName,
  isValidRhaiIdentifier,
  MAX_CONDITION_EXPR_DEPTH,
  MAX_CONDITION_EXPR_ITEMS,
  MAX_CONDITION_EXPR_NODES,
  MAX_TRACE_LABEL_BYTES,
  type PluginCatalog,
  type ScheduleBlock,
  scheduleTrigger,
  type TraceMeta,
  truncateUtf8,
} from './automations'
import {
  type ConditionGroup,
  type ConditionRow,
  EMPTY_FLOW_EDGES,
  edgeSourceSlot,
  effectiveObjectSourceSlot,
  effectivePortSlot,
  effectiveTransformSource,
  type FilterListNode,
  findLoopEndNode,
  findLoopStartNode,
  type FlowGraph,
  type FlowNode,
  type FlowProblem,
  getFlowEdgeIndex,
  incomingBoolEdges,
  incomingDataEdge,
  incomingDataEdges,
  isControlFlowEdge,
  isLoopContainerNode,
  logicGateInputEntries,
  mapListDefaultLabel,
  type MapListNode,
  MAX_FLOW_NESTING_DEPTH,
  referenceWriteActionKind,
  resolveSlotValueType,
  type SlotValue,
  type TemplateSegment,
  transformDefaultLabel,
  type TransformNode,
  type TriggerEvent,
  type ValueRef,
} from './flowCatalog'

const MAX_COMPILED_EXPR_BYTES = 32 * 1024
export const MAX_EXPR_EXPANSIONS = 512
const xmlByteEncoder = new TextEncoder()

export interface ConditionBudget {
  remaining: number
  exceeded: boolean
  failed?: boolean
  nodeId?: string
}

export interface ExprBudget {
  remaining: number
  exceeded: boolean
  failed?: boolean
  nodeId?: string
}

const VALID_AGGREGATE_OPS = new Set([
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

const VALID_STRING_OPS = new Set(['trim', 'lower', 'upper', 'length'])

const XML_ATTR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_-]*$/
const LEAF_TAG_ATTRS: Readonly<Record<string, ReadonlySet<string>>> = {
  value: new Set(['doc', 'property', 'block', 'row', 'column', 'field', 'of']),
  column: new Set(['id']),
  user: new Set(['id']),
  plugin: new Set(['id']),
  item: new Set(['column', 'field', 'of']),
}

export const STRICT_INT_RE = /^[+-]?\d+$/
export const STRICT_FLOAT_RE = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/

function validIdent(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return isValidRhaiIdentifier(trimmed) ? trimmed : null
}

function validBinding(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return isValidRhaiBindingName(trimmed) ? trimmed : null
}

function resolveItemName(
  raw: string | undefined,
  fallback: string,
): string | null {
  const trimmed = (raw ?? '').trim()
  if (trimmed === '') return fallback
  return isValidRhaiBindingName(trimmed) ? trimmed : null
}

function recordCompileProblem(
  ctx: CompileCtx,
  problem: FlowProblem,
): void {
  if (!ctx.compileProblems) return
  const exists = ctx.compileProblems.some(
    (p) => p.nodeId === problem.nodeId && p.message === problem.message,
  )
  if (!exists) ctx.compileProblems.push(problem)
}

function failCompile(
  ctx: CompileCtx | undefined,
  message: string,
  nodeId?: string,
  part: 'definition' | 'header' | 'condition' = 'definition',
): '' {
  if (ctx?.conditionBudget) {
    ctx.conditionBudget.failed = true
    if (nodeId && !ctx.conditionBudget.nodeId) {
      ctx.conditionBudget.nodeId = nodeId
    }
  }
  if (ctx?.exprBudget) {
    ctx.exprBudget.failed = true
    if (nodeId && !ctx.exprBudget.nodeId) {
      ctx.exprBudget.nodeId = nodeId
    }
  }
  if (ctx) {
    const base = {
      ...(nodeId ? { nodeId } : {}),
      live: true,
      incomplete: false,
      message,
    }
    if (part === 'condition') {
      recordCompileProblem(ctx, { part: 'condition', index: 0, ...base })
    } else if (part === 'header') {
      recordCompileProblem(ctx, { part: 'header', rule: 0, ...base })
    } else {
      recordCompileProblem(ctx, { part: 'definition', ...base })
    }
  }
  return ''
}

function consumeExprStep(ctx: CompileCtx, nodeId?: string): boolean {
  const budget = ctx.exprBudget
  if (!budget) return true
  if (budget.exceeded || budget.failed) return false
  if (budget.remaining <= 0) {
    budget.exceeded = true
    if (nodeId && !budget.nodeId) budget.nodeId = nodeId
    if (ctx.conditionBudget) {
      ctx.conditionBudget.failed = true
      if (nodeId && !ctx.conditionBudget.nodeId) {
        ctx.conditionBudget.nodeId = nodeId
      }
    }
    recordCompileProblem(ctx, {
      part: 'definition',
      ...(budget.nodeId ? { nodeId: budget.nodeId } : {}),
      live: true,
      incomplete: false,
      message:
        'Expression is too complex or deeply shared; connect intermediate steps or simplify the flow',
    })
    return false
  }
  budget.remaining -= 1
  return true
}

export function checkCompiledExprSize(
  text: string,
  ctx: CompileCtx,
  nodeId?: string,
): boolean {
  if (text === '') return true
  const budget = ctx.exprBudget
  if (budget?.exceeded || budget?.failed) return false
  const limit = MAX_COMPILED_EXPR_BYTES - 36
  if (text.length * 3 <= limit) return true
  const bytes = xmlByteEncoder.encode(text).length
  if (bytes > limit) {
    if (budget) {
      budget.exceeded = true
      if (nodeId && !budget.nodeId) budget.nodeId = nodeId
    }
    if (ctx.conditionBudget) {
      ctx.conditionBudget.failed = true
      if (nodeId && !ctx.conditionBudget.nodeId) {
        ctx.conditionBudget.nodeId = nodeId
      }
    }
    recordCompileProblem(ctx, {
      part: 'definition',
      ...(nodeId || budget?.nodeId ? { nodeId: nodeId ?? budget?.nodeId } : {}),
      live: true,
      incomplete: false,
      message:
        'Compiled expression exceeds maximum size (32 KB); connect intermediate steps or simplify the flow',
    })
    return false
  }
  return true
}

export function countExpandedConditionNodes(
  graph: FlowGraph,
  rootNodeId: string,
  cap = MAX_CONDITION_EXPR_NODES + 1,
): number {
  const memo = new Map<string, number>()
  const visiting = new Set<string>()
  const walk = (nodeId: string): number => {
    if (visiting.has(nodeId)) return 0
    const cached = memo.get(nodeId)
    if (cached !== undefined) return cached
    const node = graph.nodes[nodeId]
    if (!node) return 0
    if (node.kind === 'condition') {
      memo.set(nodeId, 1)
      return 1
    }
    if (node.kind !== 'logic_gate') return 0
    visiting.add(nodeId)
    const inputs = logicGateInputEntries(graph, node.id)
    let total = 1
    if (node.op === 'not') {
      const child = inputs[0]
      if (child) {
        total = Math.min(cap, total + walk(child.nodeId))
      }
    } else {
      for (const child of inputs) {
        total = Math.min(cap, total + walk(child.nodeId))
        if (total >= cap) break
      }
    }
    visiting.delete(nodeId)
    memo.set(nodeId, total)
    return total
  }
  return walk(rootNodeId)
}

function stripForbiddenXml(text: string): string {
  let out = ''
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0
    const allowed =
      cp === 0x09 ||
      cp === 0x0a ||
      cp === 0x0d ||
      (cp >= 0x20 && cp <= 0xd7ff) ||
      (cp >= 0xe000 && cp <= 0xfffd) ||
      (cp >= 0x10000 && cp <= 0x10ffff)
    if (allowed) out += ch
  }
  return out
}

export function escapeXmlText(text: string): string {
  return stripForbiddenXml(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll('\r', '&#xD;')
}

function escapeXmlAttr(text: string): string {
  return escapeXmlText(text).replaceAll('\t', '&#x9;').replaceAll('\n', '&#xA;')
}

function leafTag(
  name: string,
  attrs: Readonly<Record<string, string | undefined>>,
): string {
  const allowed = LEAF_TAG_ATTRS[name]
  if (!allowed) return ''
  const entries: Array<[string, string]> = []
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === '') continue
    if (typeof v !== 'string' || !XML_ATTR_NAME_RE.test(k) || !allowed.has(k)) {
      return ''
    }
    entries.push([k, v])
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  const rendered = entries
    .map(([k, v]) => ` ${k}="${escapeXmlAttr(v)}"`)
    .join('')
  return `<${name}${rendered}/>`
}

function valueTag(
  attrs: Readonly<Record<string, string>>,
  of?: string,
): string {
  return leafTag('value', { ...attrs, ...(of ? { of } : {}) })
}

function columnTag(id: string): string {
  return leafTag('column', { id })
}

function userTag(id: string): string {
  return leafTag('user', { id })
}

export function pluginTag(id: string): string {
  return leafTag('plugin', { id })
}

function itemTag(opts: {
  column?: string
  field?: string
  old?: boolean
}): string {
  return leafTag('item', {
    ...(opts.column ? { column: opts.column } : {}),
    ...(opts.field ? { field: opts.field } : {}),
    ...(opts.old ? { of: 'old' } : {}),
  })
}

export function wrapCodeXml(inner: string): string {
  return inner.trim() === '' ? '' : `<expression v="1">${inner}</expression>`
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(
    /&(amp|lt|gt|quot|apos|#x[0-9a-fA-F]+|#[0-9]+);/g,
    (match, entity: string) => {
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
        default: {
          const cp = entity.startsWith('#x')
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10)
          return Number.isInteger(cp) &&
            cp > 0 &&
            cp <= 0x10ffff &&
            (cp < 0xd800 || cp > 0xdfff)
            ? String.fromCodePoint(cp)
            : match
        }
      }
    },
  )
}

function escapeRhaiTemplateText(
  text: string,
  atStart: boolean,
  interpolationAfter: boolean,
): string {
  type Tok =
    | { kind: 'char'; value: string }
    | { kind: 'backslash' }
    | { kind: 'escape'; rhai: string; interpolation: boolean }
  const chars = [...text]
  const tokens: Tok[] = []
  for (let i = 0; i < chars.length; i += 1) {
    const c = chars[i]
    const next = chars[i + 1]
    if (c === '`') {
      tokens.push({ kind: 'escape', rhai: '``', interpolation: false })
    } else if (c === '$' && next === '{') {
      i += 1
      tokens.push({ kind: 'escape', rhai: '\\${', interpolation: false })
    } else if (c === '\r') {
      tokens.push({
        kind: 'escape',
        rhai: `${'$'}{"\\r"}`,
        interpolation: true,
      })
    } else if (c === '\n' && atStart && i === 0) {
      tokens.push({
        kind: 'escape',
        rhai: `${'$'}{"\\n"}`,
        interpolation: true,
      })
    } else if (c === '\\') {
      tokens.push({ kind: 'backslash' })
    } else {
      tokens.push({ kind: 'char', value: c })
    }
  }
  const escapedBackslash: boolean[] = Array.from(
    { length: tokens.length },
    () => false,
  )
  let before = interpolationAfter
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const tok = tokens[i]
    if (tok.kind === 'backslash') {
      escapedBackslash[i] = before
    } else if (tok.kind === 'escape') {
      before = tok.interpolation
    } else {
      before = false
    }
  }
  let out = ''
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (tok.kind === 'char') out += tok.value
    else if (tok.kind === 'backslash') {
      out += escapedBackslash[i] ? `${'$'}{"\\\\"}` : '\\'
    } else {
      out += tok.rhai
    }
  }
  return out
}

function templateInnerXmlToCode(body: string): string {
  type Part = { kind: 'text'; text: string } | { kind: 'code'; inner: string }
  const rawParts: Part[] = []
  let i = 0
  while (i < body.length) {
    const lt = body.indexOf('<', i)
    if (lt < 0) {
      rawParts.push({ kind: 'text', text: decodeXmlEntities(body.slice(i)) })
      break
    }
    if (lt > i) {
      rawParts.push({
        kind: 'text',
        text: decodeXmlEntities(body.slice(i, lt)),
      })
    }
    if (body.startsWith('<code>', lt)) {
      const close = body.indexOf('</code>', lt + 6)
      if (close < 0) break
      rawParts.push({ kind: 'code', inner: body.slice(lt + 6, close) })
      i = close + 7
      continue
    }
    const gt = body.indexOf('/>', lt)
    if (gt < 0) break
    rawParts.push({ kind: 'code', inner: body.slice(lt, gt + 2) })
    i = gt + 2
  }
  const merged: Part[] = []
  for (const part of rawParts) {
    const prev = merged[merged.length - 1]
    if (part.kind === 'text' && prev?.kind === 'text') {
      prev.text += part.text
    } else if (part.kind !== 'text' || part.text !== '') {
      merged.push(part)
    }
  }
  const rendered = merged
    .map((part, idx) => {
      if (part.kind === 'text') {
        const interpAfter =
          idx + 1 < merged.length && merged[idx + 1].kind !== 'text'
        return escapeXmlText(
          escapeRhaiTemplateText(part.text, idx === 0, interpAfter),
        )
      }
      return `\${${part.inner}}`
    })
    .join('')
  return `\`${rendered}\``
}

function unwrapExpressionInner(xml: string): string {
  const trimmed = xml.trim()
  if (trimmed === '' || trimmed === '<expression v="1"/>') return ''
  const match = /^<expression\s+v="1">([\s\S]*)<\/expression>$/.exec(trimmed)
  if (
    !match ||
    match[1].includes('<expression') ||
    match[1].includes('</expression>')
  ) {
    return escapeXmlText(trimmed)
  }
  const inner = match[1]
  if (inner === '<template/>') return '``'
  const tpl = /^<template>([\s\S]*)<\/template>$/.exec(inner)
  if (
    tpl &&
    !tpl[1].includes('<template') &&
    !tpl[1].includes('</template>')
  ) {
    return templateInnerXmlToCode(tpl[1])
  }
  if (inner.includes('<template') || inner.includes('</template>')) {
    return escapeXmlText(inner)
  }
  return inner
}

function rhaiStringText(raw: string): string {
  const escaped = raw
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\t', '\\t')
  return escapeXmlText(`"${escaped}"`)
}

function rhaiDateLiteral(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(isoDate.trim())
  if (!match) return rhaiStringText(isoDate)
  const y = Number.parseInt(match[1], 10)
  const m = Number.parseInt(match[2], 10)
  const d = Number.parseInt(match[3], 10)
  return escapeXmlText(`time.date(${y}, ${m}, ${d})`)
}

function compileScheduleEvent(schedule: ScheduleBlock): string {
  const trigger = scheduleTrigger(schedule)
  if (trigger.every_minutes !== undefined) {
    const mins = Math.max(1, Math.round(trigger.every_minutes))
    if (mins % 10080 === 0) {
      const weeks = mins / 10080
      return escapeXmlText(
        weeks === 1 ? 'every(time.week)' : `every(${weeks} * time.week)`,
      )
    }
    if (mins % 1440 === 0) {
      const days = mins / 1440
      return escapeXmlText(
        days === 1 ? 'every(time.day)' : `every(${days} * time.day)`,
      )
    }
    if (mins % 60 === 0) {
      const hours = mins / 60
      return escapeXmlText(
        hours === 1 ? 'every(time.hour)' : `every(${hours} * time.hour)`,
      )
    }
    return escapeXmlText(
      mins === 1 ? 'every(time.minute)' : `every(${mins} * time.minute)`,
    )
  }
  if (trigger.cron !== undefined) {
    const tz =
      trigger.time_zone && trigger.time_zone !== 'UTC'
        ? `, ${rhaiStringText(trigger.time_zone)}`
        : ''
    return `schedule(${rhaiStringText(trigger.cron)}${tz})`
  }
  if (trigger.at !== undefined) {
    const display = trigger.at.replace('T', ' ')
    const tz =
      trigger.time_zone && trigger.time_zone !== 'UTC'
        ? `, ${rhaiStringText(trigger.time_zone)}`
        : ''
    return `at(${rhaiStringText(display)}${tz})`
  }
  return ''
}

function compileTriggerEvent(
  event: TriggerEvent,
  triggerNodeId?: string,
  ctx?: CompileCtx,
): string {
  if (event.kind === 'expr') return unwrapExpressionInner(event.xml)
  if (event.kind === 'schedule') return compileScheduleEvent(event.schedule)
  if (event.kind === 'plugin_trigger') {
    const id = event.pluginInstallationId.trim()
    const rawName = event.triggerName.trim()
    if (!id || !rawName) return ''
    const name = validIdent(rawName)
    if (!name) {
      return failCompile(
        ctx,
        `Plugin trigger name "${rawName}" is not a valid identifier`,
        triggerNodeId,
        'header',
      )
    }
    const plugin = ctx?.catalog?.plugins.find((p) => p.id === id)
    const trigger = plugin?.triggers.find((t) => t.name === name)
    let maxWiredArg = -1
    if (ctx && triggerNodeId) {
      const trigDataIn =
        getFlowEdgeIndex(ctx.graph.edges).inDataByNode.get(triggerNodeId) ??
        EMPTY_FLOW_EDGES
      for (const e of trigDataIn) {
        const m = /^arg:(\d+)$/.exec(e.toPortId)
        if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
      }
    }
    const argCount = trigger
      ? trigger.params.length
      : Math.max(event.args?.length ?? 0, maxWiredArg + 1)
    const target = `${pluginTag(id)}.${escapeXmlText(name)}`
    if (argCount === 0) {
      return target
    }
    const exprBudget: ExprBudget = ctx?.exprBudget ?? {
      remaining: MAX_EXPR_EXPANSIONS,
      exceeded: false,
    }
    const slotCtx: CompileCtx = ctx
      ? { ...ctx, visited: new Set(), exprBudget }
      : {
          graph: {
            id: '',
            name: '',
            enabled: true,
            mode: 'rules',
            nextId: 1,
            nodes: {},
            edges: [],
          },
          visited: new Set(),
          exprBudget,
        }
    const renderedArgs: string[] = []
    for (let i = 0; i < argCount; i += 1) {
      const slot =
        ctx && triggerNodeId
          ? effectivePortSlot(
              ctx.graph,
              triggerNodeId,
              `arg:${i}`,
              event.args?.[i],
            )
          : (event.args?.[i] ?? { kind: 'empty' as const })
      const compiled = compileSlotInner(slot, slotCtx)
      if (!compiled || exprBudget.exceeded || exprBudget.failed) {
        return ''
      }
      renderedArgs.push(compiled)
    }
    const out = `${target}(${renderedArgs.join(', ')})`
    return checkCompiledExprSize(out, slotCtx, triggerNodeId) ? out : ''
  }
  const evName = validIdent(event.event)
  if (!evName) {
    return failCompile(
      ctx,
      `Trigger event "${event.event}" is not a valid identifier`,
      triggerNodeId,
      'header',
    )
  }
  let out = valueTag(event.attrs)
  if (!out) {
    return failCompile(ctx, 'Trigger target has invalid attributes', triggerNodeId, 'header')
  }
  if (event.column) out += `.${columnTag(event.column)}`
  else if (event.field) {
    const field = validIdent(event.field)
    if (!field) {
      return failCompile(
        ctx,
        `Trigger field "${event.field}" is not a valid identifier`,
        triggerNodeId,
        'header',
      )
    }
    out += `.${escapeXmlText(field)}`
  } else if (event.keys && event.keys.length > 0) {
    const validKeys: string[] = []
    for (const k of event.keys) {
      const valid = validIdent(k)
      if (!valid) {
        return failCompile(
          ctx,
          `Trigger key "${k}" is not a valid identifier`,
          triggerNodeId,
          'header',
        )
      }
      validKeys.push(escapeXmlText(valid))
    }
    out += `.${validKeys.join('.')}`
  }
  out += `.${evName}`
  return out
}

export function compileHeaderToXml(
  events: readonly TriggerEvent[],
  opts?: { triggerNodeId?: string; ctx?: CompileCtx },
): string {
  const parts = events
    .map((ev) => compileTriggerEvent(ev, opts?.triggerNodeId, opts?.ctx))
    .filter((part) => part !== '')
  return wrapCodeXml(parts.join(', '))
}

export function traceMetaForNode(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): TraceMeta {
  switch (node.kind) {
    case 'trigger':
    case 'formula_source':
      return { node_id: node.id, kind: 'trigger' }
    case 'condition': {
      const custom = node.label?.trim()
      return custom
        ? {
            node_id: node.id,
            kind: 'condition',
            label: truncateUtf8(custom, MAX_TRACE_LABEL_BYTES),
          }
        : { node_id: node.id, kind: 'condition' }
    }
    case 'logic_gate':
      return {
        node_id: node.id,
        kind: 'logic_gate',
        label: node.op.toUpperCase(),
      }
    case 'transform': {
      const isPluginQuery = node.config.kind === 'plugin_query'
      const custom = node.label?.trim()
      const label = custom
        ? truncateUtf8(custom, MAX_TRACE_LABEL_BYTES)
        : isPluginQuery
          ? undefined
          : truncateUtf8(
              transformDefaultLabel(node, values, graph, undefined, catalog),
              MAX_TRACE_LABEL_BYTES,
            )
      return {
        node_id: node.id,
        kind: isPluginQuery ? 'plugin_query' : 'transform',
        ...(label ? { label } : {}),
      }
    }
    case 'map_list':
    case 'filter_list': {
      const label = truncateUtf8(
        node.label?.trim() || mapListDefaultLabel(node, values, graph),
        MAX_TRACE_LABEL_BYTES,
      )
      return {
        node_id: node.id,
        kind: node.kind,
        ...(label ? { label } : {}),
      }
    }
    case 'set':
    case 'append':
      return { node_id: node.id, kind: node.kind }
    case 'value_source': {
      const writeKind =
        referenceWriteActionKind(graph, node) ?? node.writeOp ?? 'set'
      return { node_id: node.id, kind: writeKind }
    }
    case 'call':
      return { node_id: node.id, kind: 'call' }
    case 'notify':
      return { node_id: node.id, kind: 'notify' }
    default:
      return { node_id: node.id }
  }
}

export function compileTriggersToHeaderWithMeta(
  triggerIds: readonly string[],
  ctx: CompileCtx,
): { xml: string; triggerNodes: TraceMeta[] } {
  const parts: string[] = []
  const triggerNodes: TraceMeta[] = []
  for (const tid of triggerIds) {
    const tn = ctx.graph.nodes[tid]
    if (tn?.kind !== 'trigger') continue
    const meta = traceMetaForNode(tn, ctx.graph, ctx.values, ctx.catalog)
    for (const ev of tn.events) {
      const compiled = compileTriggerEvent(ev, tn.id, ctx)
      if (compiled !== '') {
        parts.push(compiled)
        triggerNodes.push(meta)
      }
    }
  }
  return { xml: wrapCodeXml(parts.join(', ')), triggerNodes }
}

interface LoopAnchorPlan {
  node_id: string
  label?: string
}

interface LoopInputPlan {
  node_id: string
  label?: string
  binding: string
  expr: string
}

type LoopConditionPlan =
  | {
      op: 'leaf'
      node_id: string
      label?: string
      expr: string
      negated?: boolean
      steps?: LoopStepPlan[]
    }
  | {
      op: 'and' | 'or'
      node_id: string
      label?: string
      items: LoopConditionPlan[]
      negated?: boolean
    }
  | {
      op: 'not'
      node_id: string
      label?: string
      item: LoopConditionPlan
      double_negated?: boolean
      negated?: boolean
    }

type LoopStepPlan =
  | {
      op: 'let'
      node_id: string
      kind?: string
      label?: string
      binding: string
      expr: string
    }
  | {
      op: 'branch'
      node_id: string
      label?: string
      binding: string
      condition?: LoopConditionPlan
      condition_expr?: string
      then_steps?: LoopStepPlan[]
      then_expr: string
      else_steps?: LoopStepPlan[]
      else_expr: string
    }
  | {
      op: 'loop'
      node_id: string
      label?: string
      binding: string
      plan: LoopTracePlan
    }

export interface LoopTracePlan {
  mode: 'map_list' | 'filter_list'
  item: string
  list: string
  start: LoopAnchorPlan
  end: LoopAnchorPlan
  inputs?: LoopInputPlan[]
  steps?: LoopStepPlan[]
  result?: string
  predicate?: LoopConditionPlan
  negate?: boolean
  always?: boolean
}

export interface CompileCtx {
  graph: FlowGraph
  visited: Set<string>

  lambdaItem?: string

  lambdaLoopId?: string

  mapItemNameById?: ReadonlyMap<string, string>

  parentCtxByMapId?: ReadonlyMap<string, CompileCtx>

  usedLambdaNames?: ReadonlySet<string>

  boundNodeIds?: ReadonlyMap<string, string>

  boundMapInputKeys?: ReadonlyMap<string, string>

  loopTracePlans?: Map<string, LoopTracePlan>
  values?: ExpressionValues
  catalog?: PluginCatalog | null
  exprBudget?: ExprBudget
  conditionBudget?: ConditionBudget
  compileProblems?: FlowProblem[]
}

export function callAliasesInControlScope(
  graph: FlowGraph,
  ownerNodeId: string,
): Set<string> {
  const aliases = new Set<string>()
  let rootId = ownerNodeId
  const seenUp = new Set<string>()
  while (!seenUp.has(rootId)) {
    seenUp.add(rootId)
    const n = graph.nodes[rootId]
    if (!n?.parentLoopId) break
    rootId = n.parentLoopId
  }
  const edgeIndex = getFlowEdgeIndex(graph.edges)
  const visited = new Set<string>([rootId])
  const queue = [rootId]
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]
    const incoming = edgeIndex.inByNode.get(cur)
    if (!incoming) continue
    for (const edge of incoming) {
      if (edge.kind !== 'data' && !isControlFlowEdge(graph, edge)) continue
      const fromId = edge.fromNodeId
      if (visited.has(fromId)) continue
      visited.add(fromId)
      const fromNode = graph.nodes[fromId]
      if (!fromNode) continue
      if (fromNode.kind === 'call' && fromId !== rootId) {
        const alias = fromNode.as.trim()
        if (alias) aliases.add(alias)
      }
      queue.push(fromId)
    }
  }
  return aliases
}

function usedNamesForLambda(ctx: CompileCtx, ownerNodeId?: string): Set<string> {
  const used = new Set<string>(ctx.usedLambdaNames)
  if (ctx.lambdaItem) used.add(ctx.lambdaItem)
  if (ctx.boundNodeIds) {
    for (const name of ctx.boundNodeIds.values()) used.add(name)
  }
  if (ownerNodeId) {
    for (const alias of callAliasesInControlScope(ctx.graph, ownerNodeId)) {
      used.add(alias)
    }
  }
  return used
}

function collectRawExprsInSlot(
  slot: SlotValue | undefined,
  out: string[],
  graph?: FlowGraph,
  seenNodes: Set<string> = new Set(),
): void {
  if (!slot) return
  if (slot.kind === 'expr') {
    out.push(unwrapExpressionInner(slot.xml))
    return
  }
  if (slot.kind === 'template') {
    for (const seg of slot.segments) {
      if (seg.kind === 'expr') out.push(unwrapExpressionInner(seg.xml))
      else if (seg.kind === 'input') {
        collectRawExprsInSlot(
          slot.resolvedInputs?.[seg.inputId],
          out,
          graph,
          seenNodes,
        )
      }
    }
    return
  }
  if (slot.kind === 'record') {
    for (const val of Object.values(slot.fields)) {
      collectRawExprsInSlot(val, out, graph, seenNodes)
    }
    return
  }
  if (slot.kind === 'list') {
    for (const item of slot.items) {
      collectRawExprsInSlot(item, out, graph, seenNodes)
    }
    return
  }
  if (slot.kind === 'conditional') {
    collectRawExprsInGroup(slot.condition, out, graph, seenNodes)
    collectRawExprsInSlot(slot.whenTrue, out, graph, seenNodes)
    collectRawExprsInSlot(slot.whenFalse, out, graph, seenNodes)
    return
  }
  if (
    graph &&
    slot.kind === 'ref' &&
    slot.ref.kind === 'transform_output' &&
    !seenNodes.has(slot.ref.nodeId)
  ) {
    seenNodes.add(slot.ref.nodeId)
    const tx = graph.nodes[slot.ref.nodeId]
    if (tx?.kind === 'transform' && tx.config.kind === 'expr') {
      out.push(unwrapExpressionInner(tx.config.xml))
    }
  }
}

function collectRawExprsInGroup(
  group: ConditionGroup | undefined,
  out: string[],
  graph?: FlowGraph,
  seenNodes: Set<string> = new Set(),
): void {
  if (!group) return
  for (const row of group.rows) {
    if (row.kind === 'expr') {
      out.push(unwrapExpressionInner(row.xml))
    } else {
      collectRawExprsInSlot(row.left, out, graph, seenNodes)
      collectRawExprsInSlot(row.right, out, graph, seenNodes)
      if (row.itemPredicate) {
        collectRawExprsInGroup(row.itemPredicate, out, graph, seenNodes)
      }
    }
  }
}

function collectRawExprsInLoop(graph: FlowGraph, loopId: string): string[] {
  const out: string[] = []
  const seenNodes = new Set<string>()
  const collectInside = (parentId: string): void => {
    for (const n of Object.values(graph.nodes)) {
      if (n.parentLoopId !== parentId) continue
      if (n.kind === 'condition') {
        if (n.row.kind === 'expr') out.push(unwrapExpressionInner(n.row.xml))
        else {
          collectRawExprsInSlot(n.row.left, out, graph, seenNodes)
          collectRawExprsInSlot(n.row.right, out, graph, seenNodes)
          if (n.row.itemPredicate) {
            collectRawExprsInGroup(n.row.itemPredicate, out, graph, seenNodes)
          }
        }
      } else if (n.kind === 'transform') {
        if (n.config.kind === 'expr') {
          out.push(unwrapExpressionInner(n.config.xml))
        } else if (n.config.kind === 'filter_rows') {
          collectRawExprsInGroup(n.config.predicate, out, graph, seenNodes)
        } else if (n.config.kind === 'object_transform') {
          for (const f of n.config.fields) {
            collectRawExprsInSlot(f.value, out, graph, seenNodes)
          }
        } else if (n.config.kind === 'math') {
          collectRawExprsInSlot(n.config.left, out, graph, seenNodes)
          collectRawExprsInSlot(n.config.right, out, graph, seenNodes)
          collectRawExprsInSlot(n.config.min, out, graph, seenNodes)
          collectRawExprsInSlot(n.config.max, out, graph, seenNodes)
        } else if (n.config.kind === 'date_calc') {
          collectRawExprsInSlot(n.config.base, out, graph, seenNodes)
          collectRawExprsInSlot(n.config.amount, out, graph, seenNodes)
        } else if (n.config.kind === 'string_op') {
          collectRawExprsInSlot(n.config.input, out, graph, seenNodes)
        } else if (n.config.kind === 'conditional') {
          collectRawExprsInGroup(n.config.condition, out, graph, seenNodes)
          collectRawExprsInSlot(n.config.whenTrue, out, graph, seenNodes)
          collectRawExprsInSlot(n.config.whenFalse, out, graph, seenNodes)
        } else if (n.config.kind === 'list_item') {
          collectRawExprsInSlot(n.config.index, out, graph, seenNodes)
        } else if (n.config.kind === 'plugin_query') {
          for (const a of n.config.args) {
            collectRawExprsInSlot(a, out, graph, seenNodes)
          }
        }
      } else if (n.kind === 'value_source') {
        collectRawExprsInSlot(n.value, out, graph, seenNodes)
      } else if (n.kind === 'loop_end') {
        collectRawExprsInSlot(n.result, out, graph, seenNodes)
      } else if (isLoopContainerNode(n)) {
        collectRawExprsInSlot(n.list, out, graph, seenNodes)
        collectInside(n.id)
      }
    }
  }
  collectInside(loopId)
  return out
}

function rawExprsMentionIdent(
  rawExprs: readonly string[],
  ident: string,
): boolean {
  if (rawExprs.length === 0) return false
  const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const re = new RegExp(`(?<![A-Za-z0-9_$.])${escaped}(?![A-Za-z0-9_])`)
  return rawExprs.some((s) => re.test(s))
}

function resolveLambdaParamName(
  desired: string,
  usedNames: ReadonlySet<string>,
  rawExprs: readonly string[],
  ctx: CompileCtx,
  ownerNodeId?: string,
  part?: 'condition' | 'definition' | 'header',
): string | null {
  if (usedNames.has(desired) && rawExprsMentionIdent(rawExprs, desired)) {
    failCompile(
      ctx,
      `Item name "${desired}" collides with an outer binding in a raw expression; rename one of them`,
      ownerNodeId,
      part,
    )
    return null
  }
  return pickUniqueLambdaName(desired, usedNames)
}

function pickUniqueLambdaName(
  desired: string,
  used?: ReadonlySet<string>,
): string {
  const base = validBinding(desired) ?? 'item'
  if (!used?.has(base)) return base
  let suffix = 2
  while (used.has(`${base}_${suffix}`)) suffix += 1
  return `${base}_${suffix}`
}

function hasTrailingLineComment(expr: string): boolean {
  let inStr: '"' | "'" | '`' | null = null
  let brace = 0
  const templateBraceDepths: number[] = []
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (inStr === '`') {
      if (ch === '`') {
        if (expr[i + 1] === '`') {
          i += 1
          continue
        }
        inStr = null
        continue
      }
      if (ch === '\\' && expr[i + 1] === '$' && expr[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && expr[i + 1] === '{') {
        templateBraceDepths.push(brace)
        brace += 1
        inStr = null
        i += 1
        continue
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '<') {
      XML_TAG_RE.lastIndex = i
      const tagMatch = XML_TAG_RE.exec(expr)
      if (tagMatch) {
        i += tagMatch[0].length - 1
        continue
      }
    }
    if (ch === '/' && expr[i + 1] === '/') {
      const nl = expr.indexOf('\n', i + 2)
      if (nl === -1) return true
      i = nl
      continue
    }
    if (ch === '/' && expr[i + 1] === '*') {
      const end = expr.indexOf('*/', i + 2)
      if (end === -1) return false
      i = end + 1
      continue
    }
    if (ch === '{') brace += 1
    else if (ch === '}') {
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
  return false
}

function wrapInParens(expr: string): string {
  return hasTrailingLineComment(expr) ? `(${expr}\n)` : `(${expr})`
}

function isSingleBalancedMapLiteral(trimmed: string): boolean {
  if (!trimmed.startsWith('#{') || !trimmed.endsWith('}')) return false
  let brace = 0
  let inStr: '"' | "'" | '`' | null = null
  const templateBraceDepths: number[] = []
  for (let i = 1; i < trimmed.length; i += 1) {
    const ch = trimmed[i]
    if (inStr === '`') {
      if (ch === '`') {
        if (trimmed[i + 1] === '`') {
          i += 1
          continue
        }
        inStr = null
        continue
      }
      if (ch === '\\' && trimmed[i + 1] === '$' && trimmed[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && trimmed[i + 1] === '{') {
        templateBraceDepths.push(brace)
        brace += 1
        inStr = null
        i += 1
        continue
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '<') {
      XML_TAG_RE.lastIndex = i
      const tagMatch = XML_TAG_RE.exec(trimmed)
      if (tagMatch) {
        i += tagMatch[0].length - 1
        continue
      }
    }
    if (ch === '/' && trimmed[i + 1] === '/') {
      const nl = trimmed.indexOf('\n', i + 2)
      if (nl === -1) return false
      i = nl
      continue
    }
    if (ch === '/' && trimmed[i + 1] === '*') {
      const end = trimmed.indexOf('*/', i + 2)
      if (end === -1) return false
      i = end + 1
      continue
    }
    if (ch === '{') brace += 1
    else if (ch === '}') {
      brace -= 1
      if (
        templateBraceDepths.length > 0 &&
        brace === templateBraceDepths[templateBraceDepths.length - 1]
      ) {
        templateBraceDepths.pop()
        inStr = '`'
        continue
      }
      if (brace === 0) return i === trimmed.length - 1
    }
  }
  return false
}

function wrapOperandIfNeeded(expr: string): string {
  const trimmed = expr.trim()
  if (
    !hasTrailingLineComment(expr) &&
    (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed) ||
      isSingleBalancedMapLiteral(trimmed))
  ) {
    return expr
  }
  return wrapReceiverIfNeeded(expr)
}

function wrapLogicOperandIfNeeded(expr: string): string {
  const trimmed = expr.trimStart()
  if (/^(?:if|switch)\b/.test(trimmed)) return wrapInParens(expr)
  let paren = 0
  let bracket = 0
  let brace = 0
  let inStr: '"' | "'" | '`' | null = null
  const templateBraceDepths: number[] = []
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (inStr === '`') {
      if (ch === '`') {
        if (expr[i + 1] === '`') {
          i += 1
          continue
        }
        inStr = null
        continue
      }
      if (ch === '\\' && expr[i + 1] === '$' && expr[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && expr[i + 1] === '{') {
        templateBraceDepths.push(brace)
        brace += 1
        inStr = null
        i += 1
        continue
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '<') {
      XML_TAG_RE.lastIndex = i
      const tagMatch = XML_TAG_RE.exec(expr)
      if (tagMatch) {
        i += tagMatch[0].length - 1
        continue
      }
    }
    if (ch === '/' && expr[i + 1] === '/') {
      const nl = expr.indexOf('\n', i + 2)
      if (nl === -1) return `(${expr}\n)`
      i = nl
      continue
    }
    if (ch === '/' && expr[i + 1] === '*') {
      const end = expr.indexOf('*/', i + 2)
      if (end === -1) return wrapInParens(expr)
      i = end + 1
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
        inStr = '`'
      }
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (
        (ch === '|' && expr[i + 1] === '|') ||
        (ch === '&' &&
          (expr.startsWith('&amp;&amp;', i) || expr[i + 1] === '&')) ||
        ch === '?' ||
        ch === ';'
      ) {
        return wrapInParens(expr)
      }
    }
  }
  return expr
}

const XML_TAG_RE =
  /<(?:\/[A-Za-z][A-Za-z0-9_-]*\s*|[A-Za-z][A-Za-z0-9_-]*(?:\s+[A-Za-z_][A-Za-z0-9_:-]*=(?:"[^"]*"|'[^']*'))*\s*\/?)>/y

function wrapReceiverIfNeeded(expr: string): string {
  const trimmed = expr.trimStart()
  if (
    trimmed.startsWith('#{') ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('!') ||
    /^(?:if|switch)\b/.test(trimmed)
  ) {
    return wrapInParens(expr)
  }
  let paren = 0
  let bracket = 0
  let brace = 0
  let inStr: '"' | "'" | '`' | null = null
  const templateBraceDepths: number[] = []
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (inStr === '`') {
      if (ch === '`') {
        if (expr[i + 1] === '`') {
          i += 1
          continue
        }
        inStr = null
        continue
      }
      if (ch === '\\' && expr[i + 1] === '$' && expr[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && expr[i + 1] === '{') {
        templateBraceDepths.push(brace)
        brace += 1
        inStr = null
        i += 1
        continue
      }
      continue
    }
    if (inStr) {
      if (ch === '\\') {
        i += 1
        continue
      }
      if (ch === inStr) inStr = null
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inStr = ch
      continue
    }
    if (ch === '<') {
      XML_TAG_RE.lastIndex = i
      const tagMatch = XML_TAG_RE.exec(expr)
      if (tagMatch) {
        i += tagMatch[0].length - 1
        continue
      }
    }
    if (ch === '/' && expr[i + 1] === '/') {
      const nl = expr.indexOf('\n', i + 2)
      if (nl === -1) return `(${expr}\n)`
      i = nl
      continue
    }
    if (ch === '/' && expr[i + 1] === '*') {
      const end = expr.indexOf('*/', i + 2)
      if (end === -1) return wrapInParens(expr)
      i = end + 1
      continue
    }
    if (paren === 0 && bracket === 0 && brace === 0 && ch === '&') {
      const semi = expr.indexOf(';', i + 1)
      if (semi !== -1 && semi - i <= 10) {
        const ent = expr.slice(i, semi + 1)
        if (ent === '&amp;' || ent === '&lt;' || ent === '&gt;') {
          return wrapInParens(expr)
        }
        if (/^&(?:#[0-9]+|#x[0-9A-Fa-f]+|[A-Za-z]+);$/.test(ent)) {
          i = semi
          continue
        }
      }
      return wrapInParens(expr)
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
        inStr = '`'
      }
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (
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
        ch === '<' ||
        ch === '>' ||
        ch === ';' ||
        (ch === '.' && expr[i + 1] === '.') ||
        (ch === 'i' &&
          expr[i + 1] === 'n' &&
          i > 0 &&
          !/[A-Za-z0-9_.]/.test(expr[i - 1]) &&
          i + 2 < expr.length &&
          !/[A-Za-z0-9_]/.test(expr[i + 2]))
      ) {
        return wrapInParens(expr)
      }
    }
  }
  return expr
}

function inferRefIsList(
  ref: ValueRef,
  graph: FlowGraph,
  seen: Set<string> = new Set(),
): boolean {
  if (ref.kind === 'page_value') {
    if (ref.column || ref.field) return true
    if (ref.of === 'added' || ref.of === 'removed' || ref.of === 'edited') {
      return true
    }
    return Boolean(
      ref.attrs.block &&
        !ref.attrs.row &&
        !ref.attrs.column &&
        !ref.attrs.field,
    )
  }
  if (ref.kind === 'transform_output' && !seen.has(ref.nodeId)) {
    seen.add(ref.nodeId)
    const tx = graph.nodes[ref.nodeId]
    if (isLoopContainerNode(tx)) return true
    if (tx?.kind !== 'transform') return false
    if (tx.outputType?.type === 'list') return true
    if (tx.config.kind === 'filter_rows') return true
    if (tx.config.kind === 'column_aggregate') {
      return (
        tx.config.op === 'unique' ||
        tx.config.op === 'sort' ||
        tx.config.op === 'reverse' ||
        tx.config.op === 'take'
      )
    }
    if (tx.config.kind === 'object_transform') {
      return tx.config.mode === 'list' || Boolean(tx.config.sourceIsList)
    }
  }
  return false
}

function compileValueRefInner(ref: ValueRef, ctx: CompileCtx): string {
  if (!consumeExprStep(ctx, ref.kind === 'transform_output' ? ref.nodeId : undefined)) {
    return ''
  }
  switch (ref.kind) {
    case 'clock':
      if (ref.which !== 'now' && ref.which !== 'today') {
        return failCompile(ctx, `Invalid clock reference "${String(ref.which)}"`)
      }
      return ref.which
    case 'page_value': {
      let out = valueTag(ref.attrs, ref.of)
      if (!out) {
        return failCompile(ctx, 'Value reference has invalid attributes')
      }
      if (ref.path && ref.path.length > 0) {
        const validPath: string[] = []
        for (const k of ref.path) {
          const valid = validIdent(k)
          if (!valid) {
            return failCompile(ctx, `Invalid path field "${k}"`)
          }
          validPath.push(escapeXmlText(valid))
        }
        out += `.${validPath.join('.')}`
      }
      if (ref.column) out += `.${columnTag(ref.column)}`
      else if (ref.field) {
        const field = validIdent(ref.field)
        if (!field) {
          return failCompile(ctx, `Invalid field name "${ref.field}"`)
        }
        out += `.${escapeXmlText(field)}`
      }
      return out
    }
    case 'item_field': {
      const resolvedLambda =
        (ref.loopId ? ctx.mapItemNameById?.get(ref.loopId) : undefined) ??
        ctx.lambdaItem
      if (!ref.column && !ref.field) {
        const rawName = resolvedLambda ?? (ref.item || 'item')
        const validName = validBinding(rawName)
        if (!validName) {
          return failCompile(ctx, `Invalid item name "${rawName}"`)
        }
        const name = escapeXmlText(validName)
        return ref.old ? `old(${name})` : name
      }
      if (resolvedLambda) {
        const validLambda = validBinding(resolvedLambda)
        if (!validLambda) {
          return failCompile(ctx, `Invalid item name "${resolvedLambda}"`)
        }
        let member: string
        if (ref.column) {
          member = columnTag(ref.column)
        } else {
          const field = validIdent(ref.field)
          if (!field) {
            return failCompile(ctx, `Invalid field name "${ref.field ?? ''}"`)
          }
          member = escapeXmlText(field)
        }
        const access = `${escapeXmlText(validLambda)}.${member}`
        return ref.old ? `old(${access})` : access
      }
      if (!ref.column && ref.field) {
        const field = validIdent(ref.field)
        if (!field) {
          return failCompile(ctx, `Invalid field name "${ref.field}"`)
        }
        return itemTag({ field, old: ref.old })
      }
      return itemTag({
        column: ref.column,
        field: ref.field,
        old: ref.old,
      })
    }
    case 'map_input': {
      const boundKey = `${ref.mapNodeId}:${ref.inputId}`
      const boundInput = ctx.boundMapInputKeys?.get(boundKey)
      if (boundInput) {
        const base = escapeXmlText(boundInput)
        if (!ref.column && !ref.field) return base
        if (ref.column) return `${base}.${columnTag(ref.column)}`
        const field = validIdent(ref.field)
        if (!field) {
          return failCompile(ctx, `Invalid field name "${ref.field ?? ''}"`, ref.mapNodeId)
        }
        return `${base}.${escapeXmlText(field)}`
      }
      const passVisitKey = `pass:${ref.mapNodeId}:${ref.inputId}`
      if (ctx.visited.has(passVisitKey)) return ''
      const passSlot = effectivePortSlot(
        ctx.graph,
        ref.mapNodeId,
        `pass:${ref.inputId}`,
        { kind: 'empty' },
      )
      if (passSlot.kind === 'empty') return ''
      const parentCtx = ctx.parentCtxByMapId?.get(ref.mapNodeId) ?? {
        graph: ctx.graph,
        visited: ctx.visited,
        values: ctx.values,
        catalog: ctx.catalog,
      }
      const nextVisited = new Set(ctx.visited)
      nextVisited.add(passVisitKey)
      const base = compileSlotInner(passSlot, {
        ...parentCtx,
        visited: nextVisited,
        exprBudget: ctx.exprBudget,
        conditionBudget: ctx.conditionBudget,
        compileProblems: ctx.compileProblems,
      })
      if (!base) return ''
      if (!ref.column && !ref.field) return base
      const wrappedBase = wrapReceiverIfNeeded(base)
      if (ref.column) return `${wrappedBase}.${columnTag(ref.column)}`
      const field = validIdent(ref.field)
      if (!field) {
        return failCompile(ctx, `Invalid field name "${ref.field ?? ''}"`, ref.mapNodeId)
      }
      return `${wrappedBase}.${escapeXmlText(field)}`
    }
    case 'call_result': {
      const alias = validBinding(ref.alias)
      if (!alias) {
        return failCompile(ctx, `Invalid result alias "${ref.alias}"`)
      }
      const safeAlias = escapeXmlText(alias)
      if (!ref.field) return safeAlias
      const field = validIdent(ref.field)
      if (!field) {
        return failCompile(ctx, `Invalid field name "${ref.field}"`)
      }
      return `${safeAlias}.${escapeXmlText(field)}`
    }
    case 'trigger_payload': {
      if (!ref.field) return 'trigger'
      const field = validIdent(ref.field)
      if (!field) {
        return failCompile(ctx, `Invalid field name "${ref.field}"`)
      }
      return `trigger.${escapeXmlText(field)}`
    }
    case 'transform_output': {
      if (ctx.visited.has(ref.nodeId)) return ''
      const tx = ctx.graph.nodes[ref.nodeId]
      const boundName = ctx.boundNodeIds?.get(ref.nodeId)
      const isExtractOverride = Boolean(
        (ref.column || ref.field) &&
          tx?.kind === 'transform' &&
          tx.config.kind === 'object_transform' &&
          tx.config.mode === 'extract',
      )
      if (boundName && !isExtractOverride) {
        const base = escapeXmlText(boundName)
        if (!ref.column && !ref.field) return base
        if (ref.column) return `${base}.${columnTag(ref.column)}`
        const validField = validIdent(ref.field)
        if (!validField) {
          return failCompile(ctx, `Invalid field name "${ref.field ?? ''}"`, ref.nodeId)
        }
        const field = escapeXmlText(validField)
        if (tx?.kind === 'map_list' || tx?.kind === 'filter_list') {
          const p = escapeXmlText(
            pickUniqueLambdaName('entry', usedNamesForLambda(ctx)),
          )
          return `${base}.map(|${p}| ${p}.${field})`
        }
        const baseIsList = inferRefIsList(
          { kind: 'transform_output', nodeId: ref.nodeId },
          ctx.graph,
        )
        if (!baseIsList) return `${base}.${field}`
        const p = escapeXmlText(
          pickUniqueLambdaName('entry', usedNamesForLambda(ctx)),
        )
        return `${base}.map(|${p}| ${p}.${field})`
      }
      if (tx?.kind === 'map_list' || tx?.kind === 'filter_list') {
        const nextVisited = new Set(ctx.visited)
        nextVisited.add(ref.nodeId)
        const enclosingLoopId = tx.parentLoopId
        const enclosingLambda = enclosingLoopId
          ? (ctx.mapItemNameById?.get(enclosingLoopId) ??
            (enclosingLoopId === ctx.lambdaLoopId ? ctx.lambdaItem : undefined))
          : undefined
        const innerCtx: CompileCtx = {
          ...ctx,
          visited: nextVisited,
          lambdaItem: enclosingLambda,
          lambdaLoopId: enclosingLoopId,
        }
        const base =
          tx.kind === 'filter_list'
            ? compileFilterListNodeInner(tx, innerCtx)
            : compileMapListNodeInner(tx, innerCtx)
        if (!base) return ''
        if (!ref.column && !ref.field) return base
        if (ref.column) return `${base}.${columnTag(ref.column)}`
        const validField = validIdent(ref.field)
        if (!validField) {
          return failCompile(ctx, `Invalid field name "${ref.field ?? ''}"`, ref.nodeId)
        }
        const field = escapeXmlText(validField)
        const p = escapeXmlText(
          pickUniqueLambdaName('entry', usedNamesForLambda(ctx)),
        )
        return `${base}.map(|${p}| ${p}.${field})`
      }
      if (tx?.kind !== 'transform') return ''
      const nextVisited = new Set(ctx.visited)
      nextVisited.add(ref.nodeId)
      const enclosingLoopId = tx.parentLoopId
      const resolvedLambda = enclosingLoopId
        ? (ctx.mapItemNameById?.get(enclosingLoopId) ??
          (enclosingLoopId === ctx.lambdaLoopId ? ctx.lambdaItem : undefined))
        : undefined
      const innerCtx: CompileCtx = {
        ...ctx,
        visited: nextVisited,
        lambdaItem: resolvedLambda,
        lambdaLoopId: enclosingLoopId,
      }
      if (
        (ref.column || ref.field) &&
        tx.config.kind === 'object_transform' &&
        tx.config.mode === 'extract'
      ) {
        const srcSlot = effectiveObjectSourceSlot(ctx.graph, tx)
        if (srcSlot.kind === 'empty') return ''
        const src = compileSlotInner(srcSlot, innerCtx)
        if (!src) return ''
        const isList = ctx.values
          ? resolveSlotValueType(srcSlot, ctx.graph, ctx.values, ctx.catalog)
              .type === 'list'
          : Boolean(tx.config.sourceIsList) ||
            (srcSlot.kind === 'ref' && inferRefIsList(srcSlot.ref, ctx.graph))
        const wrappedSrc = wrapReceiverIfNeeded(src)
        if (ref.column) return `${wrappedSrc}.${columnTag(ref.column)}`
        const validField = validIdent(ref.field)
        if (!validField) {
          return failCompile(ctx, `Invalid field name "${ref.field ?? ''}"`, ref.nodeId)
        }
        const field = escapeXmlText(validField)
        if (!isList) return `${wrappedSrc}.${field}`
        const p = escapeXmlText(
          pickUniqueLambdaName('entry', usedNamesForLambda(ctx)),
        )
        return `${wrappedSrc}.map(|${p}| ${p}.${field})`
      }
      const base = compileTransformNodeInner(tx, innerCtx)
      if (!base) return ''
      if (!ref.column && !ref.field) return base
      const wrappedBase = wrapReceiverIfNeeded(base)
      if (ref.column) return `${wrappedBase}.${columnTag(ref.column)}`
      const validField = validIdent(ref.field)
      if (!validField) {
        return failCompile(ctx, `Invalid field name "${ref.field ?? ''}"`, ref.nodeId)
      }
      const field = escapeXmlText(validField)
      const baseIsList = inferRefIsList(
        { kind: 'transform_output', nodeId: ref.nodeId },
        ctx.graph,
      )
      if (!baseIsList) return `${wrappedBase}.${field}`
      const p = escapeXmlText(
        pickUniqueLambdaName('entry', usedNamesForLambda(ctx)),
      )
      return `${wrappedBase}.map(|${p}| ${p}.${field})`
    }
  }
}

function compileMapListNodeInner(
  mapNode: MapListNode,
  ctx: CompileCtx,
): string {
  const listSlot = effectivePortSlot(
    ctx.graph,
    mapNode.id,
    'list',
    mapNode.list,
  )
  if (listSlot.kind === 'empty') return ''
  const listXml = compileSlotInner(listSlot, ctx)
  if (!listXml) return ''
  const endNode = findLoopEndNode(ctx.graph, mapNode.id)
  if (!endNode) return ''
  const resultSlot = effectivePortSlot(
    ctx.graph,
    endNode.id,
    'result',
    endNode.result,
  )
  if (resultSlot.kind === 'empty') return ''
  const desiredItem = resolveItemName(mapNode.itemName, 'item')
  if (!desiredItem) {
    return failCompile(
      ctx,
      `Map List: item name "${mapNode.itemName}" is not a valid identifier`,
      mapNode.id,
    )
  }
  const usedNames = usedNamesForLambda(ctx, mapNode.id)
  const rawItem = resolveLambdaParamName(
    desiredItem,
    usedNames,
    collectRawExprsInLoop(ctx.graph, mapNode.id),
    ctx,
    mapNode.id,
  )
  if (!rawItem) return ''
  const nextMapNames = new Map(ctx.mapItemNameById)
  nextMapNames.set(mapNode.id, rawItem)
  const nextParentCtxs = new Map(ctx.parentCtxByMapId)
  nextParentCtxs.set(mapNode.id, ctx)
  const nextUsedNames = new Set(usedNames)
  nextUsedNames.add(rawItem)

  const bodyCtx: CompileCtx = {
    ...ctx,
    lambdaItem: rawItem,
    lambdaLoopId: mapNode.id,
    mapItemNameById: nextMapNames,
    parentCtxByMapId: nextParentCtxs,
    usedLambdaNames: nextUsedNames,
  }
  const bodyXml = compileSlotInner(resultSlot, bodyCtx)
  if (!bodyXml) return ''
  const wrappedList = wrapReceiverIfNeeded(listXml)
  const out = `${wrappedList}.map(|${escapeXmlText(rawItem)}| ${bodyXml})`
  return checkCompiledExprSize(out, ctx, mapNode.id) ? out : ''
}

function compileFilterListNodeInner(
  filterNode: FilterListNode,
  ctx: CompileCtx,
): string {
  const listSlot = effectivePortSlot(
    ctx.graph,
    filterNode.id,
    'list',
    filterNode.list,
  )
  if (listSlot.kind === 'empty') return ''
  const listXml = compileSlotInner(listSlot, ctx)
  if (!listXml) return ''
  const endNode = findLoopEndNode(ctx.graph, filterNode.id)
  if (!endNode) return ''
  const endBoolIn =
    getFlowEdgeIndex(ctx.graph.edges).inBoolByNode.get(endNode.id) ??
    EMPTY_FLOW_EDGES
  const keepEdge = endBoolIn.find((e) => e.toPortId === 'keep')
  const discardEdge = endBoolIn.find((e) => e.toPortId === 'discard')
  if ((keepEdge && discardEdge) || (!keepEdge && !discardEdge)) return ''
  const predEdge = keepEdge ?? discardEdge
  if (!predEdge) return ''
  const isDiscard = Boolean(discardEdge)
  const fromNode = ctx.graph.nodes[predEdge.fromNodeId]
  const fromNegated =
    fromNode?.kind === 'condition' && predEdge.fromPortId === 'else'

  const desiredItem = resolveItemName(filterNode.itemName, 'item')
  if (!desiredItem) {
    return failCompile(
      ctx,
      `Filter List: item name "${filterNode.itemName}" is not a valid identifier`,
      filterNode.id,
    )
  }
  const usedNames = usedNamesForLambda(ctx, filterNode.id)
  const rawItem = resolveLambdaParamName(
    desiredItem,
    usedNames,
    collectRawExprsInLoop(ctx.graph, filterNode.id),
    ctx,
    filterNode.id,
  )
  if (!rawItem) return ''
  if (fromNode?.kind === 'loop_start' && predEdge.fromPortId === 'always') {
    const wrapped = wrapReceiverIfNeeded(listXml)
    return `${wrapped}.filter(|${rawItem}| ${isDiscard ? 'false' : 'true'})`
  }
  const nextMapNames = new Map(ctx.mapItemNameById)
  nextMapNames.set(filterNode.id, rawItem)
  const nextParentCtxs = new Map(ctx.parentCtxByMapId)
  nextParentCtxs.set(filterNode.id, ctx)
  const nextUsedNames = new Set(usedNames)
  nextUsedNames.add(rawItem)

  const predBudget: ConditionBudget = {
    remaining: MAX_CONDITION_EXPR_NODES,
    exceeded: false,
  }
  const bodyCtx: CompileCtx = {
    ...ctx,
    lambdaItem: rawItem,
    lambdaLoopId: filterNode.id,
    mapItemNameById: nextMapNames,
    parentCtxByMapId: nextParentCtxs,
    usedLambdaNames: nextUsedNames,
    conditionBudget: predBudget,
  }
  const predXml = compileBoolNodeInner(
    predEdge.fromNodeId,
    bodyCtx,
    isDiscard ? 'not' : null,
    new Set(),
    fromNegated,
    predBudget,
  )
  if (predBudget.exceeded || predBudget.failed) {
    if (ctx.conditionBudget) ctx.conditionBudget.failed = true
    if (ctx.exprBudget) ctx.exprBudget.failed = true
    return ''
  }
  if (!predXml) return ''
  const finalPred = isDiscard ? `!(${predXml})` : predXml
  const wrappedList = wrapReceiverIfNeeded(listXml)
  const out = `${wrappedList}.filter(|${escapeXmlText(rawItem)}| ${finalPred})`
  return checkCompiledExprSize(out, ctx, filterNode.id) ? out : ''
}

function compileTransformNodeInner(
  node: TransformNode,
  ctx: CompileCtx,
): string {
  if (!consumeExprStep(ctx, node.id)) return ''
  const config = node.config
  const portSlot = (portId: string, fallback: SlotValue | undefined) =>
    effectivePortSlot(ctx.graph, node.id, portId, fallback)

  switch (config.kind) {
    case 'expr':
      return unwrapExpressionInner(config.xml)
    case 'filter_rows': {
      const srcRef = effectiveTransformSource(ctx.graph, node)
      if (!srcRef) return ''
      const src = compileValueRefInner(srcRef, ctx)
      if (!src) return ''
      const desiredItem = resolveItemName(config.itemName, 'row')
      if (!desiredItem) {
        return failCompile(
          ctx,
          `Filter Rows: item name "${config.itemName}" is not a valid identifier`,
          node.id,
        )
      }
      const usedNames = usedNamesForLambda(ctx, node.id)
      const predRawExprs: string[] = []
      collectRawExprsInGroup(config.predicate, predRawExprs, ctx.graph)
      const itemName = resolveLambdaParamName(
        desiredItem,
        usedNames,
        predRawExprs,
        ctx,
        node.id,
      )
      if (!itemName) return ''
      const nextUsed = new Set(usedNames)
      nextUsed.add(itemName)
      const pred = compileConditionGroupStrict(config.predicate, {
        ...ctx,
        lambdaItem: itemName,
        usedLambdaNames: nextUsed,
      })
      if (!pred) return ''
      return `${wrapReceiverIfNeeded(src)}.filter(|${escapeXmlText(itemName)}| ${pred})`
    }
    case 'column_aggregate': {
      if (!VALID_AGGREGATE_OPS.has(config.op)) {
        return failCompile(
          ctx,
          `Aggregate: unknown operation "${String(config.op)}"`,
          node.id,
        )
      }
      const srcRef = effectiveTransformSource(ctx.graph, node)
      if (!srcRef) return ''
      const src = compileValueRefInner(srcRef, ctx)
      if (!src) return ''
      const safeSrc = wrapReceiverIfNeeded(src)
      const usedNames = usedNamesForLambda(ctx, node.id)
      if (config.op === 'all' || config.op === 'any') {
        if (config.column) {
          const p = escapeXmlText(pickUniqueLambdaName('row', usedNames))
          return `${safeSrc}.${config.op}(|${p}| ${p}.${columnTag(config.column)})`
        }
        if (config.field) {
          const field = validIdent(config.field)
          if (!field) {
            return failCompile(
              ctx,
              `Aggregate: field name "${config.field}" is not a valid identifier`,
              node.id,
            )
          }
          const p = escapeXmlText(pickUniqueLambdaName('entry', usedNames))
          return `${safeSrc}.${config.op}(|${p}| ${p}.${escapeXmlText(field)})`
        }
        const p = escapeXmlText(pickUniqueLambdaName('item', usedNames))
        return `${safeSrc}.${config.op}(|${p}| ${p})`
      }
      let base = safeSrc
      if (config.column) base += `.${columnTag(config.column)}`
      else if (config.field) {
        const field = validIdent(config.field)
        if (!field) {
          return failCompile(
            ctx,
            `Aggregate: field name "${config.field}" is not a valid identifier`,
            node.id,
          )
        }
        const p = escapeXmlText(pickUniqueLambdaName('entry', usedNames))
        base += `.map(|${p}| ${p}.${escapeXmlText(field)})`
      }
      if (config.op === 'percentile') {
        const raw = config.param
        const parsed =
          raw === undefined
            ? 90
            : typeof raw === 'number'
              ? raw
              : String(raw).trim() === ''
                ? Number.NaN
                : Number(String(raw).trim())
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          return failCompile(
            ctx,
            'Aggregate: percentile must be a number between 0 and 100',
            node.id,
          )
        }
        return `${base}.percentile(${parsed})`
      }
      if (config.op === 'join') {
        const sep = String(config.param ?? ', ')
        return `${base}.join(${rhaiStringText(sep)})`
      }
      if (config.op === 'take') {
        const raw = config.param
        const parsed =
          raw === undefined
            ? 5
            : typeof raw === 'number'
              ? raw
              : String(raw).trim() === ''
                ? Number.NaN
                : Number(String(raw).trim())
        if (!Number.isSafeInteger(parsed) || parsed < 0) {
          return failCompile(
            ctx,
            'Aggregate: take count must be a non-negative whole number',
            node.id,
          )
        }
        return `${base}.take(${parsed})`
      }
      return `${base}.${config.op}()`
    }
    case 'list_item': {
      const srcRef = effectiveTransformSource(ctx.graph, node)
      if (!srcRef) return ''
      const src = compileValueRefInner(srcRef, ctx)
      if (!src) return ''
      const safeSrc = wrapReceiverIfNeeded(src)
      if (config.mode === 'first') return `${safeSrc}.first()`
      if (config.mode === 'last') return `${safeSrc}.last()`
      const idx = compileSlotInner(portSlot('index', config.index), ctx)
      if (!idx) return ''
      return `${safeSrc}.nth(${idx})`
    }
    case 'object_transform': {
      const srcSlot = effectiveObjectSourceSlot(ctx.graph, node)
      const hasSource = srcSlot.kind !== 'empty'
      const src = hasSource ? compileSlotInner(srcSlot, ctx) : ''
      if (hasSource && !src) return ''
      const isList = hasSource
        ? ctx.values
          ? resolveSlotValueType(srcSlot, ctx.graph, ctx.values, ctx.catalog)
              .type === 'list'
          : Boolean(config.sourceIsList) ||
            (srcSlot.kind === 'ref' && inferRefIsList(srcSlot.ref, ctx.graph))
        : false
      const desiredItem = resolveItemName(config.itemName, 'entry')
      if (!desiredItem) {
        return failCompile(
          ctx,
          `Object transform: item name "${config.itemName}" is not a valid identifier`,
          node.id,
        )
      }
      const usedNames = usedNamesForLambda(ctx, node.id)
      let rawItem = desiredItem
      if (isList) {
        const objRawExprs: string[] = []
        for (const f of config.fields) {
          collectRawExprsInSlot(f.value, objRawExprs, ctx.graph)
          const wired = effectivePortSlot(
            ctx.graph,
            node.id,
            `field:${f.id}`,
            undefined,
          )
          collectRawExprsInSlot(wired, objRawExprs, ctx.graph)
        }
        const resolved = resolveLambdaParamName(
          desiredItem,
          usedNames,
          objRawExprs,
          ctx,
          node.id,
        )
        if (!resolved) return ''
        rawItem = resolved
      }
      const nextUsed = new Set(usedNames)
      if (isList) nextUsed.add(rawItem)
      const itemName = escapeXmlText(rawItem)
      const safeSrc = hasSource ? wrapReceiverIfNeeded(src) : ''
      const targetExpr = isList ? itemName : safeSrc
      const bodyCtx: CompileCtx = isList
        ? { ...ctx, lambdaItem: rawItem, usedLambdaNames: nextUsed }
        : ctx

      if (config.mode === 'extract') {
        if (!hasSource) return ''
        if (!config.extractColumn && config.extractField === undefined) {
          return src
        }
        let member: string
        if (config.extractColumn) {
          member = columnTag(config.extractColumn)
        } else {
          const field = validIdent(config.extractField)
          if (!field) {
            return failCompile(
              ctx,
              `Unpack Fields: "${config.extractField ?? ''}" is not a valid field name`,
              node.id,
            )
          }
          member = escapeXmlText(field)
        }
        const extracted = `${targetExpr}.${member}`
        return isList ? `${safeSrc}.map(|${itemName}| ${extracted})` : extracted
      }

      if (config.mode === 'list') {
        const items: string[] = []
        for (const row of config.fields) {
          const wiredEdge = incomingDataEdge(
            ctx.graph,
            node.id,
            `field:${row.id}`,
          )
          let rendered = ''
          if (wiredEdge) {
            const wiredSlot = edgeSourceSlot(ctx.graph, wiredEdge)
            rendered = wiredSlot ? compileSlotInner(wiredSlot, bodyCtx) : ''
          } else if (row.fromColumn && hasSource) {
            rendered = `${targetExpr}.${columnTag(row.fromColumn)}`
          } else if (row.fromField === '$self' && hasSource) {
            rendered = isList ? itemName : src
          } else if (row.fromField && hasSource) {
            const fromField = validIdent(row.fromField)
            if (!fromField) {
              return failCompile(
                ctx,
                `Compose List: "${row.fromField}" is not a valid field name`,
                node.id,
              )
            }
            rendered = `${targetExpr}.${escapeXmlText(fromField)}`
          } else {
            rendered = compileSlotInner(row.value, bodyCtx)
          }
          if (!rendered) return ''
          items.push(rendered)
        }
        const listLiteral = `[${items.join(', ')}]`
        return isList
          ? `${safeSrc}.map(|${itemName}| ${listLiteral})`
          : listLiteral
      }

      const entries: string[] = []
      const seenKeys = new Set<string>()
      for (const row of config.fields) {
        let keyXml = ''
        if (row.keyColumn) {
          const colKey = `col:${row.keyColumn}`
          if (seenKeys.has(colKey)) {
            return failCompile(ctx, 'Duplicate field column in object transform', node.id)
          }
          seenKeys.add(colKey)
          keyXml = columnTag(row.keyColumn)
        } else {
          const validKey = validIdent(row.key)
          if (!validKey) {
            return failCompile(
              ctx,
              `Object transform: "${row.key}" is not a valid field name`,
              node.id,
            )
          }
          if (seenKeys.has(validKey)) {
            return failCompile(
              ctx,
              `Object transform: duplicate field name "${validKey}"`,
              node.id,
            )
          }
          seenKeys.add(validKey)
          keyXml = escapeXmlText(validKey)
        }
        const wiredEdges = incomingDataEdges(
          ctx.graph,
          node.id,
          `field:${row.id}`,
        )
        let rendered = ''
        if (wiredEdges.length > 0) {
          const wiredSlot = effectivePortSlot(
            ctx.graph,
            node.id,
            `field:${row.id}`,
            undefined,
          )
          rendered =
            wiredSlot.kind !== 'empty'
              ? compileSlotInner(wiredSlot, bodyCtx)
              : ''
        } else if (row.fromColumn && hasSource) {
          rendered = `${targetExpr}.${columnTag(row.fromColumn)}`
        } else if (row.fromField === '$self' && hasSource) {
          rendered = isList ? itemName : src
        } else if (row.fromField && hasSource) {
          const fromField = validIdent(row.fromField)
          if (!fromField) {
            return failCompile(
              ctx,
              `Object transform: "${row.fromField}" is not a valid source field name`,
              node.id,
            )
          }
          rendered = `${targetExpr}.${escapeXmlText(fromField)}`
        } else {
          rendered = compileSlotInner(row.value, bodyCtx)
        }
        if (!rendered) return ''
        entries.push(`${keyXml}: ${rendered}`)
      }
      if (entries.length === 0) return ''
      const mapLiteral = `#{ ${entries.join(', ')} }`
      if (config.mode === 'merge') {
        if (!hasSource) return ''
        const merged = `(${targetExpr} + ${mapLiteral})`
        return isList ? `${safeSrc}.map(|${itemName}| ${merged})` : merged
      }
      return isList ? `${safeSrc}.map(|${itemName}| ${mapLiteral})` : mapLiteral
    }
    case 'math': {
      const left = compileSlotInner(portSlot('left', config.left), ctx)
      if (!left) return ''
      if (
        config.op === 'round' ||
        config.op === 'floor' ||
        config.op === 'ceil' ||
        config.op === 'abs'
      ) {
        return `${wrapReceiverIfNeeded(left)}.${config.op}()`
      }
      if (config.op === 'clamp') {
        const min = compileSlotInner(portSlot('min', config.min), ctx)
        const max = compileSlotInner(portSlot('max', config.max), ctx)
        if (!min || !max) return ''
        return `clamp(${left}, ${min}, ${max})`
      }
      const right = compileSlotInner(portSlot('right', config.right), ctx)
      if (!right) return ''
      const op =
        config.op === 'add'
          ? '+'
          : config.op === 'sub'
            ? '-'
            : config.op === 'mul'
              ? '*'
              : '/'
      const out = `(${wrapOperandIfNeeded(left)} ${op} ${wrapOperandIfNeeded(right)})`
      return checkCompiledExprSize(out, ctx, node.id) ? out : ''
    }
    case 'date_calc': {
      const base = compileSlotInner(portSlot('base', config.base), ctx)
      if (!base) return ''
      if (config.op === 'since_now') return `time.since(${base})`
      if (config.op === 'format') {
        return `${wrapReceiverIfNeeded(base)}.format(${rhaiStringText(config.format ?? '2006-01-02')})`
      }
      const amt = compileSlotInner(portSlot('amount', config.amount), ctx)
      if (!amt) return ''
      const safeBase = wrapOperandIfNeeded(base)
      const safeAmt = wrapOperandIfNeeded(amt)
      if (config.op === 'add_days') return `(${safeBase} + ${safeAmt} * time.day)`
      if (config.op === 'sub_days') return `(${safeBase} - ${safeAmt} * time.day)`
      return `(${safeBase} + ${safeAmt} * time.hour)`
    }
    case 'string_op': {
      if (!VALID_STRING_OPS.has(config.op)) {
        return failCompile(
          ctx,
          `Text transform: unknown operation "${String(config.op)}"`,
          node.id,
        )
      }
      const input = compileSlotInner(portSlot('input', config.input), ctx)
      if (!input) return ''
      return `${wrapReceiverIfNeeded(input)}.${config.op}()`
    }
    case 'conditional': {
      const whenEdge = incomingBoolEdges(ctx.graph, node.id).find(
        (e) => e.toPortId === 'when',
      )
      const condBudget: ConditionBudget = {
        remaining: MAX_CONDITION_EXPR_NODES,
        exceeded: false,
      }
      const condXml = whenEdge
        ? compileBoolNodeInner(
            whenEdge.fromNodeId,
            { ...ctx, conditionBudget: condBudget },
            null,
            new Set(),
            whenEdge.fromPortId === 'else',
            condBudget,
          )
        : config.condition && config.condition.rows.length > 0
          ? compileConditionGroupStrict(config.condition, {
              ...ctx,
              conditionBudget: condBudget,
            })
          : ''
      if (condBudget.exceeded || condBudget.failed) {
        if (ctx.conditionBudget) ctx.conditionBudget.failed = true
        if (ctx.exprBudget) ctx.exprBudget.failed = true
        return ''
      }
      if (!condXml) return ''
      const thenXml = compileSlotInner(portSlot('then', config.whenTrue), ctx)
      const elseXml = compileSlotInner(portSlot('else', config.whenFalse), ctx)
      if (!thenXml || !elseXml) return ''
      const out = `if ${condXml} { ${thenXml} } else { ${elseXml} }`
      return checkCompiledExprSize(out, ctx, node.id) ? out : ''
    }
    case 'plugin_query': {
      const id = config.pluginInstallationId.trim()
      const rawFn = config.functionName.trim()
      if (!id || !rawFn) return ''
      const fnName = validIdent(rawFn)
      if (!fnName) {
        return failCompile(
          ctx,
          `Plugin query function "${rawFn}" is not a valid identifier`,
          node.id,
        )
      }
      const plugin = ctx.catalog?.plugins.find((p) => p.id === id)
      const fn = plugin?.functions.find(
        (f) => f.name === fnName && f.kind === 'query',
      )
      let maxWiredArg = -1
      const queryDataIn =
        getFlowEdgeIndex(ctx.graph.edges).inDataByNode.get(node.id) ??
        EMPTY_FLOW_EDGES
      for (const e of queryDataIn) {
        const m = /^arg:(\d+)$/.exec(e.toPortId)
        if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
      }
      const argCount = fn
        ? fn.params.length
        : Math.max(config.args.length, maxWiredArg + 1)
      const renderedArgs: string[] = []
      for (let i = 0; i < argCount; i += 1) {
        const slot = portSlot(`arg:${i}`, config.args[i])
        const compiled = compileSlotInner(slot, ctx)
        if (!compiled) return ''
        renderedArgs.push(compiled)
      }
      const call = `${pluginTag(id)}.${escapeXmlText(fnName)}(${renderedArgs.join(', ')})`
      if (config.field !== undefined && config.field !== '') {
        const field = validIdent(config.field)
        if (!field) {
          return failCompile(
            ctx,
            `Plugin query field "${config.field}" is not a valid identifier`,
            node.id,
          )
        }
        return `${call}.${escapeXmlText(field)}`
      }
      return call
    }
  }
}

function compileConditionRowInner(
  row: ConditionRow,
  ctx: CompileCtx,
  nodeId?: string,
): string {
  if (row.kind === 'expr') return unwrapExpressionInner(row.xml)
  const leftSlot = nodeId
    ? effectivePortSlot(ctx.graph, nodeId, 'left', row.left)
    : row.left
  const rightSlot = nodeId
    ? effectivePortSlot(ctx.graph, nodeId, 'right', row.right)
    : row.right
  const left = compileSlotInner(leftSlot, ctx)
  if (!left) return ''
  const safeLeft = wrapReceiverIfNeeded(left)
  switch (row.operator) {
    case 'is_empty':
      return `${safeLeft}.is_empty()`
    case 'is_set':
      return `${safeLeft}.is_set()`
    case 'is_true':
      return `${safeLeft} == true`
    case 'is_false':
      return `${safeLeft} == false`
    case 'contains':
    case 'list_contains': {
      const right = compileSlotInner(rightSlot, ctx)
      return right ? `${safeLeft}.contains(${right})` : ''
    }
    case 'list_any':
    case 'list_all': {
      const desiredItem = resolveItemName(row.itemName, 'entry')
      if (!desiredItem) {
        return failCompile(
          ctx,
          `Condition: item name "${row.itemName ?? ''}" is not a valid identifier`,
          nodeId,
          'condition',
        )
      }
      const usedNames = usedNamesForLambda(ctx, nodeId)
      const predRawExprs: string[] = []
      collectRawExprsInGroup(row.itemPredicate, predRawExprs, ctx.graph)
      const itemName = resolveLambdaParamName(
        desiredItem,
        usedNames,
        predRawExprs,
        ctx,
        nodeId,
        'condition',
      )
      if (!itemName) return ''
      const nextUsed = new Set(usedNames)
      nextUsed.add(itemName)
      const pred = row.itemPredicate
        ? compileConditionGroupStrict(row.itemPredicate, {
            ...ctx,
            lambdaItem: itemName,
            usedLambdaNames: nextUsed,
          })
        : ''
      if (!pred) return ''
      const method = row.operator === 'list_any' ? 'any' : 'all'
      return `${safeLeft}.${method}(|${escapeXmlText(itemName)}| ${pred})`
    }
    case 'starts_with': {
      const right = compileSlotInner(rightSlot, ctx)
      return right ? `${safeLeft}.starts_with(${right})` : ''
    }
    case 'ends_with': {
      const right = compileSlotInner(rightSlot, ctx)
      return right ? `${safeLeft}.ends_with(${right})` : ''
    }
    default: {
      const right = compileSlotInner(rightSlot, ctx)
      if (!right) return ''
      const safeRight = wrapOperandIfNeeded(right)
      const sym =
        row.operator === 'eq'
          ? '=='
          : row.operator === 'neq'
            ? '!='
            : row.operator === 'gt'
              ? '&gt;'
              : row.operator === 'gte'
                ? '&gt;='
                : row.operator === 'lt'
                  ? '&lt;'
                  : '&lt;='
      return `${safeLeft} ${sym} ${safeRight}`
    }
  }
}

function compileConditionGroupStrict(
  group: ConditionGroup,
  ctx: CompileCtx,
): string {
  if (group.rows.length === 0) return ''
  const parts: string[] = []
  for (const row of group.rows) {
    const compiled = compileConditionRowInner(row, ctx)
    if (!compiled) return ''
    parts.push(compiled)
  }
  if (parts.length === 1) return parts[0]
  const joiner = group.combinator === 'or' ? ' || ' : ' &amp;&amp; '
  return parts.map(wrapLogicOperandIfNeeded).join(joiner)
}

function compileBoolNodeInner(
  nodeId: string,
  ctx: CompileCtx,
  parentOp: 'and' | 'or' | 'not' | null,
  visited: Set<string>,
  negated = false,
  budget: ConditionBudget = ctx.conditionBudget ?? {
    remaining: MAX_CONDITION_EXPR_NODES,
    exceeded: false,
  },
): string {
  if (budget.failed) return ''
  if (budget.exceeded || budget.remaining <= 0) {
    budget.exceeded = true
    budget.nodeId ??= nodeId
    recordCompileProblem(ctx, {
      part: 'condition',
      index: 0,
      nodeId: budget.nodeId,
      live: true,
      incomplete: false,
      message: `Condition logic exceeds maximum complexity of ${MAX_CONDITION_EXPR_NODES} expanded checks`,
    })
    return ''
  }
  budget.remaining -= 1
  if (visited.has(nodeId)) return ''
  const node = ctx.graph.nodes[nodeId]
  if (!node) return ''
  const rowCtx: CompileCtx =
    ctx.conditionBudget === budget ? ctx : { ...ctx, conditionBudget: budget }

  if (node.kind === 'condition') {
    const compiled = compileConditionRowInner(node.row, rowCtx, node.id)
    if (!compiled || budget.failed || budget.exceeded) return ''
    if (negated) return `!${wrapInParens(compiled)}`
    if (
      node.row.kind === 'expr' &&
      parentOp !== null &&
      parentOp !== 'not'
    ) {
      return wrapLogicOperandIfNeeded(compiled)
    }
    return compiled
  }

  if (node.kind === 'logic_gate') {
    const nextVisited = new Set(visited)
    nextVisited.add(nodeId)
    const inputs = logicGateInputEntries(ctx.graph, node.id)
    if (node.op === 'not') {
      const child = inputs[0]
      if (!child) return ''
      if (child.negated) {
        const inner = compileBoolNodeInner(
          child.nodeId,
          rowCtx,
          negated ? 'not' : parentOp,
          nextVisited,
          false,
          budget,
        )
        if (!inner || budget.exceeded || budget.failed) return ''
        return negated ? `!(${inner})` : inner
      }
      const inner = compileBoolNodeInner(
        child.nodeId,
        rowCtx,
        'not',
        nextVisited,
        false,
        budget,
      )
      if (!inner || budget.exceeded || budget.failed) return ''
      return negated ? inner : `!(${inner})`
    }
    const parts: string[] = []
    for (const child of inputs) {
      const p = compileBoolNodeInner(
        child.nodeId,
        rowCtx,
        node.op,
        nextVisited,
        child.negated,
        budget,
      )
      if (budget.exceeded || budget.failed) return ''
      if (p !== '') parts.push(p)
    }
    if (parts.length === 0) return ''
    if (parts.length === 1) {
      return negated ? `!(${parts[0]})` : parts[0]
    }
    if (node.op === 'and') {
      const joined = parts.join(' &amp;&amp; ')
      const out = negated
        ? `!(${joined})`
        : parentOp === 'or'
          ? `(${joined})`
          : joined
      return checkCompiledExprSize(out, rowCtx, node.id) ? out : ''
    }
    const joined = parts.join(' || ')
    const out = negated
      ? `!(${joined})`
      : parentOp === 'and'
        ? `(${joined})`
        : joined
    return checkCompiledExprSize(out, rowCtx, node.id) ? out : ''
  }

  return ''
}

function compileTemplateRef(ref: ValueRef, ctx: CompileCtx): string {
  if (
    ref.kind === 'page_value' &&
    !ref.path?.length &&
    !ref.column &&
    !ref.field
  ) {
    const tag = valueTag(ref.attrs, ref.of)
    if (!tag) {
      return failCompile(ctx, 'Value reference has invalid attributes')
    }
    return tag
  }
  if (
    ref.kind === 'item_field' &&
    !ctx.lambdaItem &&
    (ref.column || ref.field)
  ) {
    if (!ref.column && ref.field) {
      const field = validIdent(ref.field)
      if (!field) {
        return failCompile(ctx, `Invalid field name "${ref.field}"`)
      }
      return itemTag({ field, old: ref.old })
    }
    return itemTag({ column: ref.column, field: ref.field, old: ref.old })
  }
  const inner = compileValueRefInner(ref, ctx)
  return inner ? `<code>${inner}</code>` : ''
}

function compileTemplateSegment(
  seg: TemplateSegment,
  ctx: CompileCtx,
  resolvedInputs?: Readonly<Record<string, SlotValue>>,
): string {
  if (seg.kind === 'text') return escapeXmlText(seg.text)
  if (seg.kind === 'expr') {
    const inner = unwrapExpressionInner(seg.xml)
    return inner ? `<code>${inner}</code>` : ''
  }
  if (seg.kind === 'input') {
    const bound = resolvedInputs?.[seg.inputId]
    if (!bound || bound.kind === 'empty') return ''
    if (bound.kind === 'ref') return compileTemplateRef(bound.ref, ctx)
    if (bound.kind === 'expr') {
      const inner = unwrapExpressionInner(bound.xml)
      return inner ? `<code>${inner}</code>` : ''
    }
    const inner = compileSlotInner(bound, ctx)
    return inner ? `<code>${inner}</code>` : ''
  }
  return compileTemplateRef(seg.ref, ctx)
}

export function compileSlotInner(slot: SlotValue, ctx: CompileCtx): string {
  if (!consumeExprStep(ctx)) return ''
  switch (slot.kind) {
    case 'empty':
      return ''
    case 'clear':
      return '()'
    case 'literal':
      switch (slot.valueType) {
        case 'string':
        case 'url':
          return rhaiStringText(String(slot.value))
        case 'integer': {
          const n =
            typeof slot.value === 'number'
              ? slot.value
              : typeof slot.value === 'string' &&
                  STRICT_INT_RE.test(slot.value.trim())
                ? Number(slot.value.trim())
                : Number.NaN
          if (!Number.isSafeInteger(n)) {
            return failCompile(ctx, `Invalid integer literal "${String(slot.value)}"`)
          }
          return String(n)
        }
        case 'float': {
          if (typeof slot.value === 'number') {
            if (!Number.isFinite(slot.value)) {
              return failCompile(ctx, `Invalid number literal "${String(slot.value)}"`)
            }
            return String(slot.value)
          }
          if (typeof slot.value === 'string') {
            const trimmed = slot.value.trim()
            if (STRICT_FLOAT_RE.test(trimmed)) {
              const n = Number(trimmed)
              if (Number.isFinite(n)) {
                return trimmed.startsWith('+') ? trimmed.slice(1) : trimmed
              }
            }
          }
          return failCompile(ctx, `Invalid number literal "${String(slot.value)}"`)
        }
        case 'boolean':
          return slot.value ? 'true' : 'false'
        case 'date':
          return rhaiDateLiteral(String(slot.value))
        case 'user':
          return String(slot.value) ? userTag(String(slot.value)) : ''
        case 'group': {
          const name = String(slot.value).trim().toLowerCase()
          return name ? `group(${rhaiStringText(name)})` : ''
        }
      }
      return ''
    case 'ref':
      return compileValueRefInner(slot.ref, ctx)
    case 'template': {
      type ResolvedPart =
        | { kind: 'text'; text: string }
        | { kind: 'code'; inner: string }
      const merged: ResolvedPart[] = []
      for (const seg of slot.segments) {
        if (seg.kind === 'text') {
          if (seg.text === '') continue
          const prev = merged[merged.length - 1]
          if (prev?.kind === 'text') prev.text += seg.text
          else merged.push({ kind: 'text', text: seg.text })
          continue
        }
        const inner =
          seg.kind === 'expr'
            ? unwrapExpressionInner(seg.xml)
            : seg.kind === 'input'
              ? slot.resolvedInputs?.[seg.inputId]
                ? compileSlotInner(slot.resolvedInputs[seg.inputId], ctx)
                : ''
              : compileValueRefInner(seg.ref, ctx)
        if (
          ctx.exprBudget?.failed ||
          ctx.exprBudget?.exceeded ||
          ctx.conditionBudget?.failed ||
          ctx.conditionBudget?.exceeded
        ) {
          return ''
        }
        if (inner) merged.push({ kind: 'code', inner })
      }
      const pieces = merged
        .map((part, idx) => {
          if (part.kind === 'text') {
            const interpAfter =
              idx + 1 < merged.length && merged[idx + 1].kind === 'code'
            return escapeXmlText(
              escapeRhaiTemplateText(part.text, idx === 0, interpAfter),
            )
          }
          return `\${${part.inner}}`
        })
        .join('')
      return `\`${pieces}\``
    }
    case 'record': {
      const entries: string[] = []
      for (const key of Object.keys(slot.fields).sort()) {
        if (!isValidRhaiIdentifier(key)) {
          return failCompile(ctx, `Object value: "${key}" is not a valid field name`)
        }
        const v = slot.fields[key]
        if (!v || v.kind === 'empty') continue
        const compiled = compileSlotInner(v, ctx)
        if (!compiled) return ''
        entries.push(`${escapeXmlText(key)}: ${compiled}`)
      }
      return entries.length > 0 ? `#{ ${entries.join(', ')} }` : '#{}'
    }
    case 'list': {
      const parts: Array<{ inner: string; isList: boolean }> = []
      for (const item of slot.items) {
        if (item.kind === 'empty') return ''
        const compiled = compileSlotInner(item, ctx)
        if (!compiled) return ''
        const isList =
          (slot.syntheticMerge === true || item.kind !== 'list') &&
          (ctx.values
            ? resolveSlotValueType(item, ctx.graph, ctx.values, ctx.catalog)
                .type === 'list'
            : item.kind === 'list' ||
              (item.kind === 'literal' && item.valueType === 'group') ||
              (item.kind === 'ref' && inferRefIsList(item.ref, ctx.graph)))
        parts.push({ inner: compiled, isList })
      }
      if (parts.length === 0) return '[]'
      if (parts.every((p) => !p.isList)) {
        return `[${parts.map((p) => p.inner).join(', ')}]`
      }
      let expr = ''
      let idx = 0
      if (!parts[0].isList) {
        const leading: string[] = []
        while (idx < parts.length && !parts[idx].isList) {
          leading.push(parts[idx].inner)
          idx += 1
        }
        expr = `[${leading.join(', ')}]`
      } else {
        expr = wrapReceiverIfNeeded(parts[0].inner)
        idx = 1
      }
      while (idx < parts.length) {
        if (parts[idx].isList) {
          expr = `${expr}.append_all(${parts[idx].inner})`
          idx += 1
        } else {
          const chunk: string[] = []
          while (idx < parts.length && !parts[idx].isList && chunk.length < 4) {
            chunk.push(parts[idx].inner)
            idx += 1
          }
          expr = `${expr}.append(${chunk.join(', ')})`
        }
      }
      return expr
    }
    case 'conditional': {
      const cond = compileConditionGroupStrict(slot.condition, ctx)
      const t = compileSlotInner(slot.whenTrue, ctx)
      const f = compileSlotInner(slot.whenFalse, ctx)
      if (!cond || !t || !f) return ''
      return `if ${cond} { ${t} } else { ${f} }`
    }
    case 'expr':
      return unwrapExpressionInner(slot.xml)
  }
}

function buildLoopTracePlan(
  loopNode: MapListNode | FilterListNode,
  ctx: CompileCtx,
  depth = 1,
): LoopTracePlan | null {
  if (depth > MAX_FLOW_NESTING_DEPTH) return null
  const graph = ctx.graph
  const startNode = findLoopStartNode(graph, loopNode.id)
  const endNode = findLoopEndNode(graph, loopNode.id)
  if (!startNode || !endNode) return null

  const listSlot = effectivePortSlot(graph, loopNode.id, 'list', loopNode.list)
  if (listSlot.kind === 'empty') return null
  const listInner = compileSlotInner(listSlot, ctx)
  if (!listInner) return null
  const listXml = wrapCodeXml(listInner)

  const desiredItem = resolveItemName(loopNode.itemName, 'item')
  if (!desiredItem) return null
  const usedNames = usedNamesForLambda(ctx, loopNode.id)
  if (
    usedNames.has(desiredItem) &&
    rawExprsMentionIdent(
      collectRawExprsInLoop(graph, loopNode.id),
      desiredItem,
    )
  ) {
    return null
  }
  const rawItem = pickUniqueLambdaName(desiredItem, usedNames)

  const startLabel = truncateUtf8(
    startNode.label?.trim() || 'Each item',
    MAX_TRACE_LABEL_BYTES,
  )
  const endLabel = truncateUtf8(
    endNode.label?.trim() ||
      (loopNode.kind === 'filter_list' ? 'Keep or Discard' : 'Mapped item'),
    MAX_TRACE_LABEL_BYTES,
  )

  if (loopNode.kind === 'filter_list') {
    const endBoolIn =
      getFlowEdgeIndex(graph.edges).inBoolByNode.get(endNode.id) ??
      EMPTY_FLOW_EDGES
    const keepEdge = endBoolIn.find((e) => e.toPortId === 'keep')
    const discardEdge = endBoolIn.find((e) => e.toPortId === 'discard')
    if ((keepEdge && discardEdge) || (!keepEdge && !discardEdge)) return null
    const predEdge = keepEdge ?? discardEdge
    if (!predEdge) return null
    const fromNode = graph.nodes[predEdge.fromNodeId]
    if (fromNode?.kind === 'loop_start' && predEdge.fromPortId === 'always') {
      return {
        mode: 'filter_list',
        item: rawItem,
        list: listXml,
        start: { node_id: startNode.id, label: startLabel },
        end: { node_id: endNode.id, label: endLabel },
        always: !discardEdge,
      }
    }
  }

  const nextMapNames = new Map(ctx.mapItemNameById)
  nextMapNames.set(loopNode.id, rawItem)
  const nextParentCtxs = new Map(ctx.parentCtxByMapId)
  nextParentCtxs.set(loopNode.id, ctx)
  const nextUsedNames = new Set(usedNames)
  nextUsedNames.add(rawItem)

  const baseBodyCtx: CompileCtx = {
    ...ctx,
    lambdaItem: rawItem,
    lambdaLoopId: loopNode.id,
    mapItemNameById: nextMapNames,
    parentCtxByMapId: nextParentCtxs,
    usedLambdaNames: nextUsedNames,
    loopTracePlans: undefined,
  }
  const mapInputByInputId = new Map<
    string,
    Extract<FlowNode, { kind: 'map_input' }>
  >()
  for (const candidate of Object.values(graph.nodes)) {
    if (
      candidate.kind === 'map_input' &&
      candidate.parentLoopId === loopNode.id
    ) {
      mapInputByInputId.set(candidate.inputId, candidate)
    }
  }

  const passInputPlans: LoopInputPlan[] = []
  const boundMapInputKeys = new Map(ctx.boundMapInputKeys)
  let nextInputNum = 1
  const ensurePassInput = (inputId: string): boolean => {
    const key = `${loopNode.id}:${inputId}`
    if (boundMapInputKeys.has(key)) return true
    const inputNode = mapInputByInputId.get(inputId)
    if (!inputNode) return true
    const passSlot = effectivePortSlot(graph, loopNode.id, `pass:${inputId}`, {
      kind: 'empty',
    })
    if (passSlot.kind === 'empty') return false
    const passInner = compileSlotInner(passSlot, ctx)
    if (!passInner) return false
    const binding = `_mi${depth}_${nextInputNum++}`
    const passMeta = loopNode.passInputs?.find((p) => p.id === inputId)
    const label = truncateUtf8(
      inputNode.label?.trim() || passMeta?.key?.trim() || 'Input',
      MAX_TRACE_LABEL_BYTES,
    )
    boundMapInputKeys.set(key, binding)
    passInputPlans.push({
      node_id: inputNode.id,
      label,
      binding,
      expr: wrapCodeXml(passInner),
    })
    return true
  }
  const bindingByNodeId = new Map<string, string>()
  let nextStepNum = 1
  const bindingForNode = (nodeId: string): string => {
    const existing = bindingByNodeId.get(nodeId)
    if (existing) return existing
    const created = `_i${depth}_${nextStepNum++}`
    bindingByNodeId.set(nodeId, created)
    return created
  }

  const isDescendantOfLoop = (
    candidateId: string,
    ancestorId: string,
  ): boolean => {
    const visitedParents = new Set<string>()
    let cur = graph.nodes[candidateId]?.parentLoopId
    while (cur && !visitedParents.has(cur)) {
      if (cur === ancestorId) return true
      visitedParents.add(cur)
      cur = graph.nodes[cur]?.parentLoopId
    }
    return false
  }

  const collectRefDeps = (
    ref: ValueRef,
    outNodes: string[],
    outInputs: string[],
    seen: Set<string>,
  ): void => {
    if (ref.kind === 'map_input') {
      if (ref.mapNodeId === loopNode.id) {
        if (!outInputs.includes(ref.inputId)) {
          outInputs.push(ref.inputId)
        }
        return
      }
      if (isDescendantOfLoop(ref.mapNodeId, loopNode.id)) {
        const passKey = `pass:${ref.mapNodeId}:${ref.inputId}`
        if (seen.has(passKey)) return
        seen.add(passKey)
        collectSlotDeps(
          effectivePortSlot(graph, ref.mapNodeId, `pass:${ref.inputId}`, {
            kind: 'empty',
          }),
          outNodes,
          outInputs,
          seen,
        )
      }
      return
    }
    if (ref.kind !== 'transform_output') return
    const tx = graph.nodes[ref.nodeId]
    if (!tx) return
    if (tx.parentLoopId !== loopNode.id) {
      if (isDescendantOfLoop(tx.id, loopNode.id)) {
        collectNodeDataDeps(tx, outNodes, outInputs, seen)
      }
      return
    }
    const isExtractOverride = Boolean(
      (ref.column || ref.field) &&
        tx.kind === 'transform' &&
        tx.config.kind === 'object_transform' &&
        tx.config.mode === 'extract',
    )
    if (isExtractOverride && tx.kind === 'transform') {
      if (seen.has(`extract:${tx.id}`)) return
      seen.add(`extract:${tx.id}`)
      collectSlotDeps(
        effectiveObjectSourceSlot(graph, tx),
        outNodes,
        outInputs,
        seen,
      )
      return
    }
    if (!outNodes.includes(tx.id)) {
      outNodes.push(tx.id)
    }
  }

  const collectCondGroupDeps = (
    group: ConditionGroup,
    outNodes: string[],
    outInputs: string[],
    seen: Set<string>,
  ): void => {
    for (const row of group.rows) {
      if (row.kind !== 'compare') continue
      collectSlotDeps(row.left, outNodes, outInputs, seen)
      if (row.right) collectSlotDeps(row.right, outNodes, outInputs, seen)
      if (row.itemPredicate) {
        collectCondGroupDeps(row.itemPredicate, outNodes, outInputs, seen)
      }
    }
  }

  const collectSlotDeps = (
    slot: SlotValue | undefined,
    outNodes: string[],
    outInputs: string[],
    seen: Set<string>,
  ): void => {
    if (!slot) return
    switch (slot.kind) {
      case 'ref':
        collectRefDeps(slot.ref, outNodes, outInputs, seen)
        break
      case 'template':
        for (const seg of slot.segments) {
          if (seg.kind === 'ref') {
            collectRefDeps(seg.ref, outNodes, outInputs, seen)
          } else if (seg.kind === 'input') {
            collectSlotDeps(
              slot.resolvedInputs?.[seg.inputId],
              outNodes,
              outInputs,
              seen,
            )
          }
        }
        break
      case 'record':
        for (const v of Object.values(slot.fields)) {
          collectSlotDeps(v, outNodes, outInputs, seen)
        }
        break
      case 'list':
        for (const v of slot.items) {
          collectSlotDeps(v, outNodes, outInputs, seen)
        }
        break
      case 'conditional':
        collectCondGroupDeps(slot.condition, outNodes, outInputs, seen)
        collectSlotDeps(slot.whenTrue, outNodes, outInputs, seen)
        collectSlotDeps(slot.whenFalse, outNodes, outInputs, seen)
        break
      default:
        break
    }
  }

  const collectBoolNodeDataDeps = (
    boolNodeId: string,
    outNodes: string[],
    outInputs: string[],
    seen: Set<string>,
  ): void => {
    if (seen.has(`bool:${boolNodeId}`)) return
    seen.add(`bool:${boolNodeId}`)
    const bn = graph.nodes[boolNodeId]
    if (!bn) return
    if (bn.kind === 'condition') {
      collectNodeDataDeps(bn, outNodes, outInputs, seen)
      return
    }
    if (bn.kind === 'logic_gate') {
      for (const inp of logicGateInputEntries(graph, bn.id)) {
        collectBoolNodeDataDeps(inp.nodeId, outNodes, outInputs, seen)
      }
    }
  }

  const collectNodeDataDeps = (
    node: FlowNode,
    outNodes: string[],
    outInputs: string[],
    seen: Set<string>,
    excludePorts?: ReadonlySet<string>,
  ): void => {
    if (seen.has(`node:${node.id}`)) return
    seen.add(`node:${node.id}`)
    const incomingData =
      getFlowEdgeIndex(graph.edges).inDataByNode.get(node.id) ?? EMPTY_FLOW_EDGES
    for (const edge of incomingData) {
      if (excludePorts?.has(edge.toPortId)) continue
      const wiredSlot = edgeSourceSlot(graph, edge)
      if (wiredSlot) {
        collectSlotDeps(wiredSlot, outNodes, outInputs, seen)
      }
      const src = graph.nodes[edge.fromNodeId]
      if (
        src?.kind === 'value_source' &&
        (src.parentLoopId === loopNode.id ||
          isDescendantOfLoop(src.id, loopNode.id)) &&
        (src.value?.kind === 'record' || src.value?.kind === 'template')
      ) {
        collectNodeDataDeps(src, outNodes, outInputs, seen)
      }
    }
    if (node.kind === 'value_source') {
      if (node.value) collectSlotDeps(node.value, outNodes, outInputs, seen)
      else collectRefDeps(node.ref, outNodes, outInputs, seen)
      return
    }
    if (node.kind === 'transform') {
      const cfg = node.config
      if (cfg.kind === 'filter_rows') {
        const srcRef = effectiveTransformSource(graph, node)
        if (srcRef) collectRefDeps(srcRef, outNodes, outInputs, seen)
        collectCondGroupDeps(cfg.predicate, outNodes, outInputs, seen)
      } else if (cfg.kind === 'column_aggregate' || cfg.kind === 'list_item') {
        const srcRef = effectiveTransformSource(graph, node)
        if (srcRef) collectRefDeps(srcRef, outNodes, outInputs, seen)
        if (cfg.kind === 'list_item') {
          collectSlotDeps(
            effectivePortSlot(graph, node.id, 'index', cfg.index),
            outNodes,
            outInputs,
            seen,
          )
        }
      } else if (cfg.kind === 'object_transform') {
        collectSlotDeps(
          effectiveObjectSourceSlot(graph, node),
          outNodes,
          outInputs,
          seen,
        )
        for (const row of cfg.fields) {
          collectSlotDeps(row.value, outNodes, outInputs, seen)
        }
      } else if (cfg.kind === 'math') {
        collectSlotDeps(
          effectivePortSlot(graph, node.id, 'left', cfg.left),
          outNodes,
          outInputs,
          seen,
        )
        collectSlotDeps(
          effectivePortSlot(graph, node.id, 'right', cfg.right),
          outNodes,
          outInputs,
          seen,
        )
        collectSlotDeps(
          effectivePortSlot(graph, node.id, 'min', cfg.min),
          outNodes,
          outInputs,
          seen,
        )
        collectSlotDeps(
          effectivePortSlot(graph, node.id, 'max', cfg.max),
          outNodes,
          outInputs,
          seen,
        )
      } else if (cfg.kind === 'date_calc') {
        collectSlotDeps(
          effectivePortSlot(graph, node.id, 'base', cfg.base),
          outNodes,
          outInputs,
          seen,
        )
        collectSlotDeps(
          effectivePortSlot(graph, node.id, 'amount', cfg.amount),
          outNodes,
          outInputs,
          seen,
        )
      } else if (cfg.kind === 'string_op') {
        collectSlotDeps(
          effectivePortSlot(graph, node.id, 'input', cfg.input),
          outNodes,
          outInputs,
          seen,
        )
      } else if (cfg.kind === 'plugin_query') {
        for (let i = 0; i < cfg.args.length; i += 1) {
          collectSlotDeps(
            effectivePortSlot(graph, node.id, `arg:${i}`, cfg.args[i]),
            outNodes,
            outInputs,
            seen,
          )
        }
      } else if (cfg.kind === 'conditional') {
        if (cfg.condition) {
          collectCondGroupDeps(cfg.condition, outNodes, outInputs, seen)
        }
        if (node.parentLoopId !== loopNode.id) {
          const whenEdge = incomingBoolEdges(graph, node.id).find(
            (e) => e.toPortId === 'when',
          )
          if (whenEdge) {
            collectBoolNodeDataDeps(
              whenEdge.fromNodeId,
              outNodes,
              outInputs,
              seen,
            )
          }
          collectSlotDeps(
            effectivePortSlot(graph, node.id, 'then', cfg.whenTrue),
            outNodes,
            outInputs,
            seen,
          )
          collectSlotDeps(
            effectivePortSlot(graph, node.id, 'else', cfg.whenFalse),
            outNodes,
            outInputs,
            seen,
          )
        }
      }
    } else if (node.kind === 'condition' && node.row.kind === 'compare') {
      collectSlotDeps(
        effectivePortSlot(graph, node.id, 'left', node.row.left),
        outNodes,
        outInputs,
        seen,
      )
      collectSlotDeps(
        effectivePortSlot(graph, node.id, 'right', node.row.right),
        outNodes,
        outInputs,
        seen,
      )
      if (node.row.itemPredicate) {
        collectCondGroupDeps(node.row.itemPredicate, outNodes, outInputs, seen)
      }
    } else if (node.kind === 'map_list' || node.kind === 'filter_list') {
      collectSlotDeps(
        effectivePortSlot(graph, node.id, 'list', node.list),
        outNodes,
        outInputs,
        seen,
      )
      if (node.id !== loopNode.id) {
        const nestedEnd = findLoopEndNode(graph, node.id)
        if (nestedEnd) {
          if (node.kind === 'map_list') {
            collectSlotDeps(
              effectivePortSlot(graph, nestedEnd.id, 'result', nestedEnd.result),
              outNodes,
              outInputs,
              seen,
            )
          } else {
            const nestedEndBoolIn =
              getFlowEdgeIndex(graph.edges).inBoolByNode.get(nestedEnd.id) ??
              EMPTY_FLOW_EDGES
            for (const e of nestedEndBoolIn) {
              if (e.toPortId === 'keep' || e.toPortId === 'discard') {
                collectBoolNodeDataDeps(e.fromNodeId, outNodes, outInputs, seen)
              }
            }
          }
        }
      }
    }
  }

  let aborted = false

  const emitInnerDeps = (
    depNodeIds: readonly string[],
    depInputIds: readonly string[],
    stepsOut: LoopStepPlan[],
    boundNodes: Map<string, string>,
    activeStack: Set<string>,
  ): boolean => {
    for (const inputId of depInputIds) {
      if (!ensurePassInput(inputId)) {
        aborted = true
        return false
      }
    }
    for (const depId of depNodeIds) {
      if (!emitInnerNode(depId, stepsOut, boundNodes, activeStack)) {
        return false
      }
    }
    return true
  }

  const buildConditionPlan = (
    nodeId: string,
    negated: boolean,
    boundNodes: ReadonlyMap<string, string>,
    visitedCond: Set<string>,
    activeStack: Set<string>,
    condBudget: ConditionBudget = {
      remaining: MAX_CONDITION_EXPR_NODES,
      exceeded: false,
    },
  ): LoopConditionPlan | null => {
    if (condBudget.exceeded || condBudget.remaining <= 0) {
      condBudget.exceeded = true
      aborted = true
      return null
    }
    condBudget.remaining -= 1
    if (visitedCond.has(nodeId)) return null
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId !== loopNode.id) return null

    if (node.kind === 'condition') {
      const leafBound = new Map(boundNodes)
      const leafSteps: LoopStepPlan[] = []
      const depNodes: string[] = []
      const depInputs: string[] = []
      collectNodeDataDeps(node, depNodes, depInputs, new Set())
      if (
        !emitInnerDeps(depNodes, depInputs, leafSteps, leafBound, activeStack)
      ) {
        return null
      }
      const leafCtx: CompileCtx = {
        ...baseBodyCtx,
        visited: new Set(baseBodyCtx.visited),
        boundNodeIds: leafBound,
        boundMapInputKeys,
      }
      const exprInner = compileConditionRowInner(node.row, leafCtx, node.id)
      if (!exprInner) return null
      const customLabel = node.label?.trim()
      const label = customLabel
        ? truncateUtf8(customLabel, MAX_TRACE_LABEL_BYTES)
        : undefined
      return {
        op: 'leaf',
        node_id: node.id,
        ...(label ? { label } : {}),
        expr: wrapCodeXml(exprInner),
        ...(negated ? { negated: true } : {}),
        ...(leafSteps.length > 0 ? { steps: leafSteps } : {}),
      }
    }

    if (node.kind === 'logic_gate') {
      const nextVisited = new Set(visitedCond)
      nextVisited.add(nodeId)
      const inputs = logicGateInputEntries(graph, node.id)
      if (node.op === 'not') {
        const child = inputs[0]
        if (!child) return null
        const inner = buildConditionPlan(
          child.nodeId,
          false,
          boundNodes,
          nextVisited,
          activeStack,
          condBudget,
        )
        if (!inner) return null
        return {
          op: 'not',
          node_id: node.id,
          label: 'NOT',
          item: inner,
          ...(child.negated ? { double_negated: true } : {}),
          ...(negated ? { negated: true } : {}),
        }
      }
      const items: LoopConditionPlan[] = []
      for (const child of inputs) {
        const built = buildConditionPlan(
          child.nodeId,
          child.negated,
          boundNodes,
          nextVisited,
          activeStack,
          condBudget,
        )
        if (condBudget.exceeded) return null
        if (built) items.push(built)
      }
      if (items.length === 0) return null
      return {
        op: node.op,
        node_id: node.id,
        label: node.op.toUpperCase(),
        items,
        ...(negated ? { negated: true } : {}),
      }
    }
    return null
  }

  const emitInnerNode = (
    nodeId: string,
    stepsOut: LoopStepPlan[],
    boundNodes: Map<string, string>,
    activeStack: Set<string>,
  ): boolean => {
    if (aborted) return false
    if (boundNodes.has(nodeId)) return true
    if (activeStack.has(nodeId)) {
      aborted = true
      return false
    }
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId !== loopNode.id) return true

    activeStack.add(nodeId)
    try {
      if (node.kind === 'map_list' || node.kind === 'filter_list') {
        const depNodes: string[] = []
        const depInputs: string[] = []
        collectNodeDataDeps(node, depNodes, depInputs, new Set())
        if (
          !emitInnerDeps(depNodes, depInputs, stepsOut, boundNodes, activeStack)
        ) {
          return false
        }
        const nestedCtx: CompileCtx = {
          ...baseBodyCtx,
          visited: new Set([...baseBodyCtx.visited, node.id]),
          boundNodeIds: boundNodes,
          boundMapInputKeys,
        }
        const nestedPlan = buildLoopTracePlan(node, nestedCtx, depth + 1)
        if (!nestedPlan) {
          aborted = true
          return false
        }
        const binding = bindingForNode(node.id)
        const label = truncateUtf8(
          node.label?.trim() || mapListDefaultLabel(node, ctx.values, graph),
          MAX_TRACE_LABEL_BYTES,
        )
        stepsOut.push({
          op: 'loop',
          node_id: node.id,
          label,
          binding,
          plan: nestedPlan,
        })
        boundNodes.set(node.id, binding)
        return true
      }

      if (node.kind !== 'transform') return true

      if (node.config.kind === 'conditional') {
        const whenEdge = incomingBoolEdges(graph, node.id).find(
          (e) => e.toPortId === 'when',
        )
        let conditionPlan: LoopConditionPlan | undefined
        let conditionExprXml: string | undefined
        if (whenEdge) {
          const built = buildConditionPlan(
            whenEdge.fromNodeId,
            whenEdge.fromPortId === 'else',
            boundNodes,
            new Set(),
            activeStack,
          )
          if (!built) {
            aborted = true
            return false
          }
          conditionPlan = built
        } else if (
          node.config.condition &&
          node.config.condition.rows.length > 0
        ) {
          const depNodes: string[] = []
          const depInputs: string[] = []
          collectCondGroupDeps(
            node.config.condition,
            depNodes,
            depInputs,
            new Set(),
          )
          if (
            !emitInnerDeps(
              depNodes,
              depInputs,
              stepsOut,
              boundNodes,
              activeStack,
            )
          ) {
            return false
          }
          const condCtx: CompileCtx = {
            ...baseBodyCtx,
            visited: new Set(baseBodyCtx.visited),
            boundNodeIds: boundNodes,
            boundMapInputKeys,
          }
          const condInner = compileConditionGroupStrict(
            node.config.condition,
            condCtx,
          )
          if (!condInner) {
            aborted = true
            return false
          }
          conditionExprXml = wrapCodeXml(condInner)
        } else {
          aborted = true
          return false
        }

        const thenSlot = effectivePortSlot(
          graph,
          node.id,
          'then',
          node.config.whenTrue,
        )
        const thenBound = new Map(boundNodes)
        const thenSteps: LoopStepPlan[] = []
        const thenDepNodes: string[] = []
        const thenDepInputs: string[] = []
        collectSlotDeps(thenSlot, thenDepNodes, thenDepInputs, new Set())
        if (
          !emitInnerDeps(
            thenDepNodes,
            thenDepInputs,
            thenSteps,
            thenBound,
            activeStack,
          )
        ) {
          return false
        }
        const thenInner = compileSlotInner(thenSlot, {
          ...baseBodyCtx,
          visited: new Set(baseBodyCtx.visited),
          boundNodeIds: thenBound,
          boundMapInputKeys,
        })
        if (!thenInner) {
          aborted = true
          return false
        }

        const elseSlot = effectivePortSlot(
          graph,
          node.id,
          'else',
          node.config.whenFalse,
        )
        const elseBound = new Map(boundNodes)
        const elseSteps: LoopStepPlan[] = []
        const elseDepNodes: string[] = []
        const elseDepInputs: string[] = []
        collectSlotDeps(elseSlot, elseDepNodes, elseDepInputs, new Set())
        if (
          !emitInnerDeps(
            elseDepNodes,
            elseDepInputs,
            elseSteps,
            elseBound,
            activeStack,
          )
        ) {
          return false
        }
        const elseInner = compileSlotInner(elseSlot, {
          ...baseBodyCtx,
          visited: new Set(baseBodyCtx.visited),
          boundNodeIds: elseBound,
          boundMapInputKeys,
        })
        if (!elseInner) {
          aborted = true
          return false
        }

        const binding = bindingForNode(node.id)
        const label = truncateUtf8(
          node.label?.trim() ||
            transformDefaultLabel(
              node,
              ctx.values,
              graph,
              new Set(),
              ctx.catalog,
            ),
          MAX_TRACE_LABEL_BYTES,
        )
        stepsOut.push({
          op: 'branch',
          node_id: node.id,
          label,
          binding,
          ...(conditionPlan ? { condition: conditionPlan } : {}),
          ...(conditionExprXml ? { condition_expr: conditionExprXml } : {}),
          ...(thenSteps.length > 0 ? { then_steps: thenSteps } : {}),
          then_expr: wrapCodeXml(thenInner),
          ...(elseSteps.length > 0 ? { else_steps: elseSteps } : {}),
          else_expr: wrapCodeXml(elseInner),
        })
        boundNodes.set(node.id, binding)
        return true
      }

      const depNodes: string[] = []
      const depInputs: string[] = []
      collectNodeDataDeps(node, depNodes, depInputs, new Set())
      if (
        !emitInnerDeps(depNodes, depInputs, stepsOut, boundNodes, activeStack)
      ) {
        return false
      }
      const stepCtx: CompileCtx = {
        ...baseBodyCtx,
        visited: new Set([...baseBodyCtx.visited, node.id]),
        boundNodeIds: boundNodes,
        boundMapInputKeys,
      }
      const exprInner = compileTransformNodeInner(node, stepCtx)
      if (!exprInner) {
        aborted = true
        return false
      }
      const binding = bindingForNode(node.id)
      const label = truncateUtf8(
        node.label?.trim() ||
          transformDefaultLabel(
            node,
            ctx.values,
            graph,
            new Set(),
            ctx.catalog,
          ),
        MAX_TRACE_LABEL_BYTES,
      )
      stepsOut.push({
        op: 'let',
        node_id: node.id,
        kind:
          node.config.kind === 'plugin_query' ? 'plugin_query' : 'transform',
        label,
        binding,
        expr: wrapCodeXml(exprInner),
      })
      boundNodes.set(node.id, binding)
      return true
    } finally {
      activeStack.delete(nodeId)
    }
  }

  const innerBound = new Map(ctx.boundNodeIds)
  const steps: LoopStepPlan[] = []
  const activeStack = new Set<string>()

  if (loopNode.kind === 'map_list') {
    const resultSlot = effectivePortSlot(
      graph,
      endNode.id,
      'result',
      endNode.result,
    )
    if (resultSlot.kind === 'empty') return null
    const depNodes: string[] = []
    const depInputs: string[] = []
    collectSlotDeps(resultSlot, depNodes, depInputs, new Set())
    if (!emitInnerDeps(depNodes, depInputs, steps, innerBound, activeStack)) {
      return null
    }
    const resultInner = compileSlotInner(resultSlot, {
      ...baseBodyCtx,
      visited: new Set(baseBodyCtx.visited),
      boundNodeIds: innerBound,
      boundMapInputKeys,
    })
    if (!resultInner) return null
    return {
      mode: 'map_list',
      item: rawItem,
      list: listXml,
      start: { node_id: startNode.id, label: startLabel },
      end: { node_id: endNode.id, label: endLabel },
      ...(passInputPlans.length > 0 ? { inputs: passInputPlans } : {}),
      ...(steps.length > 0 ? { steps } : {}),
      result: wrapCodeXml(resultInner),
    }
  }
  const endBoolIn =
    getFlowEdgeIndex(graph.edges).inBoolByNode.get(endNode.id) ??
    EMPTY_FLOW_EDGES
  const keepEdge = endBoolIn.find((e) => e.toPortId === 'keep')
  const discardEdge = endBoolIn.find((e) => e.toPortId === 'discard')
  if ((keepEdge && discardEdge) || (!keepEdge && !discardEdge)) return null
  const predEdge = keepEdge ?? discardEdge
  if (!predEdge) return null
  const isDiscard = Boolean(discardEdge)
  const fromNode = graph.nodes[predEdge.fromNodeId]
  const fromNegated =
    fromNode?.kind === 'condition' && predEdge.fromPortId === 'else'

  const predicate = buildConditionPlan(
    predEdge.fromNodeId,
    fromNegated,
    innerBound,
    new Set(),
    activeStack,
  )
  if (!predicate || aborted) return null

  return {
    mode: 'filter_list',
    item: rawItem,
    list: listXml,
    start: { node_id: startNode.id, label: startLabel },
    end: { node_id: endNode.id, label: endLabel },
    ...(passInputPlans.length > 0 ? { inputs: passInputPlans } : {}),
    ...(steps.length > 0 ? { steps } : {}),
    predicate,
    ...(isDiscard ? { negate: true } : {}),
  }
}

export function compileCausalNodeToXml(
  node: FlowNode,
  ctx: CompileCtx,
): string {
  const nextVisited = new Set(ctx.visited)
  nextVisited.add(node.id)
  const exprBudget: ExprBudget = {
    remaining: MAX_EXPR_EXPANSIONS,
    exceeded: false,
  }
  const scopeAliases = callAliasesInControlScope(ctx.graph, node.id)
  const mergedUsed =
    scopeAliases.size > 0
      ? new Set<string>([...(ctx.usedLambdaNames ?? []), ...scopeAliases])
      : ctx.usedLambdaNames
  const innerCtx: CompileCtx = {
    ...ctx,
    visited: nextVisited,
    exprBudget,
    ...(mergedUsed ? { usedLambdaNames: mergedUsed } : {}),
  }
  if (node.kind === 'map_list') {
    const inner = compileMapListNodeInner(node, innerCtx)
    const xml =
      inner &&
      !exprBudget.exceeded &&
      !exprBudget.failed &&
      checkCompiledExprSize(inner, innerCtx, node.id)
        ? wrapCodeXml(inner)
        : ''
    if (xml && ctx.loopTracePlans) {
      const plan = buildLoopTracePlan(node, {
        ...ctx,
        visited: nextVisited,
        exprBudget: { remaining: MAX_EXPR_EXPANSIONS, exceeded: false },
        ...(mergedUsed ? { usedLambdaNames: mergedUsed } : {}),
      })
      if (plan) ctx.loopTracePlans.set(node.id, plan)
    }
    return xml
  }
  if (node.kind === 'filter_list') {
    const inner = compileFilterListNodeInner(node, innerCtx)
    const xml =
      inner &&
      !exprBudget.exceeded &&
      !exprBudget.failed &&
      checkCompiledExprSize(inner, innerCtx, node.id)
        ? wrapCodeXml(inner)
        : ''
    if (xml && ctx.loopTracePlans) {
      const plan = buildLoopTracePlan(node, {
        ...ctx,
        visited: nextVisited,
        exprBudget: { remaining: MAX_EXPR_EXPANSIONS, exceeded: false },
        ...(mergedUsed ? { usedLambdaNames: mergedUsed } : {}),
      })
      if (plan) ctx.loopTracePlans.set(node.id, plan)
    }
    return xml
  }
  if (node.kind === 'transform') {
    const inner = compileTransformNodeInner(node, innerCtx)
    return inner &&
      !exprBudget.exceeded &&
      !exprBudget.failed &&
      checkCompiledExprSize(inner, innerCtx, node.id)
      ? wrapCodeXml(inner)
      : ''
  }
  return ''
}

export function compileBoolNodeToConditionExpr(
  nodeId: string,
  ctx: CompileCtx,
  visited: Set<string> = new Set(),
  negated = false,
  depth = 0,
  budget: ConditionBudget = ctx.conditionBudget ?? {
    remaining: MAX_CONDITION_EXPR_NODES,
    exceeded: false,
  },
): ConditionExpr | null {
  if (budget.failed) return null
  if (budget.exceeded || budget.remaining <= 0) {
    budget.exceeded = true
    budget.nodeId ??= nodeId
    recordCompileProblem(ctx, {
      part: 'condition',
      index: 0,
      nodeId: budget.nodeId,
      live: true,
      incomplete: false,
      message: `Condition logic exceeds maximum complexity of ${MAX_CONDITION_EXPR_NODES} expanded checks`,
    })
    return null
  }
  budget.remaining -= 1
  if (visited.has(nodeId)) return null
  const node = ctx.graph.nodes[nodeId]
  if (!node) return null

  const scopeAliases =
    depth === 0 ? callAliasesInControlScope(ctx.graph, nodeId) : null
  const mergedUsed =
    scopeAliases && scopeAliases.size > 0
      ? new Set<string>([...(ctx.usedLambdaNames ?? []), ...scopeAliases])
      : ctx.usedLambdaNames
  const exprCtx: CompileCtx = ctx.exprBudget
    ? {
        ...ctx,
        conditionBudget: budget,
        ...(mergedUsed ? { usedLambdaNames: mergedUsed } : {}),
      }
    : {
        ...ctx,
        conditionBudget: budget,
        exprBudget: { remaining: MAX_EXPR_EXPANSIONS, exceeded: false },
        ...(mergedUsed ? { usedLambdaNames: mergedUsed } : {}),
      }

  if (depth >= MAX_CONDITION_EXPR_DEPTH - 1) {
    const flatInner = compileBoolNodeInner(
      nodeId,
      exprCtx,
      null,
      visited,
      negated,
      budget,
    )
    if (budget.exceeded || budget.failed || !flatInner) return null
    const flat = wrapCodeXml(flatInner)
    return flat || null
  }

  if (node.kind === 'condition') {
    if (!negated && node.row.kind === 'expr') {
      const xml = node.row.xml
      if (xml === '') return null
      const customLabel = node.label?.trim()
      const label = customLabel
        ? truncateUtf8(customLabel, MAX_TRACE_LABEL_BYTES)
        : undefined
      return {
        op: 'leaf',
        node_id: node.id,
        expr: xml,
        ...(label ? { label } : {}),
      }
    }
    budget.remaining += 1
    const xml = wrapCodeXml(
      compileBoolNodeInner(node.id, exprCtx, null, visited, negated, budget),
    )
    if (xml === '' || budget.exceeded || budget.failed) return null
    const customLabel = node.label?.trim()
    const label = customLabel
      ? truncateUtf8(customLabel, MAX_TRACE_LABEL_BYTES)
      : undefined
    return {
      op: 'leaf',
      node_id: node.id,
      expr: xml,
      ...(label ? { label } : {}),
    }
  }

  if (node.kind === 'logic_gate') {
    const nextVisited = new Set(visited)
    nextVisited.add(nodeId)
    const inputs = logicGateInputEntries(ctx.graph, node.id)
    if (node.op === 'not') {
      const child = inputs[0]
      if (!child) return null
      if (child.negated) {
        const inner = compileBoolNodeToConditionExpr(
          child.nodeId,
          exprCtx,
          nextVisited,
          false,
          depth + 1,
          budget,
        )
        if (!inner || budget.exceeded || budget.failed) return null
        return negated
          ? { op: 'not', node_id: node.id, label: 'NOT', item: inner }
          : inner
      }
      const inner = compileBoolNodeToConditionExpr(
        child.nodeId,
        exprCtx,
        nextVisited,
        false,
        depth + 1,
        budget,
      )
      if (!inner || budget.exceeded || budget.failed) return null
      return negated
        ? inner
        : { op: 'not', node_id: node.id, label: 'NOT', item: inner }
    }

    if (inputs.length > MAX_CONDITION_EXPR_ITEMS) {
      const flatInner = compileBoolNodeInner(
        nodeId,
        exprCtx,
        null,
        visited,
        negated,
        budget,
      )
      if (budget.exceeded || budget.failed || !flatInner) return null
      const flat = wrapCodeXml(flatInner)
      return flat || null
    }

    const items: ConditionExpr[] = []
    for (const child of inputs) {
      const compiled = compileBoolNodeToConditionExpr(
        child.nodeId,
        exprCtx,
        nextVisited,
        child.negated,
        depth + 1,
        budget,
      )
      if (budget.exceeded || budget.failed) return null
      if (compiled !== null) items.push(compiled)
    }
    if (items.length === 0) return null
    const gateNode: ConditionExprNode = {
      op: node.op,
      node_id: node.id,
      label: node.op.toUpperCase(),
      items,
    }
    if (negated) {
      if (depth + 1 >= MAX_CONDITION_EXPR_DEPTH - 1) {
        const flatInner = compileBoolNodeInner(
          nodeId,
          exprCtx,
          null,
          visited,
          true,
          budget,
        )
        if (budget.exceeded || budget.failed || !flatInner) return null
        const flat = wrapCodeXml(flatInner)
        return flat || null
      }
      return {
        op: 'not',
        node_id: node.id,
        label: 'NOT',
        item: gateNode,
      }
    }
    return gateNode
  }

  return null
}

export function compileSlotToXml(
  slot: SlotValue,
  graph: FlowGraph,
  catalog?: PluginCatalog | null,
  values?: ExpressionValues,
  boundNodeIds?: ReadonlyMap<string, string>,
  compileProblems?: FlowProblem[],
  usedLambdaNames?: ReadonlySet<string>,
): string {
  const exprBudget: ExprBudget = {
    remaining: MAX_EXPR_EXPANSIONS,
    exceeded: false,
  }
  const ctx: CompileCtx = {
    graph,
    visited: new Set(),
    values,
    catalog,
    exprBudget,
    ...(boundNodeIds ? { boundNodeIds } : {}),
    ...(compileProblems ? { compileProblems } : {}),
    ...(usedLambdaNames ? { usedLambdaNames } : {}),
  }
  if (slot.kind === 'expr') return slot.xml
  if (slot.kind === 'template') {
    const inner = slot.segments
      .map((seg) => compileTemplateSegment(seg, ctx, slot.resolvedInputs))
      .join('')
    if (exprBudget.exceeded || exprBudget.failed) return ''
    if (!checkCompiledExprSize(inner, ctx)) return ''
    return inner === ''
      ? '<expression v="1"><template/></expression>'
      : `<expression v="1"><template>${inner}</template></expression>`
  }
  const inner = compileSlotInner(slot, ctx)
  if (
    exprBudget.exceeded ||
    exprBudget.failed ||
    !checkCompiledExprSize(inner, ctx)
  ) {
    return ''
  }
  return wrapCodeXml(inner)
}
