import { MENTION_NODE, MENTION_USER_ATTR } from '@/lib/editor/storedNames'

export type ExpressionSegment =
  | { kind: 'text'; text: string }
  | { kind: 'user'; id: string }

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

const USER_CALL =
  /user\("([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"\)/g
const NAME_CHAR = /[A-Za-z0-9_]/

export function isUserIdText(text: string): boolean {
  return USER_ID.test(text)
}

export function userCall(id: string): string {
  return `user("${id}")`
}

function inertRanges(
  text: string,
  offset = 0,
  ranges: Array<[number, number]> = [],
): Array<[number, number]> {
  const length = text.length
  let index = 0
  while (index < length) {
    const char = text[index]
    const next = text[index + 1]
    if (char === '"' || char === "'") {
      const start = index
      index += 1
      while (index < length) {
        const inside = text[index]
        index += 1
        if (inside === '\\' && index < length) index += 1
        else if (inside === char) break
      }
      ranges.push([offset + start, offset + index])
    } else if (char === '`') {
      let start = index
      index += 1
      while (index < length) {
        if (text[index] === '`') {
          index += 1
          if (text[index] !== '`') break
          index += 1
        } else if (text[index] === '$' && text[index + 1] === '{') {
          ranges.push([offset + start, offset + index + 2])
          let depth = 1
          let end = index + 2
          while (end < length && depth > 0) {
            if (text[end] === '{') depth += 1
            else if (text[end] === '}') depth -= 1
            end += 1
          }
          const innerEnd = depth === 0 ? end - 1 : end
          inertRanges(
            text.slice(index + 2, innerEnd),
            offset + index + 2,
            ranges,
          )
          index = end
          start = depth === 0 ? end - 1 : end
        } else index += 1
      }
      ranges.push([offset + start, offset + index])
    } else if (char === '/' && next === '/') {
      const end = text.indexOf('\n', index)
      ranges.push([offset + index, offset + (end < 0 ? length : end)])
      index = end < 0 ? length : end
    } else if (char === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2)
      ranges.push([offset + index, offset + (end < 0 ? length : end + 2)])
      index = end < 0 ? length : end + 2
    } else index += 1
  }
  return ranges
}

function isCode(
  ranges: ReadonlyArray<[number, number]>,
  offset: number,
): boolean {
  return !ranges.some(([from, to]) => offset >= from && offset < to)
}

export function expressionSegments(text: string): ExpressionSegment[] {
  const ranges = inertRanges(text)
  const segments: ExpressionSegment[] = []
  let last = 0
  for (const match of text.matchAll(USER_CALL)) {
    const at = match.index
    if (!isCode(ranges, at)) continue
    if (at > 0 && NAME_CHAR.test(text[at - 1])) continue
    const before = text.slice(0, at).trimEnd()
    if (before.endsWith('.') && !before.endsWith('..')) continue
    if (at > last) segments.push({ kind: 'text', text: text.slice(last, at) })
    segments.push({ kind: 'user', id: match[1] })
    last = at + match[0].length
  }
  if (last < text.length)
    segments.push({ kind: 'text', text: text.slice(last) })
  return segments
}

export function segmentsText(segments: readonly ExpressionSegment[]): string {
  return segments
    .map((segment) =>
      segment.kind === 'text' ? segment.text : userCall(segment.id),
    )
    .join('')
}

export interface ExpressionNodeJson {
  type: string
  text?: string
  attrs?: Record<string, unknown>
}

export function expressionDocument(text: string): {
  type: 'doc'
  content: [{ type: 'paragraph'; content?: ExpressionNodeJson[] }]
} {
  const content: ExpressionNodeJson[] = expressionSegments(text).map(
    (segment) =>
      segment.kind === 'text'
        ? { type: 'text', text: segment.text }
        : {
            type: MENTION_NODE,
            attrs: { [MENTION_USER_ATTR]: segment.id, label: '' },
          },
  )
  return {
    type: 'doc',
    content: [
      content.length > 0
        ? { type: 'paragraph', content }
        : { type: 'paragraph' },
    ],
  }
}

export function nodeSegments(
  nodes: readonly ExpressionNodeJson[],
): ExpressionSegment[] {
  const segments: ExpressionSegment[] = []
  for (const node of nodes) {
    const id = node.attrs?.[MENTION_USER_ATTR]
    if (node.type === MENTION_NODE && typeof id === 'string')
      segments.push({ kind: 'user', id })
    else if (node.type === 'text' && node.text) {
      const previous = segments.at(-1)
      if (previous?.kind === 'text') previous.text += node.text
      else segments.push({ kind: 'text', text: node.text })
    }
  }
  return segments
}

export interface OffsetPiece {
  docFrom: number
  docTo: number
  textFrom: number
  textTo: number
  user: boolean
}

export function offsetMap(
  segments: readonly ExpressionSegment[],
): OffsetPiece[] {
  const pieces: OffsetPiece[] = []
  let doc = 0
  let text = 0
  for (const segment of segments) {
    const size = segment.kind === 'text' ? segment.text.length : 1
    const length =
      segment.kind === 'text'
        ? segment.text.length
        : userCall(segment.id).length
    pieces.push({
      docFrom: doc,
      docTo: doc + size,
      textFrom: text,
      textTo: text + length,
      user: segment.kind === 'user',
    })
    doc += size
    text += length
  }
  return pieces
}

export function textToDoc(
  map: readonly OffsetPiece[],
  offset: number,
  snap: 'before' | 'after' | 'nearest' = 'nearest',
): number {
  for (const piece of map) {
    if (offset > piece.textTo) continue
    if (!piece.user) return piece.docFrom + Math.max(0, offset - piece.textFrom)
    if (offset <= piece.textFrom) return piece.docFrom
    if (offset >= piece.textTo) return piece.docTo
    if (snap === 'before') return piece.docFrom
    if (snap === 'after') return piece.docTo
    return offset - piece.textFrom < piece.textTo - offset
      ? piece.docFrom
      : piece.docTo
  }
  return map.at(-1)?.docTo ?? 0
}

export function docToText(map: readonly OffsetPiece[], offset: number): number {
  for (const piece of map) {
    if (offset > piece.docTo) continue
    if (!piece.user) return piece.textFrom + Math.max(0, offset - piece.docFrom)
    return offset <= piece.docFrom ? piece.textFrom : piece.textTo
  }
  return map.at(-1)?.textTo ?? 0
}

export function mentionQueryAt(
  text: string,
  caret: number,
): { from: number; query: string } | null {
  let at = caret
  while (at > 0 && /[\p{L}\p{N}_-]/u.test(text[at - 1])) at -= 1
  if (at === 0 || text[at - 1] !== '@') return null
  const from = at - 1
  if (!isCode(inertRanges(text), from)) return null
  return { from, query: text.slice(at, caret) }
}
