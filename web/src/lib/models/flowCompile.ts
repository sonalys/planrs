/**
 * One-way Graph-First compiler (`Graph -> Rules -> Rhai`, `DR-0077`,
 * `FR-AUTO-231`, `FR-AUTO-232`, `FR-AUTO-236`, `FR-AUTO-237`).
 *
 * Traverses explicit `bool` (`When`) and `data` edges to emit canonical
 * shape-2 `<expression v="1">` `rules[]` alongside the lossless persisted
 * `flow: serializeFlowGraph(graph)` document.
 *
 * Emits canonical DR-0074 XML directly (lexicographically sorted attributes,
 * standard XML escaping) so compilation is synchronous, deterministic, and
 * byte-for-byte identical to `planrs_richtext::expression::write`.
 */
import type { PluginCatalog } from '@/lib/api/plugins'
import type { ExpressionValues } from '@/lib/components/automations/expressionValues'
import { type ScheduleBlock, scheduleTrigger } from './automations'
import {
  type CallNode,
  type CompiledRuleNodeMap,
  type ConditionGroup,
  type ConditionRow,
  compareNodeIds,
  directPureGuardEntries,
  edgeSourceSlot,
  effectiveActionTarget,
  effectiveObjectSourceSlot,
  effectivePortSlot,
  effectiveTransformSource,
  type FlowGraph,
  type FlowNode,
  type ForEachNode,
  type GuardInputRef,
  incomingDataEdge,
  isItemTarget,
  logicGateInputEntries,
  nodeHasUpstreamTrigger,
  type RuleTarget,
  resolveSlotValueType,
  type SetNode,
  type SlotValue,
  serializeFlowGraph,
  type TemplateSegment,
  type TransformNode,
  type TriggerEvent,
  type TriggerNode,
  upstreamTriggerIds,
  type ValueRef,
} from './flowCatalog'
import type { RuleActionDraft, RuleDraft, RulesDraft } from './rulesDraft'

// ---------------------------------------------------------------------------
// Canonical `<expression v="1">` XML helpers (matching xml.rs)
// ---------------------------------------------------------------------------

/** Strips XML 1.0 forbidden control characters, matching `xml_layer::without_forbidden`. */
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

