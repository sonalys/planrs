import * as Y from 'yjs'
import {
  isWasmLoaded,
  parseRichText,
  type RichTextNode,
  richTextPlain,
  serializeRichText,
} from '@/lib/api/wasm'
import { BREAK_NODE, PARAGRAPH_NODE } from '@/lib/editor/storedNames'
import { richTextRoot } from './pageBody'

/*
 * DR-0068 (d), package 5 step 5d-1: an entry's label lives in the page's
 * labels root, `<label id="<entry id>"><doc>…</doc></label>`, one per entry;
 * the label editor binds the `doc`. Readers tolerate whatever merging and
 * other writers leave, as the core's do (`label_elements` in `src/crdt.rs`):
 * a child that is no `label` with a non-empty string `id` is skipped, and of
 * two labels naming one entry the first is its label (FR-CHECK-086).
 */

/** The root holding every entry's label of a page. */
export const LABELS_ROOT = richTextRoot('labels')

const LABEL_ELEMENT = 'label'
const LABEL_ID_ATTR = 'id'
const LABEL_DOC_ELEMENT = 'doc'

/** The entry a child of the labels root is the label of, if it is one. */
function labelId(child: unknown): string | null {
  if (!(child instanceof Y.XmlElement) || child.nodeName !== LABEL_ELEMENT) {
    return null
  }
  const id: unknown = child.getAttribute(LABEL_ID_ATTR)
  return typeof id === 'string' && id !== '' ? id : null
}

/** FR-CHECK-086: the first label in the labels root naming entry `id`. */
export function entryLabelElement(doc: Y.Doc, id: string): Y.XmlElement | null {
  for (const child of doc.getXmlFragment(LABELS_ROOT).toArray()) {
    if (labelId(child) === id) return child as Y.XmlElement
  }
  return null
}

/** The `doc` of a label: its first element of that name. */
export function labelDocElement(label: Y.XmlElement): Y.XmlElement | null {
  for (const child of label.toArray()) {
    if (child instanceof Y.XmlElement && child.nodeName === LABEL_DOC_ELEMENT) {
      return child
    }
  }
  return null
}

/** Appends a plain-text paragraph (splitting newlines on `br`) to `inner`. */
function appendPlainParagraph(inner: Y.XmlElement, text: string): void {
  if (text === '') return
  const paragraph = new Y.XmlElement(PARAGRAPH_NODE)
  text.split('\n').forEach((line, index) => {
    if (index > 0) paragraph.push([new Y.XmlElement(BREAK_NODE)])
    if (line !== '') {
      const run = new Y.XmlText()
      run.insert(0, line)
      paragraph.push([run])
    }
  })
  inner.push([paragraph])
}

/** Appends stored rich-text nodes into `parent` inside a Yjs transaction. */
function appendRichTextNodes(
  parent: Y.XmlElement,
  nodes: readonly RichTextNode[],
): void {
  for (const node of nodes) {
    if ('text' in node) {
      const text = new Y.XmlText()
      parent.push([text])
      let at = 0
      for (const run of node.text) {
        text.insert(at, run.insert, run.attributes ?? {})
        at += run.insert.length
      }
      continue
    }
    const element = new Y.XmlElement(node.element)
    parent.push([element])
    for (const [key, value] of Object.entries(node.attrs ?? {})) {
      element.setAttribute(key, value as string)
    }
    appendRichTextNodes(element, node.children ?? [])
  }
}

/**
 * Ensures entry `id` has a `<label id="..."><doc>...</doc></label>` element
 * in `text:labels` and returns its `<doc>` element.
 */
function ensureLabelDocElement(doc: Y.Doc, id: string): Y.XmlElement {
  const existing = entryLabelElement(doc, id)
  if (existing) {
    const inner = labelDocElement(existing)
    if (inner) return inner
    const created = new Y.XmlElement(LABEL_DOC_ELEMENT)
    existing.push([created])
    return created
  }
  const inner = new Y.XmlElement(LABEL_DOC_ELEMENT)
  const label = new Y.XmlElement(LABEL_ELEMENT)
  label.setAttribute(LABEL_ID_ATTR, id)
  label.push([inner])
  doc.getXmlFragment(LABELS_ROOT).push([label])
  return inner
}

