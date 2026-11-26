import { MAX_SELECTION_CONTEXT, resolveTextSelection } from './awareness'

/**
 * Keep the caret and selection in a plain text field when the value changes
 * underneath it. Headings and table cells are shared strings, so a remote edit
 * replaces the whole value; without this mapping the browser would reset the
 * local selection to the end and overwrite the published awareness range.
 */
export function mapTextOffset(
  previous: string,
  next: string,
  offset: number,
): number {
  if (previous === next) return offset
  const shortest = Math.min(previous.length, next.length)
  let prefix = 0
  while (prefix < shortest && previous[prefix] === next[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < shortest - prefix &&
    previous[previous.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const previousChangeEnd = previous.length - suffix
  const nextChangeEnd = next.length - suffix
  if (offset <= prefix) return offset
  if (offset >= previousChangeEnd) {
    return Math.max(
      0,
      Math.min(next.length, offset + (nextChangeEnd - previousChangeEnd)),
    )
  }
  const span = previousChangeEnd - prefix
  const ratio = span === 0 ? 0 : (offset - prefix) / span
  return Math.max(
    0,
    Math.min(
      next.length,
      prefix + Math.round(ratio * (nextChangeEnd - prefix)),
    ),
  )
}

type TextField = HTMLInputElement | HTMLTextAreaElement

/**
 * Svelte action for text fields whose value is replaced by remote edits.
 * It wraps the `value` property so the local selection is mapped instead of
 * collapsing to the end.
 */
export function preserveTextSelection(node: TextField) {
  const prototype =
    node instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype
  const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value')
  if (!descriptor?.get || !descriptor?.set) return {}

  const read = descriptor.get
  const write = descriptor.set
  Object.defineProperty(node, 'value', {
    configurable: true,
    get() {
      return read.call(this)
    },
    set(next: string) {
      const previous = read.call(this) as string
      const focused = document.activeElement === node
      const start = node.selectionStart
      const end = node.selectionEnd
      const direction = node.selectionDirection
      write.call(this, next)
      if (!focused || previous === next || start === null || end === null) {
        return
      }
      const resolved = resolveTextSelection(next, {
        anchor: start,
        head: end,
        text: previous.slice(start, end),
        prefix: previous.slice(
          Math.max(0, start - MAX_SELECTION_CONTEXT),
          start,
        ),
        suffix: previous.slice(end, end + MAX_SELECTION_CONTEXT),
      })
      try {
        if (resolved) {
          node.setSelectionRange(
            resolved.start,
            resolved.end,
            direction ?? undefined,
          )
        } else {
          node.setSelectionRange(
            mapTextOffset(previous, next, start),
            mapTextOffset(previous, next, end),
            direction ?? undefined,
          )
        }
      } catch {
        // Some input types (date, number) do not expose a text selection.
      }
    },
  })

  return {
    destroy() {
      Reflect.deleteProperty(node, 'value')
    },
  }
}
