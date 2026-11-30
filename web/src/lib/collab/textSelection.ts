import {
  type AwarenessBlockSelection,
  type AwarenessOpaqueReference,
  MAX_SELECTION_CONTEXT,
  resolveTextSelection,
} from './awareness'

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

const IGNORED_SELECTION_SELECTOR = [
  '.remote-text-selections',
  '.remote-selection-chips',
  '.remote-selection-rects',
  '.rich-text-toolbar',
  '.tiptap-bubble-menu',
  '.rich-text-link-panel',
  '.rich-text-colors',
  '.rich-text-loading',
].join(', ')

/**
 * Inline atoms whose rendered label may come from an unreadable page. Their
 * text is excluded from selection offsets so an awareness report never leaks
 * the label, and so a reference occupies one zero-width opaque part.
 */
export const OPAQUE_ATOM_SELECTOR = '[data-doc-ref], [data-user-id]'

/** Clone a content element without remote selection overlays. */
export function withoutRemoteOverlays(root: HTMLElement): HTMLElement {
  const clone = root.cloneNode(true) as HTMLElement
  for (const overlay of clone.querySelectorAll(IGNORED_SELECTION_SELECTOR)) {
    overlay.remove()
  }
  return clone
}

/** Inline references and mentions inside a selection holder, in document order. */
export function opaqueAtomElements(root: HTMLElement): HTMLElement[] {
  return [
    ...root.querySelectorAll<HTMLElement>(OPAQUE_ATOM_SELECTOR),
  ].filter(
    (element) => element.closest(IGNORED_SELECTION_SELECTOR) === null,
  )
}

function atomMatchesReference(
  atom: HTMLElement,
  reference: AwarenessOpaqueReference,
): boolean {
  if (reference.kind === 'user') {
    return atom.getAttribute('data-user-id') === reference.userId
  }
  return (
    atom.getAttribute('data-doc-ref') === reference.docId &&
    (atom.getAttribute('data-doc-section') ?? '') ===
      (reference.section ?? '') &&
    (atom.getAttribute('data-doc-property') ?? '') ===
      (reference.property ?? '')
  )
}

/**
 * Resolve an opaque part against the locally rendered atoms. The ordinal is
 * usually right, but a reader can omit or reorder an unreadable reference, so
 * prefer the ordinal only while it still matches the published identity.
 */
export function referenceAtom(
  atoms: readonly HTMLElement[],
  reference: AwarenessOpaqueReference,
): HTMLElement | null {
  const indexed = atoms[reference.index]
  if (indexed && atomMatchesReference(indexed, reference)) return indexed
  return (
    atoms.find((atom) => atomMatchesReference(atom, reference)) ??
    indexed ??
    null
  )
}

/**
 * Widget holders wrap their editor in template whitespace. Trimming the start
 * keeps awareness offsets in authored-text coordinates, so a remote overlay on
 * the same component lands on the same characters instead of one cell off.
 */
function trimsLeadingHolderWhitespace(root: HTMLElement): boolean {
  return root.matches('.table-cell') || root.closest('.check-label-editor') !== null
}

/**
 * Visible text of a selection holder, with widget template whitespace removed
 * and opaque reference labels replaced by an empty gap.
 */
export function selectionHolderText(root: HTMLElement): string {
  const clone = withoutRemoteOverlays(root)
  for (const atom of clone.querySelectorAll(OPAQUE_ATOM_SELECTOR)) {
    atom.remove()
  }
  const value = clone.textContent ?? ''
  return trimsLeadingHolderWhitespace(root) ? value.trimStart() : value
}

/** Count characters trimmed from the start by `selectionHolderText`. */
function selectionHolderLeadingTrim(root: HTMLElement): number {
  if (!trimsLeadingHolderWhitespace(root)) return 0
  const value = withoutRemoteOverlays(root).textContent ?? ''
  return value.length - value.trimStart().length
}

/**
 * Character offset of a DOM selection boundary within an element. Remote
 * selection overlays are excluded, and table cells ignore the template
 * whitespace that the browser collapses visually but still counts in ranges.
 */
export function selectionOffsetWithin(
  root: HTMLElement,
  node: Node,
  offset: number,
): number | null {
  if (!root.contains(node)) return null
  const range = document.createRange()
  range.selectNodeContents(root)
  try {
    range.setEnd(node, offset)
  } catch {
    return null
  }
  const fragment = range.cloneContents()
  for (const overlay of fragment.querySelectorAll(IGNORED_SELECTION_SELECTOR)) {
    overlay.remove()
  }
  // A boundary inside a reference collapses to the reference's zero-width gap.
  for (const atom of fragment.querySelectorAll(OPAQUE_ATOM_SELECTOR)) {
    atom.remove()
  }
  let value = fragment.textContent ?? ''
  if (root.matches('.table-cell') || root.closest('.check-label-editor')) {
    value = value.trimStart()
  }
  return value.length
}