/**
 * FR-CHECK-085 (DR-0068 5d-2): give entry `id` its label, with `text` as
 * plain text (one `p`, a line break a `br`, nothing for no text), in the
 * caller's transaction, as the core's add does; an entry the root already
 * holds a label for keeps it.
 */
export function addEntryLabel(doc: Y.Doc, id: string, text: string): void {
  if (entryLabelElement(doc, id)) return
  const inner = ensureLabelDocElement(doc, id)
  appendPlainParagraph(inner, text)
}

/**
 * Writes entry `id`'s label in `text:labels` inside the caller's transaction,
 * replacing any existing label content: parses `<rich-text v="1">...</rich-text>`
 * via the core when provided (falling back to plain text when literal or before
 * WASM loads), or writes `plain` directly.
 */
export function writeEntryLabelContent(
  doc: Y.Doc,
  id: string,
  content: { richText?: string; plain?: string },
): void {
  const existing = entryLabelElement(doc, id)
  const inner = ensureLabelDocElement(doc, id)
  if (existing && inner.length > 0) inner.delete(0, inner.length)
  if (content.richText !== undefined) {
    if (isWasmLoaded()) {
      const parsed = parseRichText(content.richText, 'label')
      if (parsed.kind === 'richText') {
        appendRichTextNodes(inner, parsed.tree)
        return
      }
      if (parsed.kind === 'literal') {
        appendPlainParagraph(inner, parsed.text)
        return
      }
      return
    }
    if (!content.richText.startsWith('<rich-text')) {
      appendPlainParagraph(inner, content.richText)
      return
    }
    if (content.plain !== undefined) appendPlainParagraph(inner, content.plain)
    return
  }
  if (content.plain !== undefined) appendPlainParagraph(inner, content.plain)
}

/**
 * Reads entry `id`'s label from `text:labels` as `<rich-text v="1">...</rich-text>`
 * XML via the core serializer, or `undefined` if missing or before WASM loads.
 */
export function entryLabelRichText(doc: Y.Doc, id: string): string | undefined {
  if (!doc.share.has(LABELS_ROOT) || !isWasmLoaded()) return undefined
  const label = entryLabelElement(doc, id)
  const inner = label ? labelDocElement(label) : null
  if (!inner) return undefined
  const read = serializeRichText(
    JSON.stringify(inner.toArray().map(storedShape)),
  )
  return 'xml' in read ? read.xml : undefined
}

/** A shared XML node in the stored shape the core reads (DR-0068 (i)). */
function storedShape(node: unknown): unknown {
  if (node instanceof Y.XmlText) return { text: node.toDelta() }
  if (node instanceof Y.XmlElement) {
    const attrs = node.getAttributes()
    return {
      element: node.nodeName,
      ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
      children: node.toArray().map(storedShape),
    }
  }
  return null
}

/** A label's plain text, read by the format's own reader. */
function labelPlainText(label: Y.XmlElement): string {
  const inner = labelDocElement(label)
  if (!inner) return ''
  const read = richTextPlain(JSON.stringify(inner.toArray().map(storedShape)))
  return 'text' in read ? read.text : ''
}

/**
 * FR-CHECK-079 (DR-0068 5d-2): a reader of the plain text of each entry's
 * label in `doc`, as the core reads it (`label_plain_text`): the first
 * label naming the entry in the labels root, read by the format's own
 * reader; empty when it has none, or before the core is loaded. The labels
 * root is scanned once, on the first read, and each label is read once, so
 * reading every entry of a page costs one pass over its labels.
 */
export function entryLabelReader(doc: Y.Doc): (id: string) => string {
  if (!doc.share.has(LABELS_ROOT) || !isWasmLoaded()) return () => ''
  let labels: Map<string, Y.XmlElement> | null = null
  const texts = new Map<string, string>()
  return (id) => {
    const known = texts.get(id)
    if (known !== undefined) return known
    if (!labels) {
      labels = new Map()
      for (const child of doc.getXmlFragment(LABELS_ROOT).toArray()) {
        const named = labelId(child)
        // FR-CHECK-086: of two labels naming one entry, the first.
        if (named !== null && !labels.has(named)) labels.set(named, child as Y.XmlElement)
      }
    }
    const label = labels.get(id)
    const text = label ? labelPlainText(label) : ''
    texts.set(id, text)
    return text
  }
}

