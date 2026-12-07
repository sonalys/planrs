/**
 * Compiles a visual `FlowGraph` (v2 data-flow graph with Value Source blocks,
 * atomic Conditions, nested AND/OR/NOT Logic Gates, Transforms, and
 * exclusive/shared Trigger branches) into canonical shape-2 `RulesDraft`
 * (`<expression v="1">` XML documents + structured targets + optional `ui`
 * coordinates; DR-0074, DR-0076, FR-AUTO-231, FR-AUTO-232, FR-AUTO-236).
 *
 * Emits canonical DR-0074 XML directly (lexicographically sorted attributes,
 * standard XML escaping) so compilation is synchronous, deterministic, and
 * identical to `planrs_richtext::expression::write`.
 */
import { type ScheduleBlock, scheduleTrigger } from './automations'
import {
  type CallNode,
  type ConditionGroup,
  type ConditionRow,
  type FlowGraph,
  type FlowNode,
  type ForEachNode,
  laneConditionEntries,
  type SlotValue,
  type TemplateSegment,
  type TransformConfig,
  type TriggerEvent,
  type TriggerNode,
  type ValueRef,
} from './flowGraph'
import {
  type RuleActionDraft,
  type RuleDraft,
  type RulesDraft,
  sanitizeFlowUi,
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
 * byte-for-byte: backticks doubled, `${` -> `\${`, `\r` -> `${"\r"}`,
 * leading `\n` -> `${"\n"}`, and backslashes immediately preceding any
 * interpolation -> `${"\\"}`.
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

/** Converts canonical `<template>…</template>` inner XML into a valid Rhai backtick string for code contexts. */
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

/**
 * Extracts the inner code content from an `<expression v="1">…</expression>` wrapper.
 * If the document holds a `<template>`, converts it into a valid Rhai backtick
 * string so embedding inside a code expression never emits invalid `<template>` XML.
 */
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

/** Formats a Rhai double-quoted string literal (then XML-escaped for code text). */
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
  laneIndex: number
  visited: Set<string>
  /** Active lambda parameter when compiling a `filter_rows` predicate. */
  lambdaItem?: string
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
      return compileTransformInner(tx.config, {
        ...ctx,
        visited: nextVisited,
        lambdaItem: undefined,
      })
    }
  }
}

function compileTransformInner(
  config: TransformConfig,
  ctx: CompileCtx,
): string {
  switch (config.kind) {
    case 'expr':
      return unwrapExpressionInner(config.xml)
    case 'filter_rows': {
      if (!config.source) return ''
      const src = compileValueRefInner(config.source, ctx)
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
      if (!config.source) return ''
      const src = compileValueRefInner(config.source, ctx)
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
    case 'math': {
      const left = compileSlotInner(config.left, ctx)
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
        const min = config.min ? compileSlotInner(config.min, ctx) : ''
        const max = config.max ? compileSlotInner(config.max, ctx) : ''
        if (!min || !max) return ''
        return `clamp(${left}, ${min}, ${max})`
      }
      const right = config.right ? compileSlotInner(config.right, ctx) : ''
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
      const base = compileSlotInner(config.base, ctx)
      if (!base) return ''
      if (config.op === 'since_now') return `time.since(${base})`
      if (config.op === 'format') {
        return `${base}.format(${rhaiStringText(config.format ?? '2006-01-02')})`
      }
      const amt = config.amount ? compileSlotInner(config.amount, ctx) : ''
      if (!amt) return ''
      if (config.op === 'add_days') return `(${base} + ${amt} * time.day)`
      if (config.op === 'sub_days') return `(${base} - ${amt} * time.day)`
      return `(${base} + ${amt} * time.hour)`
    }
    case 'string_op': {
      const input = compileSlotInner(config.input, ctx)
      if (!input) return ''
      return `${input}.${config.op}()`
    }
  }
}

