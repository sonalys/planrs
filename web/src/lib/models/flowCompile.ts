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
  type CompiledCallSite,
  type CompiledFunctionNodeMap,
  type CompiledRuleNodeMap,
  type CompiledWriteSite,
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
  findLoopEndNode,
  findLoopStartNode,
  type GuardInputRef,
  incomingDataEdge,
  logicGateInputEntries,
  loopContainerItemName,
  type MapListNode,
  nodeHasUpstreamTrigger,
  resolveSlotValueType,
  type SlotValue,
  serializeFlowGraph,
  type TemplateSegment,
  type TransformNode,
  type TriggerEvent,
  type TriggerNode,
  type ValueRef,
} from './flowCatalog'
import {
  MAX_FUNCTIONS,
  type RuleActionDraft,
  type RuleDraft,
  type RuleFunctionDraft,
  type RulesDraft,
} from './rulesDraft'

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
  /** Active lambda parameter when compiling a `filter_rows` / `object_transform` / `map_list` lambda. */
  lambdaItem?: string
  /** Enclosing `map_list` node ID owning `lambdaItem` so inner transforms preserve lambda scope. */
  lambdaLoopId?: string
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
    if (tx?.kind === 'map_list') return true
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
      if (tx?.kind === 'map_list') {
        const nextVisited = new Set(ctx.visited)
        nextVisited.add(ref.nodeId)
        const base = compileMapListNodeInner(tx, {
          ...ctx,
          visited: nextVisited,
          lambdaItem: undefined,
          lambdaLoopId: undefined,
        })
        if (!base) return ''
        if (!ref.column && !ref.field) return base
        if (ref.column) return `${base}.${columnTag(ref.column)}`
        const field = escapeXmlText(ref.field ?? '')
        return `${base}.map(|entry| entry.${field})`
      }
      if (tx?.kind !== 'transform') return ''
      const nextVisited = new Set(ctx.visited)
      nextVisited.add(ref.nodeId)
      const keepLambda = Boolean(
        tx.parentLoopId && tx.parentLoopId === ctx.lambdaLoopId,
      )
      const innerCtx: CompileCtx = {
        ...ctx,
        visited: nextVisited,
        lambdaItem: keepLambda ? ctx.lambdaItem : undefined,
        lambdaLoopId: keepLambda ? ctx.lambdaLoopId : undefined,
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
        if (ref.column) return `${src}.${columnTag(ref.column)}`
        const field = escapeXmlText(ref.field ?? '')
        return isList ? `${src}.map(|entry| entry.${field})` : `${src}.${field}`
      }
      const base = compileTransformNodeInner(tx, innerCtx)
      if (!base) return ''
      if (!ref.column && !ref.field) return base
      const wrappedBase = base.startsWith('#{') ? `(${base})` : base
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

/**
 * Compiles a first-class `MapListNode` container (`FR-AUTO-254`) into canonical
 * `<list>.map(|<item>| <body>)` Rhai/XML (`FR-AUTO-072`), compiling the inner
 * `loop_end.result` graph under the map's lambda item binding.
 */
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
  const listXml = compileSlotInner(listSlot, {
    ...ctx,
    lambdaItem: undefined,
    lambdaLoopId: undefined,
  })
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
  const rawItem = loopContainerItemName(mapNode)
  const bodyCtx: CompileCtx = {
    ...ctx,
    lambdaItem: rawItem,
    lambdaLoopId: mapNode.id,
  }
  const bodyXml = compileSlotInner(resultSlot, bodyCtx)
  if (!bodyXml) return ''
  const wrappedList = listXml.startsWith('if ') ? `(${listXml})` : listXml
  return `${wrappedList}.map(|${escapeXmlText(rawItem)}| ${bodyXml})`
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

/**
 * Resolves the compiled inner action order of a `ForEachNode` (`FR-AUTO-253`):
 * follows the `bool` execution chain starting from `loop_start:run`, excludes
 * anchored `loop_start`/`loop_end` nodes, and falls back to remaining inner
 * action nodes in `bodyNodeIds` order.
 */