function textNodesWithoutOverlays(root: HTMLElement): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: Text[] = []
  while (walker.nextNode()) {
    const node = walker.currentNode as Text
    if (node.parentElement?.closest(IGNORED_SELECTION_SELECTOR)) continue
    nodes.push(node)
  }
  return nodes
}

/** Text nodes that contribute to selection offsets, excluding opaque atoms. */
function textNodesForSelection(root: HTMLElement): Text[] {
  return textNodesWithoutOverlays(root).filter(
    (node) => node.parentElement?.closest(OPAQUE_ATOM_SELECTOR) === null,
  )
}

const SELECT_ALL_CONTAINER_SELECTOR =
  '.table-cell, .check-row, .rich-text-section'

export interface SelectAllScope {
  /** The focusable block that owns the selection. */
  container: HTMLElement
  /** The rich text editor to select through, when the block has one. */
  editor: HTMLElement | null
  /** Rendered content to select directly when there is no editor. */
  rangeRoot: HTMLElement
}

/**
 * Resolve which block Ctrl/Cmd+A should select when focus sits on a cell, a
 * checklist entry, or a text section chrome element rather than inside a text
 * field. Selecting the block instead of the page keeps copy and cut local to
 * the item the user is working in.
 */
export function selectAllScope(
  target: EventTarget | Node | null,
): SelectAllScope | null {
  const element =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null
  if (!element) return null
  const container = element.closest<HTMLElement>(SELECT_ALL_CONTAINER_SELECTOR)
  if (!container) return null
  const editor =
    container.querySelector<HTMLElement>('.rich-text-content') ??
    container.closest<HTMLElement>('[data-flow-editor]')
  if (editor) return { container, editor, rangeRoot: editor }
  const content =
    container.querySelector<HTMLElement>(
      '.check-label-editor, .table-cell-content',
    ) ?? container
  return { container, editor: null, rangeRoot: content }
}

/**
 * Detect a native "Select all" that escaped the page article. Mobile and
 * desktop context menus have no select-all event, so the resulting selection is
 * the only signal. Selections that stay inside the page article are left alone
 * so dragging across sections and headings keeps working.
 */
export function selectAllSelectionScope(
  selection: Selection | null,
  page: Element | null,
  preferred: EventTarget | Node | null = null,
): SelectAllScope | null {
  if (!page || !selection || selection.rangeCount === 0) return null
  const range = selection.getRangeAt(0)
  if (
    page.contains(range.startContainer) &&
    page.contains(range.endContainer)
  ) {
    return null
  }
  return (
    selectAllScope(preferred) ??
    selectAllScope(selection.anchorNode) ??
    selectAllScope(selection.focusNode)
  )
}

/**
 * Resolve the block to keep when a native selection starts outside it. A
 * select-all starts at the document root instead of the text node the user
 * pressed, so intercepting it here prevents the browser from ever applying the
 * whole-page highlight before we swap in the contained selection.
 */
export function selectStartScope(
  target: EventTarget | Node | null,
  active: EventTarget | Node | null,
  pressed: EventTarget | Node | null,
): SelectAllScope | null {
  const container =
    selectAllScope(active)?.container ?? selectAllScope(pressed)?.container
  if (!container) return null
  if (target instanceof Node && container.contains(target)) return null
  return selectAllScope(container)
}

/**
 * Select the text rendered inside a block, skipping remote selection overlays
 * and editor chrome. Returns false when the block has no selectable text.
 */
export function selectAllWithin(root: HTMLElement): boolean {
  const selection = window.getSelection()
  if (!selection) return false
  const nodes = textNodesWithoutOverlays(root)
  const first = nodes[0]
  const last = nodes[nodes.length - 1]
  if (!first || !last) return false
  const range = document.createRange()
  range.setStart(first, 0)
  range.setEnd(last, last.data.length)
  selection.removeAllRanges()
  selection.addRange(range)
  return true
}