/**
 * FR-CHECK-080: remove every label naming one of `ids`, in the caller's
 * transaction, as `remove_labels` in `src/crdt.rs` does. Returns how many
 * were removed.
 */
export function removeEntryLabels(doc: Y.Doc, ids: ReadonlySet<string>): number {
  // A document with no labels root is left without one.
  if (ids.size === 0 || !doc.share.has(LABELS_ROOT)) return 0
  const root = doc.getXmlFragment(LABELS_ROOT)
  const children = root.toArray()
  let removed = 0
  for (let at = children.length - 1; at >= 0; at -= 1) {
    const id = labelId(children[at])
    if (id === null || !ids.has(id)) continue
    root.delete(at, 1)
    removed += 1
  }
  return removed
}

/** Whether every change `transaction` made lies inside a label. */
function onlyInsideLabels(labels: Y.XmlFragment, transaction: Y.Transaction): boolean {
  let changed = false
  for (const type of transaction.changed.keys()) {
    changed = true
    // A root has no item: the labels root itself is not inside a label.
    if (type._item === null || !Y.isParentOf(labels, type._item)) return false
  }
  return changed
}

/**
 * DR-0068, settled by the spike (5d-1): the page editor's undo manager
 * (`manager`, the one Tiptap's undo plugin made) holds the labels root, so
 * removing an entry with its label is one step undo takes back whole
 * (FR-CHECK-080), and takes no transaction whose every change lies inside a
 * label: typing in a label is its own editor's step, and a step held by both
 * managers would go stale once the label's manager undid it. The rule the
 * plugin's manager had still refuses what it refused. The page editor never
 * writes inside an existing label; such a write goes through the core or the
 * label's own editor.
 *
 * Typing so skipped is a new edit of this tab, which drops the page's redo
 * order as a captured step would (the page's timeline dropped it already):
 * the manager's redo stack is cleared, and `redoDropped` told, so the page
 * editor does not read its next step as a redo.
 */
export function holdLabelsInPageHistory(
  doc: Y.Doc,
  manager: Y.UndoManager,
  redoDropped: () => void,
): void {
  const labels = doc.getXmlFragment(LABELS_ROOT)
  manager.addToScope(labels)
  const captures = manager.captureTransaction
  manager.captureTransaction = (transaction) => {
    if (!captures(transaction)) return false
    if (!onlyInsideLabels(labels, transaction)) return true
    const origin: unknown = transaction.origin
    const ownEdit =
      manager.trackedOrigins.has(origin) ||
      (typeof origin === 'object' &&
        origin !== null &&
        manager.trackedOrigins.has(origin.constructor))
    if (ownEdit && !manager.undoing && !manager.redoing && manager.redoStack.length > 0) {
      manager.clear(false, true)
      redoDropped()
    }
    return false
  }
}

/**
 * Bumped when any page document's labels change as `EntryLabels` watches
 * them. Module state, not an instance's: an instance is made inside the
 * derived that first reads it, and Svelte does not track state made in the
 * reaction that reads it.
 */
const relabelled = $state({ count: 0 })

/**
 * The labels of one page's document, read reactively: a lookup is read again
 * when a label is added, removed, or renamed, or gains or loses its `doc`,
 * and not for typing inside a label.
 */
class EntryLabels {
  readonly #doc: Y.Doc

  constructor(doc: Y.Doc) {
    this.#doc = doc
    const root = doc.getXmlFragment(LABELS_ROOT)
    root.observeDeep((events) => {
      const changed = events.some(
        (event) =>
          event.target === root ||
          (event.target instanceof Y.XmlElement &&
            event.target.parent === root),
      )
      if (changed) relabelled.count += 1
    })
  }

  /** The label of entry `id` (FR-CHECK-086), or null when it has none. */
  label(id: string): Y.XmlElement | null {
    void relabelled.count
    return entryLabelElement(this.#doc, id)
  }
}

const byDocument = new WeakMap<Y.Doc, EntryLabels>()

/** The labels of the page whose document `doc` is, read reactively. */
export function entryLabels(doc: Y.Doc): EntryLabels {
  let labels = byDocument.get(doc)
  if (!labels) {
    labels = new EntryLabels(doc)
    byDocument.set(doc, labels)
  }
  return labels
}