function orderedForEachActionIds(
  loop: ForEachNode,
  graph: FlowGraph,
): string[] {
  const ordered: string[] = []
  const seen = new Set<string>()
  const isInnerAction = (n: FlowNode | undefined): boolean =>
    Boolean(
      n &&
        n.parentLoopId === loop.id &&
        (n.kind === 'set' || n.kind === 'append' || n.kind === 'call'),
    )

  const startNode = findLoopStartNode(graph, loop.id)
  if (startNode) {
    const queue: string[] = []
    const visitedWalk = new Set<string>([startNode.id])
    for (const edge of graph.edges) {
      if (
        edge.kind === 'bool' &&
        edge.fromNodeId === startNode.id &&
        edge.fromPortId === 'run' &&
        !visitedWalk.has(edge.toNodeId)
      ) {
        visitedWalk.add(edge.toNodeId)
        queue.push(edge.toNodeId)
      }
    }
    while (queue.length > 0) {
      const cur = queue.shift()
      if (cur === undefined) break
      const cn = graph.nodes[cur]
      if (!cn || cn.parentLoopId !== loop.id) continue
      if (cn.kind === 'loop_start' || cn.kind === 'loop_end') continue
      if (isInnerAction(cn) && !seen.has(cn.id)) {
        seen.add(cn.id)
        ordered.push(cn.id)
      }
      for (const edge of graph.edges) {
        if (
          edge.kind === 'bool' &&
          edge.fromNodeId === cur &&
          !visitedWalk.has(edge.toNodeId)
        ) {
          visitedWalk.add(edge.toNodeId)
          queue.push(edge.toNodeId)
        }
      }
    }
  }

  for (const bid of loop.bodyNodeIds) {
    if (bid === loop.id || seen.has(bid)) continue
    const bn = graph.nodes[bid]
    if (isInnerAction(bn)) {
      seen.add(bid)
      ordered.push(bid)
    }
  }
  return ordered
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
      const actions = orderedForEachActionIds(loop, graph)
        .filter((bid) => !nextVisited.has(bid))
        .map((bid) => graph.nodes[bid])
        .filter((n): n is FlowNode => Boolean(n))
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
// DAG-native yellow-line traversal & shared-branch function compiler (DR-0078)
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

function topoSortNodeIds(
  nodeIds: readonly string[],
  graph: FlowGraph,
): string[] {
  if (nodeIds.length <= 1) return [...nodeIds]
  const set = new Set(nodeIds)
  const orderIndex = new Map<string, number>()
  nodeIds.forEach((id, idx) => {
    orderIndex.set(id, idx)
  })

  const inDeg = new Map<string, number>()
  const nextOf = new Map<string, string[]>()
  for (const id of nodeIds) {
    inDeg.set(id, 0)
    nextOf.set(id, [])
  }

  // Record ordering constraint `a -> b` when node `a` reaches node `b` along `bool`
  // or `data` edges (e.g. `A1.then -> A2.gate` or `Call.result -> Set.value`).
  for (const fromId of nodeIds) {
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

  const ready = nodeIds.filter((id) => (inDeg.get(id) ?? 0) === 0)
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
  for (const id of nodeIds) {
    if (!emitted.has(id)) result.push(id)
  }
  return result
}

type IrAction =
  | {
      kind: 'action'
      action: RuleActionDraft
      nodeId: string
      extraActiveIds: string[]
      writeNodeIds: string[]
      callNodeIds: string[]
    }
  | {
      kind: 'if'
      guardEntries: GuardInputRef[]
      conditionXml: string
      nodeId: string
      whenTrue: IrAction[]
      whenFalse: IrAction[]
      extraActiveIds: string[]
    }
  | {
      kind: 'invoke'
      function: string
      entryNodeId: string
    }

interface EntryGroup {
  triggerIds: string[]
  rootTargets: string[]
}

function collectActionWriteAndCallIds(
  node: FlowNode,
  graph: FlowGraph,
): { writeNodeIds: string[]; callNodeIds: string[] } {
  const writeNodeIds: string[] = []
  const callNodeIds: string[] = []
  if (node.kind === 'set' || node.kind === 'append') {
    writeNodeIds.push(node.id)
  } else if (node.kind === 'call') {
    callNodeIds.push(node.id)
  } else if (node.kind === 'for_each') {
    for (const bid of orderedForEachActionIds(node, graph)) {
      const bn = graph.nodes[bid]
      if (!bn) continue
      if (bn.kind === 'set' || bn.kind === 'append') writeNodeIds.push(bn.id)
      else if (bn.kind === 'call') callNodeIds.push(bn.id)
    }
  }
  return { writeNodeIds, callNodeIds }
}

function compileGuardEntriesToXmlList(
  entries: readonly GuardInputRef[],
  ctx: CompileCtx,
): { conditions: string[]; conditionIds: string[] } {
  const conditions: string[] = []
  const conditionIds: string[] = []
  for (const entry of entries) {
    const node = ctx.graph.nodes[entry.nodeId]
    if (!node) continue
    const xml =
      !entry.negated && node.kind === 'condition' && node.row.kind === 'expr'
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

function compileGuardEntriesAsSingleXml(
  entries: readonly GuardInputRef[],
  ctx: CompileCtx,
): string {
  if (entries.length === 0) return ''
  if (entries.length === 1) {
    const entry = entries[0]
    const node = ctx.graph.nodes[entry.nodeId]
    if (!node) return ''
    return !entry.negated &&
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
  }
  const parts: string[] = []
  for (const entry of entries) {
    const inner = compileBoolNodeInner(
      entry.nodeId,
      ctx,
      'and',
      new Set(),
      entry.negated,
    )
    if (inner !== '') parts.push(inner)
  }
  return parts.length > 0 ? wrapCodeXml(parts.join(' &amp;&amp; ')) : ''
}

function dedupeSiblingIr(items: readonly IrAction[]): IrAction[] {
  const out: IrAction[] = []
  const seenInvokes = new Set<string>()
  for (const item of items) {
    if (item.kind === 'invoke') {
      if (seenInvokes.has(item.function)) continue
      seenInvokes.add(item.function)
    }
    out.push(item)
  }
  return out
}

function appendExtraActive(
  items: IrAction[],
  extraIds: readonly string[],
): IrAction[] {
  if (extraIds.length === 0 || items.length === 0) return items
  const first = items[0]
  if (first.kind === 'action' || first.kind === 'if') {
    const merged = [...first.extraActiveIds]
    for (const id of extraIds) {
      if (!merged.includes(id)) merged.push(id)
    }
    return [{ ...first, extraActiveIds: merged }, ...items.slice(1)]
  }
  return items
}

interface LoweredBlock {
  actions: RuleActionDraft[]
  actionIds: string[]
  extraActiveIds: string[]
  writeSites: CompiledWriteSite[]
  callSites: CompiledCallSite[]
}

function lowerIrActions(
  items: readonly IrAction[],
  fnMapInfo: Readonly<Record<string, CompiledFunctionNodeMap>>,
  ownerFn?: string,
): LoweredBlock {
  const actions: RuleActionDraft[] = []
  const actionIds: string[] = []
  const extraActiveSet = new Set<string>()
  const writeSites: CompiledWriteSite[] = []
  const callSites: CompiledCallSite[] = []

  const addExtra = (id: string): void => {
    if (id) extraActiveSet.add(id)
  }

  const lowerSingle = (
    item: IrAction,
    topActionIndex: number,
  ): RuleActionDraft | null => {
    if (item.kind === 'action') {
      addExtra(item.nodeId)
      for (const id of item.extraActiveIds) addExtra(id)
      for (const wid of item.writeNodeIds) {
        writeSites.push({
          nodeId: wid,
          actionIndex: topActionIndex,
          ...(ownerFn ? { originFn: ownerFn } : {}),
        })
      }
      for (const cid of item.callNodeIds) {
        callSites.push({ nodeId: cid, actionIndex: topActionIndex })
      }
      return item.action
    }
    if (item.kind === 'invoke') {
      addExtra(item.entryNodeId)
      const callee = fnMapInfo[item.function]
      if (callee) {
        for (const id of callee.extraActiveIds) addExtra(id)
        for (const ws of callee.writeSites) {
          writeSites.push({
            nodeId: ws.nodeId,
            actionIndex: topActionIndex,
            originFn: ws.originFn ?? item.function,
          })
        }
        for (const cs of callee.callSites) {
          callSites.push({ nodeId: cs.nodeId, actionIndex: topActionIndex })
        }
      }
      return { kind: 'invoke', function: item.function }
    }
    addExtra(item.nodeId)
    for (const id of item.extraActiveIds) addExtra(id)
    for (const g of item.guardEntries) addExtra(g.nodeId)
    const loweredThen = item.whenTrue
      .map((child) => lowerSingle(child, topActionIndex))
      .filter((a): a is RuleActionDraft => a !== null)
    const loweredElse = item.whenFalse
      .map((child) => lowerSingle(child, topActionIndex))
      .filter((a): a is RuleActionDraft => a !== null)
    if (loweredThen.length === 0 && loweredElse.length === 0) return null
    return {
      kind: 'if',
      condition: item.conditionXml,
      actions: loweredThen,
      ...(loweredElse.length > 0 ? { elseActions: loweredElse } : {}),
    }
  }

  for (const item of items) {
    const idx = actions.length
    const lowered = lowerSingle(item, idx)
    if (!lowered) continue
    actions.push(lowered)
    actionIds.push(item.kind === 'invoke' ? item.entryNodeId : item.nodeId)
  }

  return {
    actions,
    actionIds,
    extraActiveIds: [...extraActiveSet],
    writeSites,
    callSites,
  }
}

function compileRulesModeDag(
  graph: FlowGraph,
  ctx: CompileCtx,
): {
  rules: RuleDraft[]
  functions: RuleFunctionDraft[]
  ruleNodeMap: CompiledRuleNodeMap[]
  functionNodeMap: Record<string, CompiledFunctionNodeMap>
} {
  const triggers = Object.values(graph.nodes)
    .filter((n): n is TriggerNode => n.kind === 'trigger' && !n.parentLoopId)
    .sort((a, b) => compareNodeIds(a.id, b.id))

  // Top-level yellow (`bool`) adjacency preserving `fromPortId` (`out`, `else`, `then`)
  const boolOut = new Map<
    string,
    Array<{ toNodeId: string; fromPortId: string }>
  >()
  const boolIn = new Map<
    string,
    Array<{ fromNodeId: string; fromPortId: string }>
  >()
  for (const edge of graph.edges) {
    if (edge.kind !== 'bool') continue
    const fromN = graph.nodes[edge.fromNodeId]
    const toN = graph.nodes[edge.toNodeId]
    if (!fromN || !toN || fromN.parentLoopId || toN.parentLoopId) continue
    const outList = boolOut.get(edge.fromNodeId) ?? []
    if (
      !outList.some(
        (e) => e.toNodeId === edge.toNodeId && e.fromPortId === edge.fromPortId,
      )
    ) {
      outList.push({ toNodeId: edge.toNodeId, fromPortId: edge.fromPortId })
      boolOut.set(edge.fromNodeId, outList)
    }
    const inList = boolIn.get(edge.toNodeId) ?? []
    if (
      !inList.some(
        (e) =>
          e.fromNodeId === edge.fromNodeId && e.fromPortId === edge.fromPortId,
      )
    ) {
      inList.push({ fromNodeId: edge.fromNodeId, fromPortId: edge.fromPortId })
      boolIn.set(edge.toNodeId, inList)
    }
  }

  // Detect single-input `NOT` gates directly after a `ConditionNode` so `Cond -> NOT -> X`
  // compiles directly into `Cond`'s `Not match` (`else`) branch (and `Cond.else -> NOT -> X` into `Match`).
  const isSingleInputNotFrom = (gateId: string, condId: string): boolean => {
    const gate = graph.nodes[gateId]
    if (gate?.kind !== 'logic_gate' || gate.op !== 'not') return false
    const incoming = boolIn.get(gateId) ?? []
    return incoming.length === 1 && incoming[0].fromNodeId === condId
  }

  const resolveConditionOutgoing = (
    condId: string,
  ): {
    matchTargets: string[]
    elseTargets: string[]
    bypassedNotIds: string[]
  } => {
    const matchTargets: string[] = []
    const elseTargets: string[] = []
    const bypassedNotIds: string[] = []
    const pushUnique = (list: string[], id: string): void => {
      if (!list.includes(id)) list.push(id)
    }
    for (const edge of boolOut.get(condId) ?? []) {
      const isElse = edge.fromPortId === 'else'
      if (isSingleInputNotFrom(edge.toNodeId, condId)) {
        bypassedNotIds.push(edge.toNodeId)
        for (const afterNot of boolOut.get(edge.toNodeId) ?? []) {
          pushUnique(isElse ? matchTargets : elseTargets, afterNot.toNodeId)
        }
      } else {
        pushUnique(isElse ? elseTargets : matchTargets, edge.toNodeId)
      }
    }
    return { matchTargets, elseTargets, bypassedNotIds }
  }

  const flowChildrenOf = (
    nodeId: string,
  ): Array<{ toNodeId: string; branch: string }> => {
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return []
    if (node.kind === 'condition') {
      const { matchTargets, elseTargets } = resolveConditionOutgoing(nodeId)
      return [
        ...matchTargets.map((toNodeId) => ({ toNodeId, branch: 'out' })),
        ...elseTargets.map((toNodeId) => ({ toNodeId, branch: 'else' })),
      ]
    }
    if (node.kind === 'logic_gate' || isTopLevelAction(node)) {
      return (boolOut.get(nodeId) ?? []).map((e) => ({
        toNodeId: e.toNodeId,
        branch: e.fromPortId,
      }))
    }
    return []
  }

  // Step 1: Group triggers with identical non-empty direct target sets into one `on` entry point.
  // Two triggers sharing 100% of their outgoing roots (e.g. `T1 -> OR -> Set`, `T2 -> OR -> Set`)
  // emit one `on T1, T2 { ... }` block; triggers with any distinct branches keep separate `on` blocks
  // and share converged downstream branches via non-recursive `fn branch_N()` helpers.
  const entryGroups: EntryGroup[] = []
  const groupByTargetSig = new Map<string, EntryGroup>()
  for (const trigger of triggers) {
    const direct = [
      ...new Set((boolOut.get(trigger.id) ?? []).map((e) => e.toNodeId)),
    ].sort(compareNodeIds)
    if (direct.length === 0) continue
    const sig = direct.join(',')
    const existing = groupByTargetSig.get(sig)
    if (existing) {
      existing.triggerIds.push(trigger.id)
    } else {
      const group: EntryGroup = {
        triggerIds: [trigger.id],
        rootTargets: direct,
      }
      groupByTargetSig.set(sig, group)
      entryGroups.push(group)
    }
  }

  // Step 2: Reachability, `hasReachableAction`, and control-flow incoming branch count (`entryEdgeCount`).
  const reachable = new Set<string>()
  const discoveryOrder: string[] = []
  const entryEdgeCount = new Map<string, number>()
  const countedEdges = new Set<string>()

  const incEdge = (edgeKey: string, toId: string): void => {
    if (countedEdges.has(edgeKey)) return
    countedEdges.add(edgeKey)
    entryEdgeCount.set(toId, (entryEdgeCount.get(toId) ?? 0) + 1)
  }

  const visitReachable = (nodeId: string): void => {
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId || node.kind === 'trigger') return
    if (reachable.has(nodeId)) return
    reachable.add(nodeId)
    discoveryOrder.push(nodeId)
    for (const child of flowChildrenOf(nodeId)) {
      incEdge(`${nodeId}:${child.branch}->${child.toNodeId}`, child.toNodeId)
      visitReachable(child.toNodeId)
    }
  }

  entryGroups.forEach((group, gIdx) => {
    for (const rootId of group.rootTargets) {
      incEdge(`group:${gIdx}->${rootId}`, rootId)
      visitReachable(rootId)
    }
  })

  const hasActionCache = new Map<string, boolean>()
  const hasReachableAction = (
    nodeId: string,
    visiting: Set<string> = new Set(),
  ): boolean => {
    const cached = hasActionCache.get(nodeId)
    if (cached !== undefined) return cached
    if (visiting.has(nodeId)) return false
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return false
    if (isTopLevelAction(node)) {
      hasActionCache.set(nodeId, true)
      return true
    }
    const next = new Set(visiting)
    next.add(nodeId)
    const found = flowChildrenOf(nodeId).some((c) =>
      hasReachableAction(c.toNodeId, next),
    )
    hasActionCache.set(nodeId, found)
    return found
  }

  // Step 3: Identify convergence nodes (`entryEdgeCount > 1` with reachable actions) to extract as
  // non-recursive helper functions (`fn branch_1()`, ...), ordered callee-first topologically.
  const candidateEntries = discoveryOrder.filter(
    (id) => (entryEdgeCount.get(id) ?? 0) > 1 && hasReachableAction(id),
  )

  // Post-order DFS over reachable nodes to order extracted functions callee-first.
  const calleeFirstEntries: string[] = []
  const candidateSet = new Set(candidateEntries)
  const topoSeen = new Set<string>()
  const visitTopo = (nodeId: string): void => {
    if (topoSeen.has(nodeId)) return
    topoSeen.add(nodeId)
    for (const child of flowChildrenOf(nodeId)) {
      visitTopo(child.toNodeId)
    }
    if (candidateSet.has(nodeId)) {
      calleeFirstEntries.push(nodeId)
    }
  }
  for (const id of candidateEntries) visitTopo(id)

  const extractedFnByNodeId = new Map<string, string>()
  const extractedEntries = calleeFirstEntries.slice(0, MAX_FUNCTIONS)
  extractedEntries.forEach((entryId, idx) => {
    extractedFnByNodeId.set(entryId, `branch_${idx + 1}`)
  })

  // Step 4: Recursive yellow-line DAG compiler into structured `IrAction[]`.
  const wrapPureGuards = (
    pureGuards: readonly GuardInputRef[],
    body: IrAction[],
    anchorNodeId: string,
    extraActive: readonly string[],
  ): IrAction[] => {
    if (body.length === 0) return []
    if (pureGuards.length === 0) return appendExtraActive(body, extraActive)
    const expanded = expandGuardRootsToEntries(graph, pureGuards)
    const conditionXml = compileGuardEntriesAsSingleXml(expanded, ctx)
    const guardIds = expanded.map((g) => g.nodeId)
    if (conditionXml === '') {
      return appendExtraActive(body, [...extraActive, ...guardIds])
    }
    return [
      {
        kind: 'if',
        guardEntries: expanded,
        conditionXml,
        nodeId: expanded[0]?.nodeId ?? anchorNodeId,
        whenTrue: body,
        whenFalse: [],
        extraActiveIds: [...extraActive, ...guardIds],
      },
    ]
  }

  const compileTargets = (
    targetIds: readonly string[],
    pathStack: ReadonlySet<string>,
  ): IrAction[] => {
    const ordered = topoSortNodeIds(
      [...new Set(targetIds)].sort(compareNodeIds),
      graph,
    )
    const out: IrAction[] = []
    for (const tid of ordered) {
      out.push(...compileFlowNode(tid, true, pathStack))
    }
    return dedupeSiblingIr(out)
  }

  const compileFlowNode = (
    nodeId: string,
    allowFnCall: boolean,
    pathStack: ReadonlySet<string>,
  ): IrAction[] => {
    if (pathStack.has(nodeId)) return []
    const fnName = extractedFnByNodeId.get(nodeId)
    if (allowFnCall && fnName) {
      return [{ kind: 'invoke', function: fnName, entryNodeId: nodeId }]
    }
    const node = graph.nodes[nodeId]
    if (!node || node.parentLoopId) return []

    const nextPath = new Set(pathStack)
    nextPath.add(nodeId)

    if (node.kind === 'condition') {
      const { matchTargets, elseTargets, bypassedNotIds } =
        resolveConditionOutgoing(node.id)
      const ownPure = directPureGuardEntries(graph, node.id)
      const thenIr = compileTargets(matchTargets, nextPath)
      const elseIr = compileTargets(elseTargets, nextPath)
      if (thenIr.length === 0 && elseIr.length === 0) return []

      const condXml =
        node.row.kind === 'expr'
          ? node.row.xml
          : wrapCodeXml(
              compileBoolNodeInner(node.id, ctx, null, new Set(), false),
            )
      const extraBase = [node.id, ...bypassedNotIds]

      let branchIr: IrAction[]
      if (condXml === '') {
        if (elseIr.length === 0) {
          branchIr = appendExtraActive(thenIr, extraBase)
        } else {
          branchIr = [
            {
              kind: 'if',
              guardEntries: [{ nodeId: node.id, negated: false }],
              conditionXml: '',
              nodeId: node.id,
              whenTrue: thenIr,
              whenFalse: elseIr,
              extraActiveIds: extraBase,
            },
          ]
        }
      } else if (thenIr.length === 0 && elseIr.length > 0) {
        const negXml = wrapCodeXml(
          compileBoolNodeInner(node.id, ctx, null, new Set(), true),
        )
        branchIr = [
          {
            kind: 'if',
            guardEntries: [{ nodeId: node.id, negated: true }],
            conditionXml: negXml,
            nodeId: node.id,
            whenTrue: elseIr,
            whenFalse: [],
            extraActiveIds: extraBase,
          },
        ]
      } else {
        branchIr = [
          {
            kind: 'if',
            guardEntries: [{ nodeId: node.id, negated: false }],
            conditionXml: condXml,
            nodeId: node.id,
            whenTrue: thenIr,
            whenFalse: elseIr,
            extraActiveIds: extraBase,
          },
        ]
      }
      return wrapPureGuards(ownPure, branchIr, node.id, extraBase)
    }

    if (node.kind === 'logic_gate') {
      const nextIds = (boolOut.get(node.id) ?? []).map((e) => e.toNodeId)
      const body = compileTargets(nextIds, nextPath)
      if (body.length === 0) return []
      if (node.op === 'and') {
        const pureInputs = logicGateInputEntries(graph, node.id).filter(
          (entry) => !nodeHasUpstreamTrigger(graph, entry.nodeId),
        )
        return wrapPureGuards(pureInputs, body, node.id, [node.id])
      }
      return appendExtraActive(body, [node.id])
    }

    if (isTopLevelAction(node)) {
      const ownPure = directPureGuardEntries(graph, node.id)
      const compiled = compileActionNode(node, graph, ctx.values, ctx.catalog)
      const nextIds = (boolOut.get(node.id) ?? []).map((e) => e.toNodeId)
      const tail = compileTargets(nextIds, nextPath)
      const seq: IrAction[] = []
      if (compiled) {
        const { writeNodeIds, callNodeIds } = collectActionWriteAndCallIds(
          node,
          graph,
        )
        seq.push({
          kind: 'action',
          action: compiled,
          nodeId: node.id,
          extraActiveIds: [node.id],
          writeNodeIds,
          callNodeIds,
        })
      }
      seq.push(...tail)
      return wrapPureGuards(ownPure, dedupeSiblingIr(seq), node.id, [node.id])
    }

    return []
  }

  // Step 5: Emit helper functions in callee-first topological order.
  const functions: RuleFunctionDraft[] = []
  const functionNodeMap: Record<string, CompiledFunctionNodeMap> = {}
  for (const entryId of extractedEntries) {
    const fnName = extractedFnByNodeId.get(entryId)
    if (!fnName) continue
    const bodyIr = compileFlowNode(entryId, false, new Set())
    const lowered = lowerIrActions(bodyIr, functionNodeMap, fnName)
    if (lowered.actions.length === 0) {
      extractedFnByNodeId.delete(entryId)
      continue
    }
    functions.push({ name: fnName, actions: lowered.actions })
    functionNodeMap[fnName] = {
      name: fnName,
      entryNodeId: entryId,
      actionIds: lowered.actionIds,
      extraActiveIds: [
        entryId,
        ...lowered.extraActiveIds.filter((id) => id !== entryId),
      ],
      writeSites: lowered.writeSites,
      callSites: lowered.callSites,
    }
  }

  // Step 6: Emit one `RuleDraft` (`on … { … }`) per Trigger EntryGroup.
  const rules: RuleDraft[] = []
  const ruleNodeMap: CompiledRuleNodeMap[] = []
  for (const group of entryGroups) {
    let bodyIr = compileTargets(group.rootTargets, new Set(group.triggerIds))
    if (bodyIr.length === 0) continue

    // Lift an unambiguous outermost single-branch guard (`if C { ... }` with no `else`)
    // into `rule.if` so simple 1-path rules preserve shape-2 `rule.if` and identical Rhai.
    const liftedGuards: GuardInputRef[] = []
    const liftedExtraActive: string[] = []
    while (
      bodyIr.length === 1 &&
      bodyIr[0].kind === 'if' &&
      bodyIr[0].whenFalse.length === 0 &&
      bodyIr[0].conditionXml !== '' &&
      bodyIr[0].guardEntries.length > 0
    ) {
      const topIf = bodyIr[0]
      liftedGuards.push(...topIf.guardEntries)
      liftedExtraActive.push(topIf.nodeId, ...topIf.extraActiveIds)
      bodyIr = topIf.whenTrue
    }

    const { conditions, conditionIds } = compileGuardEntriesToXmlList(
      liftedGuards,
      ctx,
    )
    const lowered = lowerIrActions(bodyIr, functionNodeMap)
    if (lowered.actions.length === 0) continue

    const allEvents: TriggerEvent[] = []
    for (const tid of group.triggerIds) {
      const tn = graph.nodes[tid]
      if (tn?.kind === 'trigger') allEvents.push(...tn.events)
    }
    const on = compileHeaderToXml(allEvents)
    const extraActive = [
      ...new Set([...liftedExtraActive, ...lowered.extraActiveIds]),
    ]
    rules.push({ on, if: conditions, actions: lowered.actions })
    ruleNodeMap.push({
      triggerIds: [...group.triggerIds],
      conditionIds,
      actionIds: lowered.actionIds,
      ...(extraActive.length > 0 ? { extraActiveIds: extraActive } : {}),
      writeSites: lowered.writeSites,
      callSites: lowered.callSites,
    })
  }

  // When NO trigger is connected to any action yet, emit empty-action trigger
  // rules so Rust WASM validates cron/headers and reports missing actions live.
  if (rules.length === 0) {
    for (const trigger of triggers) {
      rules.push({
        on: compileHeaderToXml(trigger.events),
        if: [],
        actions: [],
      })
      ruleNodeMap.push({
        triggerIds: [trigger.id],
        conditionIds: [],
        actionIds: [],
        writeSites: [],
        callSites: [],
      })
    }
  }

  return { rules, functions, ruleNodeMap, functionNodeMap }
}

/**
 * Compiles a Graph-First `FlowGraph` one-way into canonical shape-2 `RulesDraft`
 * (including optional acyclic `functions[]` and persisted `flow: serializeFlowGraph(graph)`)
 * PLUS `ruleNodeMap` and `functionNodeMap` for routing Rust WASM diagnostics back to exact
 * canvas nodes (DR-0077, DR-0078, FR-AUTO-240–FR-AUTO-243).
 */
export function compileFlowWithMap(
  graph: FlowGraph,
  values?: ExpressionValues,
  catalog?: PluginCatalog | null,
): {
  draft: RulesDraft
  ruleNodeMap: CompiledRuleNodeMap[]
  functionNodeMap: Record<string, CompiledFunctionNodeMap>
} {
  let rules: RuleDraft[] = []
  let functions: RuleFunctionDraft[] = []
  let ruleNodeMap: CompiledRuleNodeMap[] = []
  let functionNodeMap: Record<string, CompiledFunctionNodeMap> = {}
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

    const orderedIds = topoSortNodeIds(reachable, graph)
    const actions: RuleActionDraft[] = []
    const actionIds: string[] = []
    const writeSites: CompiledWriteSite[] = []
    for (const aid of orderedIds) {
      const node = graph.nodes[aid]
      if (!node) continue
      const compiled = compileActionNode(node, graph, values, catalog)
      if (compiled) {
        const idx = actions.length
        actions.push(compiled)
        actionIds.push(aid)
        if (node.kind === 'set' || node.kind === 'append') {
          writeSites.push({ nodeId: aid, actionIndex: idx })
        }
      }
    }
    rules.push({ on: '', if: [], actions })
    ruleNodeMap.push({
      triggerIds: rootId ? [rootId] : [],
      conditionIds: [],
      actionIds,
      writeSites,
      callSites: [],
    })
  } else {
    const dag = compileRulesModeDag(graph, ctx)
    rules = dag.rules
    functions = dag.functions
    ruleNodeMap = dag.ruleNodeMap
    functionNodeMap = dag.functionNodeMap
  }

  const flow = serializeFlowGraph(graph)
  return {
    draft: {
      id: graph.id,
      name: graph.name,
      enabled: graph.enabled,
      rules,
      ...(functions.length > 0 ? { functions } : {}),
      ...(flow ? { flow } : {}),
    },
    ruleNodeMap,
    functionNodeMap,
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
