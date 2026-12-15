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

export const LABELS_ROOT = richTextRoot('labels')

const LABEL_ELEMENT = 'label'
const LABEL_ID_ATTR = 'id'
const LABEL_DOC_ELEMENT = 'doc'

function labelId(child: unknown): string | null {
  if (!(child instanceof Y.XmlElement) || child.nodeName !== LABEL_ELEMENT) {
    return null
  }
  const id: unknown = child.getAttribute(LABEL_ID_ATTR)
  return typeof id === 'string' && id !== '' ? id : null
}

export function entryLabelElement(doc: Y.Doc, id: string): Y.XmlElement | null {
  for (const child of doc.getXmlFragment(LABELS_ROOT).toArray()) {
    if (labelId(child) === id) return child as Y.XmlElement
  }
  return null
}

export function labelDocElement(label: Y.XmlElement): Y.XmlElement | null {
  for (const child of label.toArray()) {
    if (child instanceof Y.XmlElement && child.nodeName === LABEL_DOC_ELEMENT) {
      return child
    }
  }
  return null
}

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

export function addEntryLabel(doc: Y.Doc, id: string, text: string): void {
  if (entryLabelElement(doc, id)) return
  const inner = ensureLabelDocElement(doc, id)
  appendPlainParagraph(inner, text)
}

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

function labelPlainText(label: Y.XmlElement): string {
  const inner = labelDocElement(label)
  if (!inner) return ''
  const read = richTextPlain(JSON.stringify(inner.toArray().map(storedShape)))
  return 'text' in read ? read.text : ''
}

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
        if (named !== null && !labels.has(named))
          labels.set(named, child as Y.XmlElement)
      }
    }
    const label = labels.get(id)
    const text = label ? labelPlainText(label) : ''
    texts.set(id, text)
    return text
  }
}

export function removeEntryLabels(
  doc: Y.Doc,
  ids: ReadonlySet<string>,
): number {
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

function onlyInsideLabels(
  labels: Y.XmlFragment,
  transaction: Y.Transaction,
): boolean {
  let changed = false
  for (const type of transaction.changed.keys()) {
    changed = true
    if (type._item === null || !Y.isParentOf(labels, type._item)) return false
  }
  return changed
}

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
    if (
      ownEdit &&
      !manager.undoing &&
      !manager.redoing &&
      manager.redoStack.length > 0
    ) {
      manager.clear(false, true)
      redoDropped()
    }
    return false
  }
}

const relabelled = $state({ count: 0 })

function ancestorLabelId(
  root: Y.XmlFragment,
  target: unknown,
): string | null {
  let cursor = target as { parent?: unknown } | null
  while (cursor && cursor !== root) {
    if (cursor.parent === root) return labelId(cursor)
    cursor = (cursor.parent as { parent?: unknown } | null) ?? null
  }
  return null
}

class EntryLabels {
  readonly #doc: Y.Doc
  readonly #contentListeners = new Map<string, Set<() => void>>()

  constructor(doc: Y.Doc) {
    this.#doc = doc
    const root = doc.getXmlFragment(LABELS_ROOT)
    root.observeDeep((events) => {
      let structural = false
      const touched = new Set<string>()
      for (const event of events) {
        if (
          event.target === root ||
          (event.target instanceof Y.XmlElement && event.target.parent === root)
        ) {
          structural = true
        }
        const id = ancestorLabelId(root, event.target)
        if (id !== null) touched.add(id)
      }
      if (structural) relabelled.count += 1
      for (const id of touched) {
        const listeners = this.#contentListeners.get(id)
        if (!listeners) continue
        for (const listener of [...listeners]) listener()
      }
    })
  }

  label(id: string): Y.XmlElement | null {
    void relabelled.count
    return entryLabelElement(this.#doc, id)
  }

  onLabelChange(id: string, listener: () => void): () => void {
    let listeners = this.#contentListeners.get(id)
    if (!listeners) {
      listeners = new Set()
      this.#contentListeners.set(id, listeners)
    }
    listeners.add(listener)
    return () => {
      const current = this.#contentListeners.get(id)
      if (!current) return
      current.delete(listener)
      if (current.size === 0) this.#contentListeners.delete(id)
    }
  }
}

const byDocument = new WeakMap<Y.Doc, EntryLabels>()

export function entryLabels(doc: Y.Doc): EntryLabels {
  let labels = byDocument.get(doc)
  if (!labels) {
    labels = new EntryLabels(doc)
    byDocument.set(doc, labels)
  }
  return labels
}
