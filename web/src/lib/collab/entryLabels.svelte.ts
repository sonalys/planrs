import * as Y from 'yjs'
import { richTextFromPm, serializeRichText } from '@/lib/api/wasm'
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

/** The XML text form's start: what tells the core a label's rich text. */
export const RICH_TEXT_START = '<rich-text v="1"'

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
}

/**
 * FR-CHECK-081: a label editor's content as the XML text form the core
 * writes over the label (`writeEntryLabel`): its ProseMirror JSON read as
 * the format reads it, which the core makes the format's (`conform`: a node
 * the format does not name is its text); its plain text as one paragraph
 * when the JSON is not read.
 */
export function entryLabelXml(json: unknown, text: string): string {
  const read = richTextFromPm(JSON.stringify(json), 'label')
  if ('tree' in read) {
    const written = serializeRichText(JSON.stringify(read.tree))
    if ('xml' in written) return written.xml
  }
  return `${RICH_TEXT_START}><p>${escapeXml(text)}</p></rich-text>`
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
