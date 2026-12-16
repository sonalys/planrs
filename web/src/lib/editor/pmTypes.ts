import type { Attrs, MarkType, ResolvedPos } from '@tiptap/pm/model'

export interface JSONContent {
  type?: string
  attrs?: Record<string, unknown>
  content?: JSONContent[]
  marks?: Array<{
    type: string
    attrs?: Record<string, unknown>
  }>
  text?: string
}

export function mergeAttributes(
  ...objects: Array<Record<string, unknown> | null | undefined>
): Record<string, string> {
  const result: Record<string, string> = {}
  for (const obj of objects) {
    if (!obj) continue
    for (const [key, raw] of Object.entries(obj)) {
      if (raw === null || raw === undefined) continue
      const value = String(raw)
      if (key === 'class' && result.class) {
        result.class = `${result.class} ${value}`.trim()
      } else if (key === 'style' && result.style) {
        const prefix = result.style.endsWith(';')
          ? result.style
          : `${result.style};`
        result.style = `${prefix} ${value}`.trim()
      } else {
        result[key] = value
      }
    }
  }
  return result
}

function attrsMatch(a: Attrs, b: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(b)) {
    if (a[key] !== value) return false
  }
  return true
}

export function getMarkRange(
  $pos: ResolvedPos,
  type: MarkType,
  attributes?: Record<string, unknown>,
): { from: number; to: number } | undefined {
  if (!$pos || !type) return undefined
  const findMark = (marks: readonly { type: MarkType; attrs: Attrs }[]) =>
    marks.find(
      (mark) =>
        mark.type === type &&
        (!attributes || attrsMatch(mark.attrs, attributes)),
    )
  let start = $pos.parent.childAfter($pos.parentOffset)
  if (
    (!start.node || !findMark(start.node.marks)) &&
    $pos.parentOffset > 0
  ) {
    start = $pos.parent.childBefore($pos.parentOffset)
  }
  if (!start.node) return undefined
  const mark = findMark(start.node.marks)
  if (!mark) return undefined
  let startIndex = start.index
  let startPos = $pos.start() + start.offset
  let endIndex = startIndex + 1
  let endPos = startPos + start.node.nodeSize
  const matchesTarget = (nodeMarks: readonly { type: MarkType; attrs: Attrs }[]) =>
    nodeMarks.some(
      (entry) =>
        entry.type === type &&
        (attributes
          ? attrsMatch(entry.attrs, attributes)
          : attrsMatch(entry.attrs, mark.attrs as Record<string, unknown>)),
    )
  while (
    startIndex > 0 &&
    matchesTarget($pos.parent.child(startIndex - 1).marks)
  ) {
    startIndex -= 1
    startPos -= $pos.parent.child(startIndex).nodeSize
  }
  while (
    endIndex < $pos.parent.childCount &&
    matchesTarget($pos.parent.child(endIndex).marks)
  ) {
    endPos += $pos.parent.child(endIndex).nodeSize
    endIndex += 1
  }
  return { from: startPos, to: endPos }
}