function compileConditionRowInner(row: ConditionRow, ctx: CompileCtx): string {
  if (row.kind === 'expr') return unwrapExpressionInner(row.xml)
  const left = compileSlotInner(row.left, ctx)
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
      const right = compileSlotInner(row.right, ctx)
      return right ? `${left}.contains(${right})` : ''
    }
    case 'starts_with': {
      const right = compileSlotInner(row.right, ctx)
      return right ? `${left}.starts_with(${right})` : ''
    }
    case 'ends_with': {
      const right = compileSlotInner(row.right, ctx)
      return right ? `${left}.ends_with(${right})` : ''
    }
    default: {
      const right = compileSlotInner(row.right, ctx)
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

/** Compiles a `ConditionGroup` strictly (used by `filter_rows` and `If / Else` slots). */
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
 * boolean tree into clean, minimal-parentheses Rhai XML inner content.
 */
function compileBoolNodeInner(
  nodeId: string,
  ctx: CompileCtx,
  parentOp: 'and' | 'or' | 'not' | null,
  visited: Set<string>,
): string {
  if (visited.has(nodeId)) return ''
  const node = ctx.graph.nodes[nodeId]
  if (!node) return ''

  if (node.kind === 'condition') {
    const compiled = compileConditionRowInner(node.row, ctx)
    if (!compiled) return ''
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
    if (node.op === 'not') {
      const childId = node.inputs[0]
      if (!childId) return ''
      const inner = compileBoolNodeInner(childId, ctx, 'not', nextVisited)
      if (!inner) return ''
      return `!(${inner})`
    }
    const parts = node.inputs
      .map((childId) =>
        compileBoolNodeInner(childId, ctx, node.op, nextVisited),
      )
      .filter((p) => p !== '')
    if (parts.length === 0) return ''
    if (parts.length === 1) return parts[0]
    if (node.op === 'and') {
      const joined = parts.join(' &amp;&amp; ')
      return parentOp === 'or' ? `(${joined})` : joined
    }
    const joined = parts.join(' || ')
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
  if (ref.kind === 'item_field' && !ctx.lambdaItem) {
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
  laneIndex: number,
): string {
  const ctx: CompileCtx = { graph, laneIndex, visited: new Set() }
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
  laneIndex: number,
): RuleActionDraft | null {
  switch (node.kind) {
    case 'set':
    case 'append':
      return {
        kind: node.kind,
        target: node.target,
        value: compileSlotToXml(node.value, graph, laneIndex),
      }
    case 'for_each': {
      const loop = node as ForEachNode
      const actions = loop.bodyNodeIds
        .map((bid) => graph.nodes[bid])
        .filter((n): n is FlowNode => Boolean(n))
        .map((n) => compileActionNode(n, graph, laneIndex))
        .filter((a): a is RuleActionDraft => a !== null)
      return {
        kind: 'for_each',
        list: compileSlotToXml(loop.list, graph, laneIndex),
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
      const ctx: CompileCtx = { graph, laneIndex, visited: new Set() }
      const renderedArgs = call.args.map((arg) => compileSlotInner(arg, ctx))
      const xml = wrapCodeXml(
        `${escapeXmlText(call.pluginAlias)}.${escapeXmlText(call.functionName)}(${renderedArgs.join(', ')})`,
      )
      return { kind: 'call', value: xml, as: call.as }
    }
    default:
      return null
  }
}

/**
 * Compiles the entire visual `FlowGraph` into a canonical shape-2 `RulesDraft`
 * ready for live Rust WASM analysis (`reportForRules`) and CRDT persistence (`saveRules`).
 */
export function compileFlowToRules(graph: FlowGraph): RulesDraft {
  const rules: RuleDraft[] = graph.lanes.map((lane) => {
    let on = ''
    if (!lane.isFormula) {
      const triggerIds =
        lane.triggerNodeIds.length > 0
          ? lane.triggerNodeIds
          : [lane.triggerNodeId]
      const allEvents: TriggerEvent[] = []
      for (const tid of triggerIds) {
        const tn = graph.nodes[tid]
        if (tn?.kind === 'trigger') {
          allEvents.push(...(tn as TriggerNode).events)
        }
      }
      on = compileHeaderToXml(allEvents)
    }

    const ctx: CompileCtx = {
      graph,
      laneIndex: lane.index,
      visited: new Set(),
    }
    const conditionEntries = laneConditionEntries(graph, lane)
    const conditions = conditionEntries.map((entryId) => {
      const node = graph.nodes[entryId]
      if (node?.kind === 'condition' && node.row.kind === 'expr') {
        return node.row.xml
      }
      return wrapCodeXml(compileBoolNodeInner(entryId, ctx, null, new Set()))
    })

    const actions = lane.actionNodeIds
      .map((aid) => graph.nodes[aid])
      .filter((n): n is FlowNode => Boolean(n))
      .map((n) => compileActionNode(n, graph, lane.index))
      .filter((a): a is RuleActionDraft => a !== null)

    return { on, if: conditions, actions }
  })

  const ui = sanitizeFlowUi(graph.ui)
  return {
    id: graph.id,
    name: graph.name,
    enabled: graph.enabled,
    rules,
    ...(ui ? { ui } : {}),
  }
}