function escapeXmlText(text: string): string {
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

function wrapCodeXml(inner: string): string {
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

/**
 * Escapes literal text inside a Rhai backtick template string, matching
 * `crates/planrs-automation/src/dsl/service/document.rs:template_text`
 * byte-for-byte.
 */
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

// ---------------------------------------------------------------------------
// Header / Trigger compilation
// ---------------------------------------------------------------------------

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

function compileTriggerEvent(event: TriggerEvent): string {
  if (event.kind === 'expr') return unwrapExpressionInner(event.xml)
  if (event.kind === 'schedule') return compileScheduleEvent(event.schedule)
  let out = valueTag(event.attrs)
  if (event.column) out += `.${columnTag(event.column)}`
  else if (event.field) out += `.${escapeXmlText(event.field)}`
  else if (event.keys && event.keys.length > 0) {
    out += `.${event.keys.map((k) => escapeXmlText(k)).join('.')}`
  }
  out += `.${event.event}`
  return out
}

/** Compiles Trigger event(s) into a canonical rule header XML document. */
export function compileHeaderToXml(events: readonly TriggerEvent[]): string {
  const parts = events.map(compileTriggerEvent).filter((part) => part !== '')
  return wrapCodeXml(parts.join(', '))
}

// ---------------------------------------------------------------------------
// ValueRef, Transform, Condition, Logic Gate, Template, and SlotValue compilation
// ---------------------------------------------------------------------------

interface CompileCtx {
  graph: FlowGraph
  visited: Set<string>
  /** Active lambda parameter when compiling a `filter_rows` / `object_transform` lambda. */
  lambdaItem?: string
  values?: ExpressionValues
  catalog?: PluginCatalog | null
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
      return Boolean(tx.config.sourceIsList)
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
      if (!ref.column && !ref.field) {
        const name = escapeXmlText(ctx.lambdaItem ?? (ref.item || 'item'))
        return ref.old ? `old(${name})` : name
      }
      if (ctx.lambdaItem) {
        const member = ref.column
          ? columnTag(ref.column)
          : escapeXmlText(ref.field ?? '')
        const access = `${escapeXmlText(ctx.lambdaItem)}.${member}`
        return ref.old ? `old(${access})` : access
      }
      return itemTag({
        column: ref.column,
        field: ref.field,
        old: ref.old,
      })
    }
    case 'call_result': {
      const alias = escapeXmlText(ref.alias.trim())
      return ref.field ? `${alias}.${escapeXmlText(ref.field)}` : alias
    }
    case 'transform_output': {
      if (ctx.visited.has(ref.nodeId)) return ''
      const tx = ctx.graph.nodes[ref.nodeId]
      if (tx?.kind !== 'transform') return ''
      const nextVisited = new Set(ctx.visited)
      nextVisited.add(ref.nodeId)
      return compileTransformNodeInner(tx, {
        ...ctx,
        visited: nextVisited,
        lambdaItem: undefined,
      })
    }
  }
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
      return `${src}.filter(|${escapeXmlText(itemName)}| ${pred})`
    }
    case 'column_aggregate': {
      const srcRef = effectiveTransformSource(ctx.graph, node)
      if (!srcRef) return ''
      const src = compileValueRefInner(srcRef, ctx)
      if (!src) return ''
      if (config.op === 'all' || config.op === 'any') {
        if (config.column) {
          return `${src}.${config.op}(|row| row.${columnTag(config.column)})`
        }
        if (config.field) {
          return `${src}.${config.op}(|entry| entry.${escapeXmlText(config.field)})`
        }
        return `${src}.${config.op}(|item| item)`
      }
      let base = src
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
      if (config.mode === 'first') return `${src}.first()`
      if (config.mode === 'last') return `${src}.last()`
      const idx = compileSlotInner(portSlot('index', config.index), ctx)
      if (!idx) return ''
      return `${src}.nth(${idx})`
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
        if (!hasSource || (!config.extractColumn && !config.extractField)) {
          return ''
        }
        const member = config.extractColumn
          ? columnTag(config.extractColumn)
          : escapeXmlText(config.extractField ?? '')
        const extracted = `${targetExpr}.${member}`
        return isList ? `${src}.map(|${itemName}| ${extracted})` : extracted
      }

      const entries: string[] = []
      for (const row of config.fields) {
        const key = row.key.trim()
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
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
        entries.push(`${escapeXmlText(key)}: ${rendered}`)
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
        return `${left}.${config.op}()`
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
        return `${base}.format(${rhaiStringText(config.format ?? '2006-01-02')})`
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
      return `${input}.${config.op}()`
    }
    case 'plugin_query': {
      if (!config.pluginAlias || !config.functionName) return ''
      const plugin = ctx.catalog?.plugins.find(
        (p) => p.alias === config.pluginAlias,
      )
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
      const call = `${escapeXmlText(config.pluginAlias)}.${escapeXmlText(config.functionName)}(${renderedArgs.join(', ')})`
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

/**
 * Compiles an atomic `ConditionNode` or nested `LogicGateNode` (`AND`/`OR`/`NOT`)
 * boolean tree (following explicit `bool` edges, including `Condition.else` negation)
 * into minimal-parentheses XML.
 */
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

function compileTemplateSegment(seg: TemplateSegment, ctx: CompileCtx): string {
  if (seg.kind === 'text') return escapeXmlText(seg.text)
  if (seg.kind === 'expr') {
    const inner = unwrapExpressionInner(seg.xml)
    return inner ? `<code>${inner}</code>` : ''
  }
  const ref = seg.ref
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

function compileSlotInner(slot: SlotValue, ctx: CompileCtx): string {
  switch (slot.kind) {
    case 'empty':
      return ''
    case 'clear':
      return '()'
    case 'literal':
      switch (slot.valueType) {
        case 'string':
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
      }
      return ''
    case 'ref':
      return compileValueRefInner(slot.ref, ctx)
    case 'template': {
      const merged: TemplateSegment[] = []
      for (const seg of slot.segments) {
        const prev = merged[merged.length - 1]
        if (seg.kind === 'text' && prev?.kind === 'text') {
          prev.text += seg.text
        } else if (seg.kind !== 'text' || seg.text !== '') {
          merged.push(seg.kind === 'text' ? { ...seg } : seg)
        }
      }
      const pieces = merged
        .map((seg, idx) => {
          if (seg.kind === 'text') {
            const interpAfter =
              idx + 1 < merged.length && merged[idx + 1].kind !== 'text'
            return escapeXmlText(
              escapeRhaiTemplateText(seg.text, idx === 0, interpAfter),
            )
          }
          if (seg.kind === 'expr') {
            return `\${${unwrapExpressionInner(seg.xml)}}`
          }
          return `\${${compileValueRefInner(seg.ref, ctx)}}`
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
      return entries.length > 0 ? `#{ ${entries.join(', ')} }` : ''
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

/** Compiles any `SlotValue` into a standalone `<expression v="1">` XML string. */
export function compileSlotToXml(
  slot: SlotValue,
  graph: FlowGraph,
  catalog?: PluginCatalog | null,
  values?: ExpressionValues,
): string {
  const ctx: CompileCtx = { graph, visited: new Set(), values, catalog }
  if (slot.kind === 'expr') return slot.xml
  if (slot.kind === 'template') {
    const inner = slot.segments
      .map((seg) => compileTemplateSegment(seg, ctx))
      .join('')
    return inner === ''
      ? '<expression v="1"><template/></expression>'
      : `<expression v="1"><template>${inner}</template></expression>`
  }
  return wrapCodeXml(compileSlotInner(slot, ctx))
}

function compileActionNode(
  node: FlowNode,
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
  visited: ReadonlySet<string> = new Set(),
): RuleActionDraft | null {
  if (visited.has(node.id)) return null
  switch (node.kind) {
    case 'set':
    case 'append': {
      const target = effectiveActionTarget(graph, node, values)
      const valueSlot = effectivePortSlot(graph, node.id, 'value', node.value)
      return {
        kind: node.kind,
        target,
        value: compileSlotToXml(valueSlot, graph, catalog, values),
      }
    }
    case 'for_each': {
      const loop = node as ForEachNode
      const nextVisited = new Set(visited)
      nextVisited.add(loop.id)
      const listSlot = effectivePortSlot(graph, loop.id, 'list', loop.list)
      const actions = loop.bodyNodeIds
        .filter((bid) => bid !== loop.id && !nextVisited.has(bid))
        .map((bid) => graph.nodes[bid])
        .filter((n): n is FlowNode => Boolean(n && n.kind !== 'for_each'))
        .map((n) => compileActionNode(n, graph, values, catalog, nextVisited))
        .filter((a): a is RuleActionDraft => a !== null)
      return {
        kind: 'for_each',
        list: compileSlotToXml(listSlot, graph, catalog, values),
        item: loop.item || 'item',
        actions,
      }
    }
    case 'call': {
      const call = node as CallNode
      if (call.rawXml !== undefined) {
        return { kind: 'call', value: call.rawXml, as: call.as }
      }
      if (!call.pluginAlias || !call.functionName) {
        return { kind: 'call', value: '', as: call.as }
      }
      const plugin = catalog?.plugins.find((p) => p.alias === call.pluginAlias)
      const fn = plugin?.functions.find((f) => f.name === call.functionName)
      let maxWiredArg = -1
      for (const e of graph.edges) {
        if (e.kind !== 'data' || e.toNodeId !== call.id) continue
        const m = /^arg:(\d+)$/.exec(e.toPortId)
        if (m) maxWiredArg = Math.max(maxWiredArg, Number.parseInt(m[1], 10))
      }
      const argCount = fn
        ? fn.params.length
        : Math.max(call.args.length, maxWiredArg + 1)
      const ctx: CompileCtx = { graph, visited: new Set(), values, catalog }
      const renderedArgs: string[] = []
      for (let i = 0; i < argCount; i += 1) {
        const slot = effectivePortSlot(graph, call.id, `arg:${i}`, call.args[i])
        const compiled = compileSlotInner(slot, ctx)
        if (!compiled) {
          return { kind: 'call', value: '', as: call.as }
        }
        renderedArgs.push(compiled)
      }
      const xml = wrapCodeXml(
        `${escapeXmlText(call.pluginAlias)}.${escapeXmlText(call.functionName)}(${renderedArgs.join(', ')})`,
      )
      return { kind: 'call', value: xml, as: call.as }
    }
    default:
      return null
  }
}

// ---------------------------------------------------------------------------
// Execution DAG traversal & guard-bucket compilation (DR-0077)
// ---------------------------------------------------------------------------

function isTopLevelAction(node: FlowNode | undefined): boolean {
  if (!node || node.parentLoopId) return false
  return (
    node.kind === 'set' ||
    node.kind === 'append' ||
    node.kind === 'for_each' ||
    node.kind === 'call'
  )
}

function guardRefKey(g: GuardInputRef): string {
  return g.negated ? `!${g.nodeId}` : g.nodeId
}

function compareGuardRefs(a: GuardInputRef, b: GuardInputRef): number {
  const cmp = compareNodeIds(a.nodeId, b.nodeId)
  if (cmp !== 0) return cmp
  return Number(a.negated) - Number(b.negated)
}

/**
 * Expands top-level guard roots into ordered shape-2 `rule.if` entries by
 * flattening positive top-level `AND` gates that have >= 1 wired input.
 */
function expandGuardRootsToEntries(
  graph: FlowGraph,
  roots: readonly GuardInputRef[],
): GuardInputRef[] {
  const out: GuardInputRef[] = []
  const seen = new Set<string>()
  const visited = new Set<string>()
  const emit = (entry: GuardInputRef): void => {
    const key = guardRefKey(entry)
    if (visited.has(key)) return
    visited.add(key)
    const node = graph.nodes[entry.nodeId]
    if (!node) return
    if (!entry.negated && node.kind === 'logic_gate' && node.op === 'and') {
      const inputs = logicGateInputEntries(graph, node.id)
      if (inputs.length > 0) {
        for (const child of inputs) emit(child)
        return
      }
    }
    if (!seen.has(key)) {
      seen.add(key)
      out.push(entry)
    }
  }
  for (const r of roots) emit(r)
  return out
}

function topoSortActions(
  actionIds: readonly string[],
  graph: FlowGraph,
): string[] {
  const set = new Set(actionIds)
  const orderIndex = new Map<string, number>()
  actionIds.forEach((id, idx) => {
    orderIndex.set(id, idx)
  })

  const inDeg = new Map<string, number>()
  const nextOf = new Map<string, string[]>()
  for (const id of actionIds) {
    inDeg.set(id, 0)
    nextOf.set(id, [])
  }

  // Record ordering constraint `a -> b` when action `a` reaches action `b` along `bool`
  // or `data` edges (e.g. `A1.then -> A2.gate`, `A1.then -> Cond -> A2.gate`, or `Call.result -> Set.value`).
  for (const fromId of actionIds) {
    const visited = new Set<string>([fromId])
    const queue = [fromId]
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      for (const edge of graph.edges) {
        if (edge.fromNodeId !== cur) continue
        if (visited.has(edge.toNodeId)) continue
        visited.add(edge.toNodeId)
        if (set.has(edge.toNodeId)) {
          const list = nextOf.get(fromId)
          if (list && !list.includes(edge.toNodeId)) {
            list.push(edge.toNodeId)
            inDeg.set(edge.toNodeId, (inDeg.get(edge.toNodeId) ?? 0) + 1)
          }
        } else {
          queue.push(edge.toNodeId)
        }
      }
    }
  }

  const ready = actionIds.filter((id) => (inDeg.get(id) ?? 0) === 0)
  const result: string[] = []
  const emitted = new Set<string>()

  while (ready.length > 0) {
    ready.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0))
    const cur = ready.shift()
    if (cur === undefined || emitted.has(cur)) continue
    emitted.add(cur)
    result.push(cur)
    for (const nxt of nextOf.get(cur) ?? []) {
      const deg = (inDeg.get(nxt) ?? 0) - 1
      inDeg.set(nxt, deg)
      if (deg === 0) ready.push(nxt)
    }
  }
  // Cycle fallback: append any remaining nodes in original discovery order
  for (const id of actionIds) {
    if (!emitted.has(id)) result.push(id)
  }
  return result
}

interface CompiledBucket {
  triggerIds: string[]
  /** Disjunction (`||`) of conjunctions (`&&`) of guard refs reaching `actionIds`. */
  guardDisjuncts: GuardInputRef[][]
  actionIds: string[]
}

function mergeUniqueGuardRefs(
  base: readonly GuardInputRef[],
  extra: readonly GuardInputRef[],
): GuardInputRef[] {
  const seen = new Set<string>()
  const out: GuardInputRef[] = []
  for (const g of [...base, ...extra]) {
    const key = guardRefKey(g)
    if (!seen.has(key)) {
      seen.add(key)
      out.push(g)
    }
  }
  out.sort(compareGuardRefs)
  return out
}

function simplifyGuardDisjuncts(
  disjuncts: readonly GuardInputRef[][],
): GuardInputRef[][] {
  if (disjuncts.some((d) => d.length === 0)) return [[]]
  const seen = new Set<string>()
  const unique: GuardInputRef[][] = []
  for (const d of disjuncts) {
    const sorted = [...d].sort(compareGuardRefs)
    const key = sorted.map(guardRefKey).join('&')
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(sorted)
    }
  }
  // Tautology: `C || !C` simplifies to unconditional `true`
  for (let i = 0; i < unique.length; i += 1) {
    if (unique[i].length !== 1) continue
    const a = unique[i][0]
    for (let j = i + 1; j < unique.length; j += 1) {
      if (unique[j].length !== 1) continue
      const b = unique[j][0]
      if (a.nodeId === b.nodeId && a.negated !== b.negated) {
        return [[]]
      }
    }
  }
  return unique
}

function compileRulesModeBuckets(graph: FlowGraph): CompiledBucket[] {
  const triggers = Object.values(graph.nodes)
    .filter((n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId)
    .sort((a, b) => compareNodeIds(a.id, b.id))

  // Precompute top-level `bool` (`When`) adjacency preserving `fromPortId` (`out` vs `else`)
  const boolOut = new Map<
    string,
    Array<{ toNodeId: string; fromPortId: string }>
  >()
  for (const edge of graph.edges) {
    if (edge.kind !== 'bool') continue
    const fromN = graph.nodes[edge.fromNodeId]
    const toN = graph.nodes[edge.toNodeId]
    if (!fromN || !toN || fromN.parentLoopId || toN.parentLoopId) continue
    const list = boolOut.get(edge.fromNodeId)
    if (list) {
      if (
        !list.some(
          (item) =>
            item.toNodeId === edge.toNodeId &&
            item.fromPortId === edge.fromPortId,
        )
      ) {
        list.push({ toNodeId: edge.toNodeId, fromPortId: edge.fromPortId })
      }
    } else {
      boolOut.set(edge.fromNodeId, [
        { toNodeId: edge.toNodeId, fromPortId: edge.fromPortId },
      ])
    }
  }

  // Precompute upstream trigger key for every reachable top-level action so
  // spliced actions before a merged action cleanly split from the merged rule.
  const triggerKeyCache = new Map<string, string>()
  const triggerKeyOf = (actionId: string): string => {
    const cached = triggerKeyCache.get(actionId)
    if (cached !== undefined) return cached
    const key = upstreamTriggerIds(graph, actionId).join(',')
    triggerKeyCache.set(actionId, key)
    return key
  }

  const perTriggerBuckets: CompiledBucket[] = []

  for (const trigger of triggers) {
    const firstTargets = boolOut.get(trigger.id) ?? []
    if (firstTargets.length === 0) continue

    // DFS over `(nodeId, accumulatedGuardRoots)` along unified `bool` (`When`) paths
    const bucketMap = new Map<
      string,
      { guardRoots: GuardInputRef[]; actionIds: string[] }
    >()
    const bucketOrder: string[] = []
    const visitedStates = new Set<string>()

    const walk = (
      nodeId: string,
      prevNodeId: string,
      inheritedGuards: readonly GuardInputRef[],
      pathNodes: Set<string>,
    ): void => {
      if (pathNodes.has(nodeId)) return
      const node = graph.nodes[nodeId]
      if (!node || node.parentLoopId) return

      let nextGuards: GuardInputRef[]
      if (node.kind === 'condition') {
        const ownPure = directPureGuardEntries(graph, node.id)
        nextGuards = mergeUniqueGuardRefs(inheritedGuards, ownPure)
      } else if (node.kind === 'logic_gate') {
        if (node.op === 'not') {
          const prevNode = graph.nodes[prevNodeId]
          if (prevNode?.kind !== 'condition') return
          nextGuards = mergeUniqueGuardRefs(
            inheritedGuards.filter((g) => g.nodeId !== prevNodeId),
            [{ nodeId: node.id, negated: false }],
          )
        } else if (node.op === 'and') {
          const pureInputs = logicGateInputEntries(graph, node.id).filter(
            (entry) => !nodeHasUpstreamTrigger(graph, entry.nodeId),
          )
          nextGuards = mergeUniqueGuardRefs(inheritedGuards, pureInputs)
        } else {
          // `or` gate passes the trigger path through without adding sibling branches as guards
          nextGuards = mergeUniqueGuardRefs(inheritedGuards, [])
        }
      } else if (isTopLevelAction(node)) {
        const ownPure = directPureGuardEntries(graph, node.id)
        nextGuards = mergeUniqueGuardRefs(inheritedGuards, ownPure)
      } else {
        return
      }

      const guardKey = nextGuards.map(guardRefKey).join(',')
      const stateKey = `${nodeId}::${guardKey}`
      if (visitedStates.has(stateKey)) return
      visitedStates.add(stateKey)

      if (isTopLevelAction(node)) {
        const bucketKey = `${guardKey}||${triggerKeyOf(nodeId)}`
        let bucket = bucketMap.get(bucketKey)
        if (!bucket) {
          bucket = { guardRoots: nextGuards, actionIds: [] }
          bucketMap.set(bucketKey, bucket)
          bucketOrder.push(bucketKey)
        }
        if (!bucket.actionIds.includes(nodeId)) {
          bucket.actionIds.push(nodeId)
        }
      }

      const nextPath = new Set(pathNodes)
      nextPath.add(nodeId)
      for (const nextEdge of boolOut.get(nodeId) ?? []) {
        const outgoingGuards =
          node.kind === 'condition'
            ? mergeUniqueGuardRefs(nextGuards, [
                { nodeId: node.id, negated: nextEdge.fromPortId === 'else' },
              ])
            : nextGuards
        walk(nextEdge.toNodeId, nodeId, outgoingGuards, nextPath)
      }
    }

    for (const target of firstTargets) {
      walk(target.toNodeId, trigger.id, [], new Set([trigger.id]))
    }

    for (const key of bucketOrder) {
      const b = bucketMap.get(key)
      if (!b || b.actionIds.length === 0) continue
      perTriggerBuckets.push({
        triggerIds: [trigger.id],
        guardDisjuncts: [expandGuardRootsToEntries(graph, b.guardRoots)],
        actionIds: topoSortActions(b.actionIds, graph),
      })
    }
  }

  // Pass 1: Merge buckets from converging triggers that share identical guards & action sequences!
  const afterTriggerMerge: CompiledBucket[] = []
  const bySignature = new Map<string, CompiledBucket>()
  for (const bucket of perTriggerBuckets) {
    const guardSig = bucket.guardDisjuncts
      .map((d) => [...d].sort(compareGuardRefs).map(guardRefKey).join('&'))
      .join('|')
    const sig = `${guardSig}==>${bucket.actionIds.join(',')}`
    const existing = bySignature.get(sig)
    if (existing) {
      for (const tid of bucket.triggerIds) {
        if (!existing.triggerIds.includes(tid)) existing.triggerIds.push(tid)
      }
      existing.triggerIds.sort(compareNodeIds)
    } else {
      const copy: CompiledBucket = {
        triggerIds: [...bucket.triggerIds],
        guardDisjuncts: bucket.guardDisjuncts.map((d) => [...d]),
        actionIds: [...bucket.actionIds],
      }
      bySignature.set(sig, copy)
      afterTriggerMerge.push(copy)
    }
  }

  // Pass 2: Merge forked condition branches from the SAME trigger(s) that reconverge
  // on the EXACT SAME action sequence into ONE rule with ORed branch guards (`C1 || C2`).
  const merged: CompiledBucket[] = []
  const byTriggerAction = new Map<string, CompiledBucket>()
  for (const bucket of afterTriggerMerge) {
    const sig = `${bucket.triggerIds.join(',')}==>${bucket.actionIds.join(',')}`
    const existing = byTriggerAction.get(sig)
    if (existing && bucket.actionIds.length > 0) {
      existing.guardDisjuncts = simplifyGuardDisjuncts([
        ...existing.guardDisjuncts,
        ...bucket.guardDisjuncts,
      ])
    } else {
      const copy: CompiledBucket = {
        triggerIds: [...bucket.triggerIds],
        guardDisjuncts: simplifyGuardDisjuncts(bucket.guardDisjuncts),
        actionIds: [...bucket.actionIds],
      }
      byTriggerAction.set(sig, copy)
      merged.push(copy)
    }
  }

  // When NO trigger is connected to an action yet, emit empty-action trigger
  // rules so Rust WASM validates cron/headers and reports missing actions live.
  if (merged.length === 0) {
    for (const trigger of triggers) {
      merged.push({
        triggerIds: [trigger.id],
        guardDisjuncts: [[]],
        actionIds: [],
      })
    }
  }

  return merged
}

function ruleTargetKey(target: RuleTarget | null): string | null {
  if (!target || isItemTarget(target)) return null
  const entries = Object.entries(target)
    .filter(([k, v]) => k !== 'of' && v !== '')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return entries.length > 0
    ? entries.map(([k, v]) => `${k}=${v}`).join('&')
    : null
}

function collectBucketSetTargets(
  bucket: CompiledBucket,
  graph: FlowGraph,
  values?: ExpressionValues,
): Map<string, { node: SetNode; target: RuleTarget }> | null {
  if (bucket.actionIds.length === 0) return null
  const byKey = new Map<string, { node: SetNode; target: RuleTarget }>()
  for (const aid of bucket.actionIds) {
    const node = graph.nodes[aid]
    if (node?.kind !== 'set') return null
    const target = effectiveActionTarget(graph, node, values)
    const key = ruleTargetKey(target)
    if (!target || !key || byKey.has(key)) return null
    byKey.set(key, { node, target })
  }
  return byKey
}

/**
 * Compiles a Graph-First `FlowGraph` one-way into canonical shape-2 `RulesDraft`
 * (including persisted `flow: serializeFlowGraph(graph)`) PLUS a 1:1
 * `ruleNodeMap` for routing Rust WASM diagnostics back to exact canvas nodes.
 */
export function compileFlowWithMap(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): {
  draft: RulesDraft
  ruleNodeMap: CompiledRuleNodeMap[]
} {
  const rules: RuleDraft[] = []
  const ruleNodeMap: CompiledRuleNodeMap[] = []
  const ctx: CompileCtx = { graph, visited: new Set(), values, catalog }

  if (graph.mode === 'formula') {
    const formulaNodes = Object.values(graph.nodes)
      .filter((n) => n.kind === 'formula_source' && !n.parentLoopId)
      .sort((a, b) => compareNodeIds(a.id, b.id))
    const rootId = formulaNodes[0]?.id

    const reachable: string[] = []
    if (rootId) {
      const visited = new Set<string>([rootId])
      const queue = [rootId]
      while (queue.length > 0) {
        const cur = queue.shift()
        if (cur === undefined) break
        for (const edge of graph.edges) {
          if (edge.kind !== 'bool' || edge.fromNodeId !== cur) continue
          if (visited.has(edge.toNodeId)) continue
          const target = graph.nodes[edge.toNodeId]
          if (!target || target.parentLoopId) continue
          if (target.kind === 'set') {
            visited.add(target.id)
            reachable.push(target.id)
            queue.push(target.id)
          }
        }
      }
    }

    const orderedIds = topoSortActions(reachable, graph)
    const actions: RuleActionDraft[] = []
    const actionIds: string[] = []
    for (const aid of orderedIds) {
      const node = graph.nodes[aid]
      if (!node) continue
      const compiled = compileActionNode(node, graph, values, catalog)
      if (compiled) {
        actions.push(compiled)
        actionIds.push(aid)
      }
    }
    rules.push({ on: '', if: [], actions })
    ruleNodeMap.push({
      triggerIds: rootId ? [rootId] : [],
      conditionIds: [],
      actionIds,
    })
  } else {
    const buckets = compileRulesModeBuckets(graph)
    const consumed = new Set<number>()

    const compileGuardList = (
      entries: readonly GuardInputRef[],
    ): { conditions: string[]; conditionIds: string[] } => {
      const conditions: string[] = []
      const conditionIds: string[] = []
      for (const entry of entries) {
        const node = graph.nodes[entry.nodeId]
        if (!node) continue
        const xml =
          !entry.negated &&
          node.kind === 'condition' &&
          node.row.kind === 'expr'
            ? node.row.xml
            : wrapCodeXml(
                compileBoolNodeInner(
                  entry.nodeId,
                  ctx,
                  null,
                  new Set(),
                  entry.negated,
                ),
              )
        if (xml !== '') {
          conditions.push(xml)
          conditionIds.push(entry.nodeId)
        }
      }
      return { conditions, conditionIds }
    }

    const compileGuardDisjuncts = (
      disjuncts: readonly GuardInputRef[][],
    ): {
      conditions: string[]
      conditionIds: string[]
      extraConditionIds: string[]
    } => {
      const simplified = simplifyGuardDisjuncts(disjuncts)
      if (simplified.length === 0 || simplified.some((d) => d.length === 0)) {
        return { conditions: [], conditionIds: [], extraConditionIds: [] }
      }
      if (simplified.length === 1) {
        const res = compileGuardList(simplified[0])
        return { ...res, extraConditionIds: [] }
      }
      const renderedDisjuncts: string[] = []
      const allCondIds: string[] = []
      for (const conj of simplified) {
        const parts: string[] = []
        for (const entry of conj) {
          const node = graph.nodes[entry.nodeId]
          if (!node) continue
          if (!allCondIds.includes(entry.nodeId)) allCondIds.push(entry.nodeId)
          const inner = compileBoolNodeInner(
            entry.nodeId,
            ctx,
            conj.length > 1 ? 'and' : 'or',
            new Set(),
            entry.negated,
          )
          if (inner !== '') parts.push(inner)
        }
        if (parts.length === 1) {
          renderedDisjuncts.push(parts[0])
        } else if (parts.length > 1) {
          renderedDisjuncts.push(`(${parts.join(' &amp;&amp; ')})`)
        }
      }
      if (renderedDisjuncts.length === 0) {
        return {
          conditions: [],
          conditionIds: [],
          extraConditionIds: allCondIds,
        }
      }
      return {
        conditions: [wrapCodeXml(renderedDisjuncts.join(' || '))],
        conditionIds: allCondIds.length > 0 ? [allCondIds[0]] : [],
        extraConditionIds: allCondIds.slice(1),
      }
    }

    for (let i = 0; i < buckets.length; i += 1) {
      if (consumed.has(i)) continue
      const bucket = buckets[i]
      const expA =
        bucket.guardDisjuncts.length === 1 ? bucket.guardDisjuncts[0] : []

      // Pass 3: Merge complementary `Match` / `Not match` Set branches targeting the exact
      // same value(s) into ONE rule `if (cond) { a } else { b }` so Rust `FR-AUTO-198`
      // accepts 2-branch Condition assignments to the same target cleanly!
      let mergedPartner: {
        partnerIdx: number
        pivotId: string
        sharedGuards: GuardInputRef[]
        posMap: Map<string, { node: SetNode; target: RuleTarget }>
        negMap: Map<string, { node: SetNode; target: RuleTarget }>
      } | null = null

      const setMapA =
        bucket.guardDisjuncts.length === 1 && expA.length > 0
          ? collectBucketSetTargets(bucket, graph, values)
          : null
      if (setMapA) {
        const trigSigA = bucket.triggerIds.join(',')
        const keysA = new Set(expA.map(guardRefKey))
        for (let j = i + 1; j < buckets.length; j += 1) {
          if (consumed.has(j)) continue
          const other = buckets[j]
          if (other.triggerIds.join(',') !== trigSigA) continue
          if (other.guardDisjuncts.length !== 1) continue
          const expB = other.guardDisjuncts[0]
          if (expB.length !== expA.length) continue
          const keysB = new Set(expB.map(guardRefKey))
          const onlyA = expA.filter((g) => !keysB.has(guardRefKey(g)))
          const onlyB = expB.filter((g) => !keysA.has(guardRefKey(g)))
          if (
            onlyA.length !== 1 ||
            onlyB.length !== 1 ||
            onlyA[0].nodeId !== onlyB[0].nodeId ||
            onlyA[0].negated === onlyB[0].negated
          ) {
            continue
          }
          const setMapB = collectBucketSetTargets(other, graph, values)
          if (!setMapB || setMapB.size !== setMapA.size) continue
          let sameTargets = true
          for (const k of setMapA.keys()) {
            if (!setMapB.has(k)) {
              sameTargets = false
              break
            }
          }
          if (!sameTargets) continue
          const pivotId = onlyA[0].nodeId
          const sharedGuards = expA.filter((g) => g.nodeId !== pivotId)
          mergedPartner = {
            partnerIdx: j,
            pivotId,
            sharedGuards,
            posMap: !onlyA[0].negated ? setMapA : setMapB,
            negMap: !onlyA[0].negated ? setMapB : setMapA,
          }
          break
        }
      }

      const allEvents: TriggerEvent[] = []
      for (const tid of bucket.triggerIds) {
        const tn = graph.nodes[tid]
        if (tn?.kind === 'trigger') {
          allEvents.push(...tn.events)
        }
      }
      const on = compileHeaderToXml(allEvents)

      if (mergedPartner) {
        consumed.add(i)
        consumed.add(mergedPartner.partnerIdx)
        const { conditions, conditionIds } = compileGuardList(
          mergedPartner.sharedGuards,
        )
        const pivotInner = compileBoolNodeInner(
          mergedPartner.pivotId,
          ctx,
          null,
          new Set(),
          false,
        )
        const actions: RuleActionDraft[] = []
        const actionIds: string[] = []
        const extraActiveIds: string[] = [mergedPartner.pivotId]
        for (const [key, posEntry] of mergedPartner.posMap.entries()) {
          const negEntry = mergedPartner.negMap.get(key)
          if (!negEntry) continue
          const posSlot = effectivePortSlot(
            graph,
            posEntry.node.id,
            'value',
            posEntry.node.value,
          )
          const negSlot = effectivePortSlot(
            graph,
            negEntry.node.id,
            'value',
            negEntry.node.value,
          )
          const posInner = compileSlotInner(posSlot, ctx)
          const negInner = compileSlotInner(negSlot, ctx)
          const mergedVal =
            pivotInner && posInner && negInner
              ? wrapCodeXml(
                  `if (${pivotInner}) { ${posInner} } else { ${negInner} }`,
                )
              : ''
          actions.push({
            kind: 'set',
            target: posEntry.target,
            value: mergedVal,
          })
          actionIds.push(posEntry.node.id)
          extraActiveIds.push(negEntry.node.id)
        }
        rules.push({ on, if: conditions, actions })
        ruleNodeMap.push({
          triggerIds: bucket.triggerIds,
          conditionIds,
          actionIds,
          extraActiveIds,
        })
        continue
      }

      const { conditions, conditionIds, extraConditionIds } =
        compileGuardDisjuncts(bucket.guardDisjuncts)
      const actions: RuleActionDraft[] = []
      const actionIds: string[] = []
      for (const aid of bucket.actionIds) {
        const node = graph.nodes[aid]
        if (!node) continue
        const compiled = compileActionNode(node, graph, values, catalog)
        if (compiled) {
          actions.push(compiled)
          actionIds.push(aid)
        }
      }

      rules.push({ on, if: conditions, actions })
      ruleNodeMap.push({
        triggerIds: bucket.triggerIds,
        conditionIds,
        actionIds,
        ...(extraConditionIds.length > 0
          ? { extraActiveIds: extraConditionIds }
          : {}),
      })
    }
  }

  const flow = serializeFlowGraph(graph)
  return {
    draft: {
      id: graph.id,
      name: graph.name,
      enabled: graph.enabled,
      rules,
      ...(flow ? { flow } : {}),
    },
    ruleNodeMap,
  }
}

/**
 * Compiles a Graph-First `FlowGraph` one-way into a canonical shape-2
 * `RulesDraft` ready for live Rust WASM analysis (`analyzeAutomation`) and
 * CRDT persistence (`automationFromRulesDraft` with `flow` attached).
 */
export function compileFlowToRules(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): RulesDraft {
  return compileFlowWithMap(graph, values, catalog).draft
}
