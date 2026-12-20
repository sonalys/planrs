import { scheduleFromTrigger } from './automations'
import {
  type BlockTriggerEventName,
  isBlockTriggerEvent,
  type SlotValue,
  type TriggerEvent,
} from './flowCatalog'

export type XmlPiece =
  | { kind: 'text'; text: string }
  | { kind: 'value'; attrs: Record<string, string> }
  | { kind: 'column'; id: string }
  | { kind: 'user'; id: string }
  | { kind: 'plugin'; id: string }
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
    } else if (name === 'plugin' && attrs.id) {
      pieces.push({ kind: 'plugin', id: attrs.id })
    } else if (name === 'item') pieces.push({ kind: 'item', attrs })
    else return null
    i = gt + 2
  }
  return pieces
}

export function parseExpressionXml(xml: string): ParsedXml {
  if (typeof xml !== 'string') return { kind: 'invalid' }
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

export function serializePiecesToXml(pieces: readonly XmlPiece[]): string {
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
      if (p.kind === 'plugin') return tag('plugin', { id: p.id })
      return tag('item', p.attrs)
    })
    .join('')
  return inner.trim() === '' ? '' : `<expression v="1">${inner}</expression>`
}

interface MaskedExpr {
  text: string
  nodes: XmlPiece[]
}

export function maskPieces(pieces: readonly XmlPiece[]): MaskedExpr {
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

export function unmaskToPieces(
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

export function isSingleBalancedParens(text: string): boolean {
  const s = text.trim()
  if (s.length <= 2 || !s.startsWith('(') || !s.endsWith(')')) return false
  let depth = 0
  let brace = 0
  let inStr: string | null = null
  const templateBraceDepths: number[] = []
  for (let i = 0; i < s.length; i += 1) {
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
    } else if (ch === '(') depth += 1
    else if (ch === ')') {
      depth -= 1
      if (depth === 0 && i < s.length - 1) return false
    }
  }
  return depth === 0
}

export function stripOuterParens(text: string): string {
  let s = text.trim()
  while (isSingleBalancedParens(s)) {
    s = s.slice(1, -1).trim()
  }
  return s
}

export function splitTopLevel(text: string, delimiter: string): string[] {
  const parts: string[] = []
  let start = 0
  let paren = 0
  let brace = 0
  let bracket = 0
  let inStr: string | null = null
  const templateBraceDepths: number[] = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inStr === '`') {
      if (ch === '`') {
        if (text[i + 1] === '`') {
          i += 1
          continue
        }
        inStr = null
        continue
      }
      if (ch === '\\' && text[i + 1] === '$' && text[i + 2] === '{') {
        i += 2
        continue
      }
      if (ch === '$' && text[i + 1] === '{') {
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
    else if (ch === ')') paren -= 1
    else if (ch === '{') brace += 1
    else if (ch === '}') {
      brace -= 1
      if (
        templateBraceDepths.length > 0 &&
        brace === templateBraceDepths[templateBraceDepths.length - 1]
      ) {
        templateBraceDepths.pop()
        inStr = '`'
      }
    } else if (ch === '[') bracket += 1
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

export function unquoteRhaiString(raw: string): string | null {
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

export function singleNode(
  text: string,
  nodes: readonly XmlPiece[],
): XmlPiece | null {
  const m = /^\uE000(\d+)\uE001$/.exec(text.trim())
  return m ? (nodes[Number(m[1])] ?? null) : null
}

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

function decompileTriggerArg(
  rawText: string,
  nodes: readonly XmlPiece[],
): SlotValue {
  const s = stripOuterParens(rawText)
  if (s === '') return { kind: 'empty' }
  const str = unquoteRhaiString(s)
  if (str !== null) {
    return { kind: 'literal', valueType: 'string', value: str }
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
  const dateMatch = /^time\.date\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(
    s,
  )
  if (dateMatch) {
    const y = dateMatch[1].padStart(4, '0')
    const m = dateMatch[2].padStart(2, '0')
    const d = dateMatch[3].padStart(2, '0')
    return { kind: 'literal', valueType: 'date', value: `${y}-${m}-${d}` }
  }
  const direct = singleNode(s, nodes)
  if (direct?.kind === 'user') {
    return { kind: 'literal', valueType: 'user', value: direct.id }
  }
  const groupCall = /^group\(\s*("(?:[^"\\]|\\.)*")\s*\)$/.exec(s)
  if (groupCall) {
    const name = unquoteRhaiString(groupCall[1])
    if (name !== null && name.trim() !== '') {
      return { kind: 'literal', valueType: 'group', value: name }
    }
  }
  if (direct?.kind === 'value') {
    const { of: _, ...cleanAttrs } = direct.attrs
    return { kind: 'ref', ref: { kind: 'page_value', attrs: cleanAttrs } }
  }
  const segments = splitTopLevel(s, '.')
  if (segments.length >= 2) {
    const head = singleNode(segments[0], nodes)
    if (head?.kind === 'value') {
      const { of: _, ...cleanAttrs } = head.attrs
      if (segments.length === 2) {
        const second = singleNode(segments[1], nodes)
        if (second?.kind === 'column') {
          return {
            kind: 'ref',
            ref: { kind: 'page_value', attrs: cleanAttrs, column: second.id },
          }
        }
        if (segments[1] === 'checked' || segments[1] === 'label') {
          return {
            kind: 'ref',
            ref: { kind: 'page_value', attrs: cleanAttrs, field: segments[1] },
          }
        }
      }
      if (
        segments.slice(1).every((seg) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(seg))
      ) {
        return {
          kind: 'ref',
          ref: {
            kind: 'page_value',
            attrs: cleanAttrs,
            path: segments.slice(1),
          },
        }
      }
    }
  }
  return { kind: 'expr', xml: serializePiecesToXml(unmaskToPieces(s, nodes)) }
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

  const blockEvMatch = /^([\s\S]+)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(s)
  if (blockEvMatch && isBlockTriggerEvent(blockEvMatch[2])) {
    const event: BlockTriggerEventName = blockEvMatch[2]
    const segments = splitTopLevel(blockEvMatch[1], '.')
    if (segments.length === 1) {
      const head = singleNode(segments[0], nodes)
      if (head?.kind === 'value') {
        const { of: _, ...cleanAttrs } = head.attrs
        return { kind: 'value_change', attrs: cleanAttrs, event }
      }
    }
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

  const pluginCallMatch =
    /^(\uE000\d+\uE001)\.([A-Za-z_][A-Za-z0-9_]{0,63})\(([\s\S]*)\)$/.exec(s)
  if (pluginCallMatch) {
    const head = singleNode(pluginCallMatch[1], nodes)
    if (head?.kind === 'plugin') {
      const argsText = pluginCallMatch[3].trim()
      const args =
        argsText === ''
          ? []
          : splitTopLevel(argsText, ',').map((part) =>
              decompileTriggerArg(part, nodes),
            )
      return {
        kind: 'plugin_trigger',
        pluginInstallationId: head.id,
        triggerName: pluginCallMatch[2],
        ...(args.length > 0 ? { args } : {}),
      }
    }
  }

  const pluginMatch = /^(\uE000\d+\uE001)\.([A-Za-z_][A-Za-z0-9_]{0,63})$/.exec(
    s,
  )
  if (pluginMatch) {
    const head = singleNode(pluginMatch[1], nodes)
    if (head?.kind === 'plugin') {
      return {
        kind: 'plugin_trigger',
        pluginInstallationId: head.id,
        triggerName: pluginMatch[2],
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