function rangeForOffsets(
  root: HTMLElement,
  start: number,
  end: number,
): Range | null {
  const nodes = textNodesForSelection(root)
  let position = 0
  let startNode: Text | null = null
  let startOffset = 0
  let endNode: Text | null = null
  let endOffset = 0
  for (const node of nodes) {
    const length = node.data.length
    if (!startNode && start <= position + length) {
      startNode = node
      startOffset = Math.max(0, start - position)
    }
    if (!endNode && end <= position + length) {
      endNode = node
      endOffset = Math.max(0, end - position)
      break
    }
    position += length
  }
  if (!startNode) return null
  if (!endNode) {
    const last = nodes[nodes.length - 1]
    if (!last) return null
    endNode = last
    endOffset = last.data.length
  }
  const range = document.createRange()
  range.setStart(startNode, startOffset)
  range.setEnd(endNode, endOffset)
  return range
}

/**
 * Draw remote selections over DOM-rendered text using only their offsets.
 * This is used for reference-backed labels where sending the selected text
 * would leak source document content to readers who only see a redaction.
 */
export function remoteSelectionRects(
  node: HTMLElement,
  initial: AwarenessBlockSelection[],
) {
  let selections = initial
  let frame = 0
  const overlay = document.createElement('div')
  overlay.className = 'remote-selection-rects'
  overlay.setAttribute('aria-hidden', 'true')
  node.appendChild(overlay)

  const drawRects = (
    selection: AwarenessBlockSelection,
    rects: DOMRect[],
    collapsed: boolean,
    showLabel: boolean,
    labelIndex: number,
  ): void => {
    if (rects.length === 0) return
    const nodeRect = node.getBoundingClientRect()
    for (const rect of rects) {
      const block = document.createElement('div')
      block.className = collapsed
        ? 'remote-selection-rect caret'
        : 'remote-selection-rect'
      block.style.setProperty('--remote-selection-color', selection.color)
      block.style.left = `${rect.left - nodeRect.left + node.scrollLeft}px`
      block.style.top = `${rect.top - nodeRect.top + node.scrollTop}px`
      block.style.width = `${collapsed ? 2 : rect.width}px`
      block.style.height = `${rect.height}px`
      overlay.appendChild(block)
    }
    if (!showLabel) return
    const first = rects[0]
    if (!first) return
    const label = document.createElement('span')
    label.className = 'remote-selection-label'
    label.textContent = selection.name
    label.style.setProperty('--remote-selection-color', selection.color)
    label.style.left = `${first.left - nodeRect.left + node.scrollLeft}px`
    label.style.top = `${first.top - nodeRect.top + node.scrollTop - 18 - labelIndex * 12}px`
    overlay.appendChild(label)
  }

  const draw = () => {
    overlay.replaceChildren()
    const text = selectionHolderText(node)
    const leading = selectionHolderLeadingTrim(node)
    const atoms = opaqueAtomElements(node)
    let labelIndex = 0
    for (const selection of selections) {
      // A live editor owns its block and draws the parts itself.
      if (selection.editorOwned) continue
      // Only the topmost block of the report shows the name tag, and only once.
      let labeled = false
      const nextLabel = (): boolean => {
        if (selection.topmost === false || labeled) return false
        labeled = true
        return true
      }
      for (const range of selection.ranges) {
        if (range.payload !== undefined) continue
        const resolved = resolveTextSelection(text, range)
        if (!resolved) continue
        const domRange = rangeForOffsets(
          node,
          resolved.start + leading,
          resolved.end + leading,
        )
        if (!domRange) continue
        let rects = [...domRange.getClientRects()]
        if (rects.length === 0) {
          const rect = domRange.getBoundingClientRect()
          if (rect.width || rect.height) rects = [rect]
        }
        drawRects(
          selection,
          rects,
          resolved.start === resolved.end,
          nextLabel(),
          labelIndex++,
        )
      }
      for (const reference of selection.references) {
        const atom = referenceAtom(atoms, reference)
        if (!atom) continue
        const rect = atom.getBoundingClientRect()
        if (!rect.width && !rect.height) continue
        drawRects(selection, [rect], false, nextLabel(), labelIndex++)
      }
    }
  }

  const schedule = () => {
    if (frame) return
    if (typeof requestAnimationFrame === 'function') {
      frame = requestAnimationFrame(() => {
        frame = 0
        draw()
      })
    } else {
      frame = setTimeout(draw, 0) as unknown as number
    }
  }

  const mutations = new MutationObserver((records) => {
    if (records.every((record) => overlay.contains(record.target))) return
    schedule()
  })
  mutations.observe(node, {
    subtree: true,
    childList: true,
    characterData: true,
  })
  const resize =
    typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
  resize?.observe(node)

  draw()
  return {
    update(next: AwarenessBlockSelection[]) {
      selections = next
      schedule()
    },
    destroy() {
      if (frame) {
        if (typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(frame)
        } else {
          clearTimeout(frame)
        }
      }
      mutations.disconnect()
      resize?.disconnect()
      overlay.remove()
    },
  }
}
