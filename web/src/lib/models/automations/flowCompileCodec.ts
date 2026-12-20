import type { ExpressionValues } from './expressionValues'
import {
  type ConditionExpr,
  type ConditionExprNode,
  MAX_CONDITION_EXPR_DEPTH,
  MAX_CONDITION_EXPR_ITEMS,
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
  edgeSourceSlot,
  effectiveObjectSourceSlot,
  effectivePortSlot,
  effectiveTransformSource,
  type FilterListNode,
  findLoopEndNode,
  findLoopStartNode,
  type FlowGraph,
  type FlowNode,
  incomingBoolEdges,
  incomingDataEdge,
  incomingDataEdges,
  isLoopContainerNode,
  logicGateInputEntries,
  loopContainerItemName,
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
  const entries = Object.entries(attrs)
    .filter(
      (entry): entry is [string, string] =>
        typeof entry[1] === 'string' && entry[1] !== '',
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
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
  if (!match) return escapeXmlText(trimmed)
  const inner = match[1]
  if (inner === '<template/>') return '``'
  const tpl = /^<template>([\s\S]*)<\/template>$/.exec(inner)
  if (tpl) return templateInnerXmlToCode(tpl[1])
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
    const name = event.triggerName.trim()
    if (!id || !name) return ''
    const plugin = ctx?.catalog?.plugins.find((p) => p.id === id)
    const trigger = plugin?.triggers.find((t) => t.name === name)
    let maxWiredArg = -1
    if (ctx && triggerNodeId) {
      for (const e of ctx.graph.edges) {
        if (e.kind !== 'data' || e.toNodeId !== triggerNodeId) continue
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
    const slotCtx: CompileCtx = ctx
      ? { ...ctx, visited: new Set() }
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
      if (!compiled) {
        return ''
      }
      renderedArgs.push(compiled)
    }
    return `${target}(${renderedArgs.join(', ')})`
  }
  let out = valueTag(event.attrs)
  if (event.column) out += `.${columnTag(event.column)}`
  else if (event.field) out += `.${escapeXmlText(event.field)}`
  else if (event.keys && event.keys.length > 0) {
    out += `.${event.keys.map((k) => escapeXmlText(k)).join('.')}`
  }
  out += `.${event.event}`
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
}

function pickUniqueLambdaName(
  desired: string,
  used?: ReadonlySet<string>,
): string {
  const base = desired.trim() || 'item'
  if (!used?.has(base)) return base
  let suffix = 2
  while (used.has(`${base}_${suffix}`)) suffix += 1
  return `${base}_${suffix}`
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
    return `(${expr})`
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
    if (paren === 0 && bracket === 0 && brace === 0 && ch === '&') {
      const semi = expr.indexOf(';', i + 1)
      if (semi !== -1 && semi - i <= 10) {
        const ent = expr.slice(i, semi + 1)
        if (ent === '&amp;' || ent === '&lt;' || ent === '&gt;') {
          return `(${expr})`
        }
        if (/^&(?:#[0-9]+|#x[0-9A-Fa-f]+|[A-Za-z]+);$/.test(ent)) {
          i = semi
          continue
        }
      }
      return `(${expr})`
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
        (ch === '.' && expr[i + 1] === '.') ||
        (ch === 'i' &&
          expr[i + 1] === 'n' &&
          i > 0 &&
          !/[A-Za-z0-9_.]/.test(expr[i - 1]) &&
          i + 2 < expr.length &&
          !/[A-Za-z0-9_]/.test(expr[i + 2]))
      ) {
        return `(${expr})`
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
  switch (ref.kind) {
    case 'clock':
      return ref.which
    case 'page_value': {
      let out = valueTag(ref.attrs, ref.of)
      if (ref.path && ref.path.length > 0) {
        out += `.${ref.path.map((k) => escapeXmlText(k)).join('.')}`
      }
      if (ref.column) out += `.${columnTag(ref.column)}`
      else if (ref.field) out += `.${escapeXmlText(ref.field)}`
      return out
    }
    case 'item_field': {
      const resolvedLambda =
        (ref.loopId ? ctx.mapItemNameById?.get(ref.loopId) : undefined) ??
        ctx.lambdaItem
      if (!ref.column && !ref.field) {
        const name = escapeXmlText(resolvedLambda ?? (ref.item || 'item'))
        return ref.old ? `old(${name})` : name
      }
      if (resolvedLambda) {
        const member = ref.column
          ? columnTag(ref.column)
          : escapeXmlText(ref.field ?? '')
        const access = `${escapeXmlText(resolvedLambda)}.${member}`
        return ref.old ? `old(${access})` : access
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
        return `${base}.${escapeXmlText(ref.field ?? '')}`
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
      })
      if (!base) return ''
      if (!ref.column && !ref.field) return base
      const wrappedBase = wrapReceiverIfNeeded(base)
      if (ref.column) return `${wrappedBase}.${columnTag(ref.column)}`
      return `${wrappedBase}.${escapeXmlText(ref.field ?? '')}`
    }
    case 'call_result': {
      const alias = escapeXmlText(ref.alias.trim())
      return ref.field ? `${alias}.${escapeXmlText(ref.field)}` : alias
    }
    case 'trigger_payload':
      return ref.field ? `trigger.${escapeXmlText(ref.field)}` : 'trigger'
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
        const field = escapeXmlText(ref.field ?? '')
        if (tx?.kind === 'map_list' || tx?.kind === 'filter_list') {
          return `${base}.map(|entry| entry.${field})`
        }
        const baseIsList = inferRefIsList(
          { kind: 'transform_output', nodeId: ref.nodeId },
          ctx.graph,
        )
        return baseIsList
          ? `${base}.map(|entry| entry.${field})`
          : `${base}.${field}`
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
        const field = escapeXmlText(ref.field ?? '')
        return `${base}.map(|entry| entry.${field})`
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
        const field = escapeXmlText(ref.field ?? '')
        return isList
          ? `${wrappedSrc}.map(|entry| entry.${field})`
          : `${wrappedSrc}.${field}`
      }
      const base = compileTransformNodeInner(tx, innerCtx)
      if (!base) return ''
      if (!ref.column && !ref.field) return base
      const wrappedBase = wrapReceiverIfNeeded(base)
      if (ref.column) return `${wrappedBase}.${columnTag(ref.column)}`
      const field = escapeXmlText(ref.field ?? '')
      const baseIsList = inferRefIsList(
        { kind: 'transform_output', nodeId: ref.nodeId },
        ctx.graph,
      )
      return baseIsList
        ? `${wrappedBase}.map(|entry| entry.${field})`
        : `${wrappedBase}.${field}`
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
  const rawItem = pickUniqueLambdaName(
    loopContainerItemName(mapNode),
    ctx.usedLambdaNames,
  )
  const nextMapNames = new Map(ctx.mapItemNameById)
  nextMapNames.set(mapNode.id, rawItem)
  const nextParentCtxs = new Map(ctx.parentCtxByMapId)
  nextParentCtxs.set(mapNode.id, ctx)
  const nextUsedNames = new Set(ctx.usedLambdaNames)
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
  return `${wrappedList}.map(|${escapeXmlText(rawItem)}| ${bodyXml})`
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
  const keepEdge = ctx.graph.edges.find(
    (e) =>
      e.kind === 'bool' && e.toNodeId === endNode.id && e.toPortId === 'keep',
  )
  const discardEdge = ctx.graph.edges.find(
    (e) =>
      e.kind === 'bool' &&
      e.toNodeId === endNode.id &&
      e.toPortId === 'discard',
  )
  if ((keepEdge && discardEdge) || (!keepEdge && !discardEdge)) return ''
  const predEdge = keepEdge ?? discardEdge
  if (!predEdge) return ''
  const isDiscard = Boolean(discardEdge)
  const fromNode = ctx.graph.nodes[predEdge.fromNodeId]
  const fromNegated =
    fromNode?.kind === 'condition' && predEdge.fromPortId === 'else'

  const rawItem = pickUniqueLambdaName(
    loopContainerItemName(filterNode),
    ctx.usedLambdaNames,
  )
  if (fromNode?.kind === 'loop_start' && predEdge.fromPortId === 'always') {
    const wrapped = wrapReceiverIfNeeded(listXml)
    return `${wrapped}.filter(|${rawItem}| ${isDiscard ? 'false' : 'true'})`
  }
  const nextMapNames = new Map(ctx.mapItemNameById)
  nextMapNames.set(filterNode.id, rawItem)
  const nextParentCtxs = new Map(ctx.parentCtxByMapId)
  nextParentCtxs.set(filterNode.id, ctx)
  const nextUsedNames = new Set(ctx.usedLambdaNames)
  nextUsedNames.add(rawItem)

  const bodyCtx: CompileCtx = {
    ...ctx,
    lambdaItem: rawItem,
    lambdaLoopId: filterNode.id,
    mapItemNameById: nextMapNames,
    parentCtxByMapId: nextParentCtxs,
    usedLambdaNames: nextUsedNames,
  }
  const predXml = compileBoolNodeInner(
    predEdge.fromNodeId,
    bodyCtx,
    isDiscard ? 'not' : null,
    new Set(),
    fromNegated,
  )
  if (!predXml) return ''
  const finalPred = isDiscard ? `!(${predXml})` : predXml
  const wrappedList = wrapReceiverIfNeeded(listXml)
  return `${wrappedList}.filter(|${escapeXmlText(rawItem)}| ${finalPred})`
}

function compileTransformNodeInner(
  node: TransformNode,
  ctx: CompileCtx,
): string {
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
      const itemName = config.itemName.trim() || 'row'
      const pred = compileConditionGroupStrict(config.predicate, {
        ...ctx,
        lambdaItem: itemName,
      })
      if (!pred) return ''
      return `${wrapReceiverIfNeeded(src)}.filter(|${escapeXmlText(itemName)}| ${pred})`
    }
    case 'column_aggregate': {
      const srcRef = effectiveTransformSource(ctx.graph, node)
      if (!srcRef) return ''
      const src = compileValueRefInner(srcRef, ctx)
      if (!src) return ''
      const safeSrc = wrapReceiverIfNeeded(src)
      if (config.op === 'all' || config.op === 'any') {
        if (config.column) {
          return `${safeSrc}.${config.op}(|row| row.${columnTag(config.column)})`
        }
        if (config.field) {
          return `${safeSrc}.${config.op}(|entry| entry.${escapeXmlText(config.field)})`
        }
        return `${safeSrc}.${config.op}(|item| item)`
      }
      let base = safeSrc
      if (config.column) base += `.${columnTag(config.column)}`
      else if (config.field) {
        base += `.map(|entry| entry.${escapeXmlText(config.field)})`
      }
      if (config.op === 'percentile') {
        const p =
          typeof config.param === 'number' && Number.isFinite(config.param)
            ? config.param
            : Number.parseFloat(String(config.param ?? 90)) || 90
        return `${base}.percentile(${p})`
      }
      if (config.op === 'join') {
        const sep = String(config.param ?? ', ')
        return `${base}.join(${rhaiStringText(sep)})`
      }
      if (config.op === 'take') {
        const n =
          typeof config.param === 'number' && Number.isFinite(config.param)
            ? Math.max(0, Math.round(config.param))
            : Math.max(0, Number.parseInt(String(config.param ?? 5), 10) || 5)
        return `${base}.take(${n})`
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
      const rawItem = config.itemName.trim() || 'entry'
      const itemName = escapeXmlText(rawItem)
      const targetExpr = isList ? itemName : src
      const bodyCtx: CompileCtx = isList ? { ...ctx, lambdaItem: rawItem } : ctx

      if (config.mode === 'extract') {
        if (!hasSource) return ''
        if (!config.extractColumn && !config.extractField) {
          return src
        }
        const member = config.extractColumn
          ? columnTag(config.extractColumn)
          : escapeXmlText(config.extractField ?? '')
        const extracted = `${targetExpr}.${member}`
        return isList ? `${src}.map(|${itemName}| ${extracted})` : extracted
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
            rendered = targetExpr
          } else if (row.fromField && hasSource) {
            rendered = `${targetExpr}.${escapeXmlText(row.fromField)}`
          } else {
            rendered = compileSlotInner(row.value, bodyCtx)
          }
          if (!rendered) return ''
          items.push(rendered)
        }
        const listLiteral = `[${items.join(', ')}]`
        return isList ? `${src}.map(|${itemName}| ${listLiteral})` : listLiteral
      }

      const entries: string[] = []
      for (const row of config.fields) {
        const key = row.key.trim()
        const keyXml = row.keyColumn
          ? columnTag(row.keyColumn)
          : /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
            ? escapeXmlText(key)
            : ''
        if (!keyXml) continue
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
          rendered = targetExpr
        } else if (row.fromField && hasSource) {
          rendered = `${targetExpr}.${escapeXmlText(row.fromField)}`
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
        return isList ? `${src}.map(|${itemName}| ${merged})` : merged
      }
      return isList ? `${src}.map(|${itemName}| ${mapLiteral})` : mapLiteral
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
      return `(${left} ${op} ${right})`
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
      if (config.op === 'add_days') return `(${base} + ${amt} * time.day)`
      if (config.op === 'sub_days') return `(${base} - ${amt} * time.day)`
      return `(${base} + ${amt} * time.hour)`
    }
    case 'string_op': {
      const input = compileSlotInner(portSlot('input', config.input), ctx)
      if (!input) return ''
      return `${wrapReceiverIfNeeded(input)}.${config.op}()`
    }
    case 'conditional': {
      const whenEdge = incomingBoolEdges(ctx.graph, node.id).find(
        (e) => e.toPortId === 'when',
      )
      const condXml = whenEdge
        ? compileBoolNodeInner(
            whenEdge.fromNodeId,
            ctx,
            null,
            new Set(),
            whenEdge.fromPortId === 'else',
          )
        : config.condition && config.condition.rows.length > 0
          ? compileConditionGroupStrict(config.condition, ctx)
          : ''
      if (!condXml) return ''
      const thenXml = compileSlotInner(portSlot('then', config.whenTrue), ctx)
      const elseXml = compileSlotInner(portSlot('else', config.whenFalse), ctx)
      if (!thenXml || !elseXml) return ''
      return `if ${condXml} { ${thenXml} } else { ${elseXml} }`
    }
    case 'plugin_query': {
      const id = config.pluginInstallationId.trim()
      if (!id || !config.functionName) return ''
      const plugin = ctx.catalog?.plugins.find((p) => p.id === id)
      const fn = plugin?.functions.find(
        (f) => f.name === config.functionName && f.kind === 'query',
      )
      let maxWiredArg = -1
      for (const e of ctx.graph.edges) {
        if (e.kind !== 'data' || e.toNodeId !== node.id) continue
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
      const call = `${pluginTag(id)}.${escapeXmlText(config.functionName)}(${renderedArgs.join(', ')})`
      return config.field ? `${call}.${escapeXmlText(config.field)}` : call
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
  switch (row.operator) {
    case 'is_empty':
      return `${left}.is_empty()`
    case 'is_set':
      return `${left}.is_set()`
    case 'is_true':
      return `${left} == true`
    case 'is_false':
      return `${left} == false`
    case 'contains':
    case 'list_contains': {
      const right = compileSlotInner(rightSlot, ctx)
      return right ? `${left}.contains(${right})` : ''
    }
    case 'list_any':
    case 'list_all': {
      const itemName = row.itemName?.trim() || 'entry'
      const pred = row.itemPredicate
        ? compileConditionGroupStrict(row.itemPredicate, {
            ...ctx,
            lambdaItem: itemName,
          })
        : ''
      if (!pred) return ''
      const method = row.operator === 'list_any' ? 'any' : 'all'
      return `${left}.${method}(|${escapeXmlText(itemName)}| ${pred})`
    }
    case 'starts_with': {
      const right = compileSlotInner(rightSlot, ctx)
      return right ? `${left}.starts_with(${right})` : ''
    }
    case 'ends_with': {
      const right = compileSlotInner(rightSlot, ctx)
      return right ? `${left}.ends_with(${right})` : ''
    }
    default: {
      const right = compileSlotInner(rightSlot, ctx)
      if (!right) return ''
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
      return `${left} ${sym} ${right}`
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
  return parts.join(joiner)
}

function compileBoolNodeInner(
  nodeId: string,
  ctx: CompileCtx,
  parentOp: 'and' | 'or' | 'not' | null,
  visited: Set<string>,
  negated = false,
): string {
  if (visited.has(nodeId)) return ''
  const node = ctx.graph.nodes[nodeId]
  if (!node) return ''

  if (node.kind === 'condition') {
    const compiled = compileConditionRowInner(node.row, ctx, node.id)
    if (!compiled) return ''
    if (negated) return `!(${compiled})`
    if (
      node.row.kind === 'expr' &&
      parentOp !== null &&
      parentOp !== 'not' &&
      (compiled.includes('&amp;&amp;') || compiled.includes('||'))
    ) {
      return `(${compiled})`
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
          ctx,
          negated ? 'not' : parentOp,
          nextVisited,
          false,
        )
        if (!inner) return ''
        return negated ? `!(${inner})` : inner
      }
      const inner = compileBoolNodeInner(
        child.nodeId,
        ctx,
        'not',
        nextVisited,
        false,
      )
      if (!inner) return ''
      return negated ? inner : `!(${inner})`
    }
    const parts = inputs
      .map((child) =>
        compileBoolNodeInner(
          child.nodeId,
          ctx,
          node.op,
          nextVisited,
          child.negated,
        ),
      )
      .filter((p) => p !== '')
    if (parts.length === 0) return ''
    if (parts.length === 1) {
      return negated ? `!(${parts[0]})` : parts[0]
    }
    if (node.op === 'and') {
      const joined = parts.join(' &amp;&amp; ')
      if (negated) return `!(${joined})`
      return parentOp === 'or' ? `(${joined})` : joined
    }
    const joined = parts.join(' || ')
    if (negated) return `!(${joined})`
    return parentOp === 'and' ? `(${joined})` : joined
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
    return valueTag(ref.attrs, ref.of)
  }
  if (
    ref.kind === 'item_field' &&
    !ctx.lambdaItem &&
    (ref.column || ref.field)
  ) {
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
        case 'integer':
        case 'float':
          return escapeXmlText(String(slot.value))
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
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return ''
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
        const isList = ctx.values
          ? resolveSlotValueType(item, ctx.graph, ctx.values, ctx.catalog)
              .type === 'list'
          : item.kind === 'list' ||
            (item.kind === 'literal' && item.valueType === 'group') ||
            (item.kind === 'ref' && inferRefIsList(item.ref, ctx.graph))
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

  const rawItem = pickUniqueLambdaName(
    loopContainerItemName(loopNode),
    ctx.usedLambdaNames,
  )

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
    const keepEdge = graph.edges.find(
      (e) =>
        e.kind === 'bool' && e.toNodeId === endNode.id && e.toPortId === 'keep',
    )
    const discardEdge = graph.edges.find(
      (e) =>
        e.kind === 'bool' &&
        e.toNodeId === endNode.id &&
        e.toPortId === 'discard',
    )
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
  const nextUsedNames = new Set(ctx.usedLambdaNames)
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

  const collectRefDeps = (
    ref: ValueRef,
    outNodes: string[],
    outInputs: string[],
    seen: Set<string>,
  ): void => {
    if (ref.kind === 'map_input') {
      if (ref.mapNodeId === loopNode.id && !outInputs.includes(ref.inputId)) {
        outInputs.push(ref.inputId)
      }
      return
    }
    if (ref.kind !== 'transform_output') return
    const tx = graph.nodes[ref.nodeId]
    if (!tx || tx.parentLoopId !== loopNode.id) return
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

  const collectNodeDataDeps = (
    node: FlowNode,
    outNodes: string[],
    outInputs: string[],
    seen: Set<string>,
    excludePorts?: ReadonlySet<string>,
  ): void => {
    if (seen.has(`node:${node.id}`)) return
    seen.add(`node:${node.id}`)
    for (const edge of graph.edges) {
      if (edge.kind !== 'data' || edge.toNodeId !== node.id) continue
      if (excludePorts?.has(edge.toPortId)) continue
      const wiredSlot = edgeSourceSlot(graph, edge)
      if (wiredSlot) {
        collectSlotDeps(wiredSlot, outNodes, outInputs, seen)
      }
      const src = graph.nodes[edge.fromNodeId]
      if (
        src?.kind === 'value_source' &&
        src.parentLoopId === loopNode.id &&
        src.value?.kind === 'record'
      ) {
        collectNodeDataDeps(src, outNodes, outInputs, seen)
      }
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
      } else if (cfg.kind === 'conditional' && cfg.condition) {
        collectCondGroupDeps(cfg.condition, outNodes, outInputs, seen)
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
  ): LoopConditionPlan | null => {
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
        )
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
  const keepEdge = graph.edges.find(
    (e) =>
      e.kind === 'bool' && e.toNodeId === endNode.id && e.toPortId === 'keep',
  )
  const discardEdge = graph.edges.find(
    (e) =>
      e.kind === 'bool' &&
      e.toNodeId === endNode.id &&
      e.toPortId === 'discard',
  )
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
  const innerCtx: CompileCtx = { ...ctx, visited: nextVisited }
  if (node.kind === 'map_list') {
    const xml = wrapCodeXml(compileMapListNodeInner(node, innerCtx))
    if (xml && ctx.loopTracePlans) {
      const plan = buildLoopTracePlan(node, innerCtx)
      if (plan) ctx.loopTracePlans.set(node.id, plan)
    }
    return xml
  }
  if (node.kind === 'filter_list') {
    const xml = wrapCodeXml(compileFilterListNodeInner(node, innerCtx))
    if (xml && ctx.loopTracePlans) {
      const plan = buildLoopTracePlan(node, innerCtx)
      if (plan) ctx.loopTracePlans.set(node.id, plan)
    }
    return xml
  }
  if (node.kind === 'transform') {
    return wrapCodeXml(compileTransformNodeInner(node, innerCtx))
  }
  return ''
}

export function compileBoolNodeToConditionExpr(
  nodeId: string,
  ctx: CompileCtx,
  visited: Set<string> = new Set(),
  negated = false,
  depth = 0,
): ConditionExpr | null {
  if (visited.has(nodeId)) return null
  const node = ctx.graph.nodes[nodeId]
  if (!node) return null

  if (depth >= MAX_CONDITION_EXPR_DEPTH - 1) {
    const flat = wrapCodeXml(
      compileBoolNodeInner(nodeId, ctx, null, visited, negated),
    )
    return flat || null
  }

  if (node.kind === 'condition') {
    const xml =
      !negated && node.row.kind === 'expr'
        ? node.row.xml
        : wrapCodeXml(
            compileBoolNodeInner(node.id, ctx, null, visited, negated),
          )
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
          ctx,
          nextVisited,
          false,
          depth + 1,
        )
        if (!inner) return null
        return negated
          ? { op: 'not', node_id: node.id, label: 'NOT', item: inner }
          : inner
      }
      const inner = compileBoolNodeToConditionExpr(
        child.nodeId,
        ctx,
        nextVisited,
        false,
        depth + 1,
      )
      if (!inner) return null
      return negated
        ? inner
        : { op: 'not', node_id: node.id, label: 'NOT', item: inner }
    }

    if (inputs.length > MAX_CONDITION_EXPR_ITEMS) {
      const flat = wrapCodeXml(
        compileBoolNodeInner(nodeId, ctx, null, visited, negated),
      )
      return flat || null
    }

    const items: ConditionExpr[] = []
    for (const child of inputs) {
      const compiled = compileBoolNodeToConditionExpr(
        child.nodeId,
        ctx,
        nextVisited,
        child.negated,
        depth + 1,
      )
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
        const flat = wrapCodeXml(
          compileBoolNodeInner(nodeId, ctx, null, visited, true),
        )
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
): string {
  const ctx: CompileCtx = {
    graph,
    visited: new Set(),
    values,
    catalog,
    ...(boundNodeIds ? { boundNodeIds } : {}),
  }
  if (slot.kind === 'expr') return slot.xml
  if (slot.kind === 'template') {
    const inner = slot.segments
      .map((seg) => compileTemplateSegment(seg, ctx, slot.resolvedInputs))
      .join('')
    return inner === ''
      ? '<expression v="1"><template/></expression>'
      : `<expression v="1"><template>${inner}</template></expression>`
  }
  return wrapCodeXml(compileSlotInner(slot, ctx))
}
