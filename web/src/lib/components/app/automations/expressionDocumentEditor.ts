/**
 * The expression field's editor on documents (DR-0074 decision 7): a Tiptap
 * editor of the format's schema (`expressionSchema.ts`) whose document is
 * the expression. The core converts and checks it, one call a change: the
 * field hands its JSON and gets the stored XML, the problems in positions,
 * and the canonical document when it differs, which replaces the field's in
 * the same undo step, so the positions the core gives are always those of
 * the document shown. The field keeps no offset map and reads no Rhai.
 *
 * Every Tiptap import of the field is in this module and the schema's,
 * which the field loads when it first mounts.
 */
import { Editor, Extension } from '@tiptap/core'
import { closeHistory, history, redo, undo } from '@tiptap/pm/history'
import { Fragment, type Node as ProseMirrorNode, type Schema, Slice } from '@tiptap/pm/model'
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from '@tiptap/pm/state'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import {
  checkExpressionDoc,
  completeExpressionDoc,
  type ExpressionCaretPlace,
  type ExpressionContext,
  type ExpressionDocumentCheck,
  type ExpressionDocumentCompletions,
  type ExpressionImport,
  type ExpressionPmNode,
  expressionRhaiOf,
  expressionXmlFromPm,
  importExpressionText,
} from '@/lib/api/wasm'
import type { Completion, Diagnostic } from '@/lib/models/automations/automations'
import { blockOf, type ExpressionNames, expressionExtensions } from '@/lib/models/automations/expressionSchema'

export interface ExpressionDocumentEditorOptions {
  element: HTMLElement
  /** The document shown first, as the core reads it from the stored XML. */
  doc: ExpressionPmNode
  /** The language service's context now: types, item, and labels. */
  context: () => ExpressionContext
  /** The names the nodes are drawn with now. */
  names: () => ExpressionNames
  /** After each change of the document by the writer. */
  onChange: () => void
  /** The caret moved with no change of the document. */
  onSelect: () => void
  /**
   * A key pressed in the field, before the editor's own handling; true when
   * the field took it (and prevented what it does by default).
   */
  onKeyDown: (event: KeyboardEvent) => boolean
  onBlur: () => void
  /** A paste refused, and why (FR-AUTO-220): nothing was changed. */
  onRefused: (message: string) => void
}

/** The attributes the field sets on the editable element. */
export type ExpressionAttributes = Record<string, string | undefined>

/** What the field says of its document: the check's problems, in positions. */
export interface ExpressionFindings {
  /** The stored XML of the document shown; null when the core read none. */
  xml: string | null
  diagnostics: Diagnostic[]
  /** The check's answer, when the core read the document. */
  check: ExpressionDocumentCheck | null
}

export interface ExpressionDocumentEditor {
  /** The Tiptap editor, for tests. */
  readonly editor: Editor
  /** The field's ProseMirror JSON. */
  doc(): ExpressionPmNode
  /** What the last check of the document shown found. */
  findings(): ExpressionFindings
  /**
   * Shows `doc`, unless it is the document shown; not undoable. False, and
   * nothing shown, when `doc` is of the other kind (a text value for an
   * expression, or the reverse): the editor holds its opening kind only
   * (`ExpressionSchemaOptions.block`), so the field makes a new one.
   */
  setDoc(doc: ExpressionPmNode): boolean
  /** Checks the document again (the context changed); not undoable. */
  recheck(): void
  /** The caret's position. */
  caret(): number
  /**
   * What can be written at the caret, and where it is (code, a text
   * value's text, or a string or comment of code), each range in positions;
   * null when the core read no document.
   */
  completions(): { place: ExpressionCaretPlace; completions: Completion[] } | null
  /**
   * `@` and the name written after it, right before the caret, where `@`
   * picks a user: in code (FR-AUTO-109), never in a string, a comment, or a
   * text value's text.
   */
  mentionQuery(): { from: number; to: number; query: string } | null
  /**
   * The user node in place of `from..to` (the `@` and its query), a
   * `user(` written right before it and the `)` right after it taken in.
   */
  insertUser(from: number, to: number, id: string): void
  /**
   * `#` and the words written after it, right before the caret, where `#`
   * picks a value (`FR-AUTO-116`): in code or a text value's text, never in
   * a string or a comment. `column` when the `#` is right after a `.` in
   * code, where it picks a row's field, with the value node before the `.`.
   */
  valueQuery(): ValueQuery | null
  /**
   * The node `type` in place of `from..to` (the `#` and its query), in one
   * undo step: an `old(` written right before it, and the `)` right after,
   * taken in as `of="old"`; in a text value, a node it cannot hold inside
   * a `code`.
   */
  insertValue(from: number, to: number, type: 'value' | 'item' | 'column', attrs: Record<string, string>): void
  /** A completion written: its text read as a paste is, its nodes lifted. */
  acceptCompletion(completion: Completion): void
  /** Draws each node with the current names. */
  redraw(): void
  setAttributes(attributes: ExpressionAttributes): void
  focus(): void
  destroy(): void
}

/** Where `#` is written, and what it picks there. */
export interface ValueQuery {
  from: number
  to: number
  query: string
  /** A row's field, right after a `.` in code. */
  column: boolean
  /** The attributes of the `value` node right before that `.`, if one is. */
  before: Readonly<Record<string, unknown>> | null
}

/** A transaction that sets the document from outside: no `onChange`. */
const EXTERNAL = 'expressionExternal'

interface CheckState {
  findings: ExpressionFindings
  decorations: DecorationSet
}

const checkKey = new PluginKey<CheckState>('expressionCheck')
/** The canonical document replacing the field's: its check is the last one. */
const canonicalKey = new PluginKey('expressionCanonical')
/** Check again, or draw the last check again (after a composition). */
const recheckKey = new PluginKey<'check' | 'draw'>('expressionRecheck')

/**
 * How long after a composition ends its text is drawn: past ProseMirror's
 * own compose end (20 ms), which reads the composition's last text.
 */
export const COMPOSE_END_MS = 50

/** The position past the field's content: where an error at the end is. */
export function contentEnd(doc: ProseMirrorNode): number {
  // The block's content starts at 1 and ends one before its closing edge.
  return doc.content.size - 1
}

/** Whether a diagnostic is the whole field's (a limit, `0..0`). */
export function isWholeField(diagnostic: Diagnostic): boolean {
  return diagnostic.from === 0 && diagnostic.to === 0
}

/**
 * What the field says when the core throws checking (a context it cannot
 * read: malformed, or types, expected type, or labels over its limit): the
 * whole field's problem, the writer's document still stored, and typing
 * never broken.
 */
function uncheckedFindings(doc: ExpressionPmNode): ExpressionFindings {
  let xml: string | null = null
  try {
    const converted = expressionXmlFromPm(doc)
    if ('xml' in converted) xml = converted.xml
  } catch {
    xml = null
  }
  return {
    xml,
    diagnostics: [
      { from: 0, to: 0, severity: 'error', message: 'This expression cannot be checked.' },
    ],
    check: null,
  }
}

/** The check of `doc`: one call of the core. */
function runCheck(doc: ProseMirrorNode, context: ExpressionContext): ExpressionFindings {
  const json = doc.toJSON() as ExpressionPmNode
  let answer: ReturnType<typeof checkExpressionDoc>
  try {
    answer = checkExpressionDoc(json, context)
  } catch {
    return uncheckedFindings(json)
  }
  if ('error' in answer) {
    const message =
      answer.error === 'tooLarge'
        ? 'This expression is too long to read.'
        : answer.error === 'itemName'
          ? 'This For each’s item name cannot be read.'
          : 'This expression cannot be read.'
    return {
      xml: null,
      diagnostics: [{ from: 0, to: 0, severity: 'error', message }],
      check: null,
    }
  }
  return { xml: answer.xml, diagnostics: answer.diagnostics, check: answer }
}

/**
 * Decorations for `diagnostics` (positions of `doc`), never colour alone
 * (a wavy or dotted line, and the message below the field): a node whole
 * when the range covers it, the characters of text otherwise, both when it
 * spans both (decision 7). A problem of no width marks the character after
 * it, or the field's end with a mark of its own; a limit (`0..0`) is the
 * whole field's, drawn on the editor itself (see `rootAttributes`).
 */
export function diagnosticDecorations(
  doc: ProseMirrorNode,
  diagnostics: readonly Diagnostic[],
): DecorationSet {
  const end = contentEnd(doc)
  const decorations: Decoration[] = []
  // Warnings first, so an error over the same place is the class read last.
  const ordered = [...diagnostics].sort((left, right) =>
    left.severity === right.severity ? 0 : left.severity === 'warning' ? -1 : 1,
  )
  for (const diagnostic of ordered) {
    if (isWholeField(diagnostic)) continue
    const attrs = { class: `expression-mark expression-mark-${diagnostic.severity}` }
    const from = Math.max(0, Math.min(diagnostic.from, end))
    let to = Math.max(from, Math.min(diagnostic.to, doc.content.size))
    if (from === to) {
      if (from >= end) {
        // Something is missing at the end: a mark there, with no text.
        decorations.push(
          Decoration.widget(end, () => {
            const mark = document.createElement('span')
            mark.className = `expression-end-mark ${attrs.class}`
            mark.setAttribute('aria-hidden', 'true')
            return mark
          }, { side: -1, key: `end-${diagnostic.severity}` }),
        )
        continue
      }
      to = from + 1
    }
    doc.nodesBetween(from, to, (node, pos) => {
      if (node.isText) {
        const start = Math.max(pos, from)
        const stop = Math.min(pos + node.nodeSize, to)
        if (start < stop) decorations.push(Decoration.inline(start, stop, attrs))
        return false
      }
      const whole = from <= pos && pos + node.nodeSize <= to
      if (whole && (node.isInline || node.type.name === 'template')) {
        decorations.push(Decoration.node(pos, pos + node.nodeSize, attrs))
        return false
      }
      return true
    })
  }
  return DecorationSet.create(doc, decorations)
}

/** The editor's own classes: empty, and wrong as a whole. */
function rootAttributes(state: EditorState): Record<string, string> {
  const classes = ['expression-text']
  if (state.doc.firstChild?.childCount === 0) classes.push('is-empty')
  const findings = checkKey.getState(state)?.findings
  if (findings?.diagnostics.some((entry) => isWholeField(entry) && entry.severity === 'error'))
    classes.push('expression-whole-error')
  return { class: classes.join(' ') }
}

/** A typed character that can complete a node's spelling: a name's or `)`. */
const COMPLETES = /[A-Za-z0-9_)]$/
/** A change's call written right before a value: `old(`, not `x.old(`. */
const CHANGE_CALL = /(?:^|[^A-Za-z0-9_.])(?:old|added|removed|edited)\($/

/** The inline content of an imported document's paragraph. */
function importedContent(
  state: EditorState,
  rhai: string,
  item: string,
): Fragment | null {
  const imported = importExpressionText(rhai, item, false)
  if (!('doc' in imported)) return null
  return state.schema.nodeFromJSON(imported.doc).firstChild?.content ?? null
}

/** Whether `fragment` holds a node, not only text. */
function holdsNode(fragment: Fragment): boolean {
  let found = false
  fragment.forEach((node) => {
    if (!node.isText) found = true
  })
  return found
}

/**
 * FR-AUTO-214 (DR-0074 decision 6, "lifting as the writer types"): `text`
 * typed at `from..to` of code, as one transaction with the text that it
 * completes replaced by the node it spells (`user("<id>")`'s bracket, a
 * value's name of ids' last character, or the `)` of `old(` around a value
 * alone), so one undo takes both back; null when it completes none. The
 * core imports the code text around the caret: the field reads no Rhai.
 */
export function liftedInput(
  state: EditorState,
  from: number,
  to: number,
  text: string,
  item: string,
): Transaction | null {
  const $from = state.doc.resolve(from)
  if ($from.parent.type.name !== 'paragraph' || !COMPLETES.test(text)) return null
  const tr = state.tr.insertText(text, from, to)
  const caret = from + text.length
  const $caret = tr.doc.resolve(caret)
  const run = $caret.parent.childBefore($caret.parentOffset)
  if (!run.node?.isText) return null
  const runFrom = $caret.start() + run.offset
  // Only the run up to the caret is read and replaced: what follows the
  // caret stays as it is, so the caret stays right after what was typed
  // even when a name spelled after it would lift too.
  const rhai = (run.node.text ?? '').slice(0, caret - runFrom)
  // A name's character typed inside a word is no name's end.
  const next = tr.doc.textBetween(caret, Math.min(caret + 1, $caret.end()))
  if (/[A-Za-z0-9_]$/.test(text) && /^[A-Za-z0-9_]/.test(next)) return null
  let windowFrom = runFrom
  let lifted: Fragment | null = null
  // The `)` of a change's call around the value right before it.
  const before = state.doc.resolve(from).nodeBefore
  if (text.endsWith(')') && caret - text.length === runFrom && before?.type.name === 'value' && !before.attrs.of) {
    const $value = tr.doc.resolve(runFrom - before.nodeSize)
    const call = $value.nodeBefore
    if (call?.isText && CHANGE_CALL.test(call.text ?? '')) {
      const valueRhai = expressionRhaiOf(
        { type: 'doc', content: [{ type: 'paragraph', content: [before.toJSON()] }] },
        item,
      )
      if (valueRhai === null) return null
      windowFrom = $value.pos - call.nodeSize
      lifted = importedContent(state, `${call.text}${valueRhai}${rhai}`, item)
      let changed = false
      lifted?.forEach((node) => {
        if (node.type.name === 'value' && node.attrs.of) changed = true
      })
      if (!changed) return null
    }
  }
  if (!lifted) {
    // Only text that may spell a node is handed to the core.
    if (!rhai.includes('v_') && !rhai.includes('user(')) return null
    lifted = importedContent(state, rhai, item)
    if (!lifted || !holdsNode(lifted)) return null
  }
  tr.replaceWith(windowFrom, caret, lifted)
  tr.setSelection(TextSelection.create(tr.doc, windowFrom + lifted.size))
  return tr
}

/** Line breaks as a clipboard may write them, as the field writes them. */
function droppedText(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/**
 * A slice of the field as a document of its own: its block (a paragraph or
 * a template) whole, or its inline content in a block of `blockType`.
 */
export function sliceDocument(slice: Slice, blockType: string): ExpressionPmNode {
  const first = slice.content.firstChild
  if (first?.isBlock) return { type: 'doc', content: [first.toJSON() as ExpressionPmNode] }
  const content = slice.content.toJSON() as ExpressionPmNode[] | null
  return { type: 'doc', content: [content ? { type: blockType, content } : { type: blockType }] }
}

/** Whether clipboard HTML is a fragment copied from an expression field. */
function isExpressionFragment(html: string): boolean {
  return html.includes('data-pm-slice') && html.includes('data-expression=')
}

/**
 * What pasted plain text inserts where the selection is (DR-0074 decision
 * 6): in code, the text read as Rhai once, each spelled node lifted
 * (FR-AUTO-209); in a text value's text, the text as it is. Text holding a
 * character XML forbids, or too long, is refused before anything is read
 * (FR-AUTO-220): `{ refused }`, and nothing changes.
 */
export function pastedText(
  state: EditorState,
  text: string,
  item: string,
): { slice: Slice } | { refused: string } {
  // A selection of the whole document (select all) is in its block.
  const inTemplate = kindAt(state) === 'template'
  const imported = importExpressionText(text, item, inTemplate)
  if ('error' in imported) return { refused: refusalOf(imported) }
  if (inTemplate) return { slice: new Slice(Fragment.from(text ? state.schema.text(text) : []), 0, 0) }
  const content = 'doc' in imported ? state.schema.nodeFromJSON(imported.doc).firstChild?.content : null
  return { slice: new Slice(content ?? Fragment.empty, 0, 0) }
}

/** Why an import refused what was pasted (FR-AUTO-220): nothing was pasted. */
function refusalOf(imported: Extract<ExpressionImport, { error: string }>): string {
  return imported.error === 'forbidden'
    ? imported.message
    : imported.error === 'tooLarge'
      ? 'The text is too long to paste into an expression: nothing was pasted.'
      : 'This For each’s item name cannot be read: nothing was pasted.'
}

/** An expression (code) or a text value: the kind of what the selection is in. */
function kindAt(state: EditorState): 'paragraph' | 'template' {
  const { $from } = state.selection
  const parent = $from.parent.inlineContent ? $from.parent : state.doc.firstChild
  return parent?.type.name === 'template' ? 'template' : 'paragraph'
}

/**
 * The kind of field a fragment was copied from: its HTML's outer element
 * (ProseMirror's `data-pm-slice`) is the block a selection was copied out
 * of. A node copied alone has none: an interpolation is a text value's, a
 * column or a user is code's; null when the fragment fits both (a value or
 * an item alone).
 */
function fragmentKind(html: string): 'paragraph' | 'template' | null {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  const outer = body.querySelector('[data-pm-slice]')
  if (outer?.tagName === 'P') return 'paragraph'
  if (outer?.getAttribute('data-expression') === 'template') return 'template'
  if (body.querySelector('[data-expression="code"]')) return 'template'
  if (
    body.querySelector(
      '[data-expression="column"], [data-expression="user"], [data-expression="plugin"]',
    )
  ) {
    return 'paragraph'
  }
  return null
}

/**
 * What a fragment copied from an expression field inserts where the
 * selection is (FR-AUTO-219): `slice` (its HTML read by the schema), held
 * to FR-AUTO-220 as plain text is (its text, or the Rhai copied with it,
 * holding a character XML forbids, or too long, refuses it). A fragment of
 * the other kind keeps what it means, no node of it dropped: it is read
 * from the Rhai copied with it (`text`), never from `slice`, which the
 * schema fitted to the field: a text value's pasted into code is a template
 * string, each spelled node lifted; code pasted into a text value is an
 * interpolation of it.
 */
export function pastedFragment(
  state: EditorState,
  slice: Slice,
  clipboard: { html: string; text: string },
  item: string,
): { slice: Slice } | { refused: string } {
  for (const held of [slice.content.textBetween(0, slice.content.size, '\n', ''), clipboard.text]) {
    const checked = importExpressionText(held, item, true)
    if ('error' in checked) return { refused: refusalOf(checked) }
  }
  const target = kindAt(state)
  const source = fragmentKind(clipboard.html)
  if (source === null || source === target) return { slice }
  if (target === 'paragraph') return pastedText(state, clipboard.text, item)
  const imported = importExpressionText(clipboard.text, item, false)
  if ('error' in imported) return { refused: refusalOf(imported) }
  const content = 'doc' in imported ? state.schema.nodeFromJSON(imported.doc).firstChild?.content : null
  if (!content || content.size === 0) return { slice: Slice.empty }
  const code = state.schema.nodes.code.createChecked(null, content)
  return { slice: new Slice(Fragment.from(code), 0, 0) }
}

/** The Rhai a slice generates, as copying writes it (decision 7). */
export function copiedRhai(schema: Schema, slice: Slice, blockType: string, item: string): string {
  const doc = sliceDocument(slice, blockType)
  try {
    schema.nodeFromJSON(doc).check()
  } catch {
    return slice.content.textBetween(0, slice.content.size, '\n')
  }
  return expressionRhaiOf(doc, item) ?? slice.content.textBetween(0, slice.content.size, '\n')
}

export function createExpressionDocumentEditor(
  options: ExpressionDocumentEditorOptions,
): ExpressionDocumentEditor {
  const drawn = new Set<() => void>()
  let composing = false
  /** The draw after a composition, once ProseMirror's own compose end is past. */
  let composeEnd: ReturnType<typeof setTimeout> | null = null
  /** The document's one kind of block, its opening document's. */
  const block = blockOf(options.doc)

  const findingsOf = (state: EditorState, findings: ExpressionFindings): CheckState => ({
    findings,
    decorations: diagnosticDecorations(state.doc, findings.diagnostics),
  })

  const ExpressionChecking = Extension.create({
    name: 'expressionChecking',
    priority: 1000,
    addKeyboardShortcuts() {
      const newline = (): boolean => {
        const { state, view } = this.editor
        view.dispatch(state.tr.insertText('\n').scrollIntoView())
        return true
      }
      return {
        // An expression and a text value may run over lines.
        Enter: newline,
        'Shift-Enter': newline,
        'Mod-z': () => undo(this.editor.state, this.editor.view.dispatch),
        'Mod-y': () => redo(this.editor.state, this.editor.view.dispatch),
        'Shift-Mod-z': () => redo(this.editor.state, this.editor.view.dispatch),
      }
    },
    addProseMirrorPlugins() {
      return [
        history(),
        new Plugin<CheckState>({
          key: checkKey,
          state: {
            init: (_config, state) => findingsOf(state, runCheck(state.doc, options.context())),
            apply: (tr, previous, _old, next) => {
              // The canonical document the last check gave: that check's
              // positions are this document's.
              if (tr.getMeta(canonicalKey)) {
                const findings = previous.findings.check
                  ? {
                      ...previous.findings,
                      check: { ...previous.findings.check, canonical: null },
                    }
                  : previous.findings
                return findingsOf(next, findings)
              }
              const recheck = tr.getMeta(recheckKey) as 'check' | 'draw' | undefined
              if (!tr.docChanged && !recheck) {
                return {
                  findings: previous.findings,
                  decorations: previous.decorations.map(tr.mapping, tr.doc),
                }
              }
              const findings =
                recheck === 'draw' ? previous.findings : runCheck(next.doc, options.context())
              // While an input method composes, nothing is redrawn under it:
              // the marks follow the text, and are drawn once it is done.
              if (composing && recheck !== 'draw') {
                return { findings, decorations: previous.decorations.map(tr.mapping, tr.doc) }
              }
              // A document the core canonicalizes is replaced first; its
              // marks are drawn then.
              if (findings.check?.canonical) return { findings, decorations: DecorationSet.empty }
              return findingsOf(next, findings)
            },
          },
          appendTransaction: (_transactions, _old, state) => {
            const canonical = checkKey.getState(state)?.findings.check?.canonical
            if (!canonical || composing) return null
            return replaceWithCanonical(state, canonical)
          },
          props: {
            decorations: (state) => checkKey.getState(state)?.decorations,
            attributes: rootAttributes,
          },
        }),
      ]
    },
  })

  /**
   * The canonical document in place of the field's, in the transaction
   * appended to the change (one undo step with it). Only the part that
   * differs is replaced, so the selection (a caret or a range) is mapped
   * through the replacement: what it was on, it is on still.
   */
  function replaceWithCanonical(state: EditorState, canonical: ExpressionPmNode): Transaction {
    const doc = state.schema.nodeFromJSON(canonical)
    const tr = state.tr.setMeta(canonicalKey, true)
    const start = state.doc.content.findDiffStart(doc.content)
    const ends = state.doc.content.findDiffEnd(doc.content)
    if (start === null || !ends) return tr
    let { a: endA, b: endB } = ends
    // Where the two ends overlap (a repeated run), both move past the start.
    const overlap = start - Math.min(endA, endB)
    if (overlap > 0) {
      endA += overlap
      endB += overlap
    }
    try {
      return tr.replace(start, endA, doc.slice(start, endB))
    } catch {
      // A replacement the field's schema does not fit: the whole document.
      const whole = state.tr.replaceWith(0, state.doc.content.size, doc.content)
      const at = Math.min(Math.max(state.selection.head, 1), whole.doc.content.size - 1)
      return whole.setSelection(TextSelection.near(whole.doc.resolve(at))).setMeta(canonicalKey, true)
    }
  }

  /**
   * What the core completes at `position` of `doc`; null when it read no
   * document, or threw (a context it cannot read: typing goes on), or when
   * `doc` is not canonical: its answer's positions are then the canonical
   * document's, not those shown, so nothing is offered.
   */
  function completedAt(doc: ProseMirrorNode, position: number): ExpressionDocumentCompletions | null {
    try {
      const answer = completeExpressionDoc(doc.toJSON() as ExpressionPmNode, position, options.context())
      return 'error' in answer || answer.canonical !== null ? null : answer
    } catch {
      return null
    }
  }

  const editor: Editor = new Editor({
    element: options.element,
    extensions: [
      ...expressionExtensions({ names: options.names, drawn, block }),
      ExpressionChecking,
    ],
    content: options.doc,
    enableInputRules: false,
    enablePasteRules: false,
    editorProps: {
      // FR-AUTO-214: text that completes a node's spelling is lifted into
      // the node with the character typed; never while an input method
      // composes, whose text is its own until it is done.
      handleTextInput: (view: EditorView, from, to, text) => {
        if (composing || view.composing) return false
        let tr: Transaction | null = null
        try {
          tr = liftedInput(view.state, from, to, text, options.context().item)
        } catch {
          // The core threw: the character is typed as it is.
          tr = null
        }
        if (!tr) return false
        view.dispatch(tr.scrollIntoView())
        return true
      },
      // Copying writes the selection's Rhai as plain text, and its fragment
      // (ProseMirror's HTML of the format's nodes) for planrs.
      clipboardTextSerializer: (slice, view) =>
        copiedRhai(
          view.state.schema,
          slice,
          view.state.doc.firstChild?.type.name ?? 'paragraph',
          options.context().item,
        ),
      // FR-AUTO-219: a fragment copied from a field pastes as its nodes,
      // as they were copied (ProseMirror reads its HTML by the schema),
      // held to FR-AUTO-220 and kept whole across kinds (`pastedFragment`);
      // FR-AUTO-209, FR-AUTO-220: plain text is imported, or refused.
      handlePaste: (view, event, slice) => {
        const html = event.clipboardData?.getData('text/html') ?? ''
        const item = options.context().item
        let pasted: { slice: Slice } | { refused: string }
        const text = droppedText(event.clipboardData?.getData('text/plain') ?? '')
        if (isExpressionFragment(html)) {
          pasted = pastedFragment(view.state, slice, { html, text }, item)
          if ('slice' in pasted && pasted.slice === slice) return false
        } else {
          if (text === '') return true
          pasted = pastedText(view.state, text, item)
        }
        if ('refused' in pasted) {
          options.onRefused(pasted.refused)
          return true
        }
        view.dispatch(view.state.tr.replaceSelection(pasted.slice).scrollIntoView())
        return true
      },
      // What is dropped from elsewhere is read as a paste of it is; what is
      // moved inside the field stays as it is.
      handleDrop: (view, event, slice, moved) => {
        if (moved) return false
        const html = event.dataTransfer?.getData('text/html') ?? ''
        const fragment = isExpressionFragment(html)
        const text = droppedText(event.dataTransfer?.getData('text/plain') ?? '')
        const at = view.posAtCoords({ left: event.clientX, top: event.clientY })
        if ((!fragment && text === '') || !at) return true
        const pos = Math.min(Math.max(at.pos, 1), view.state.doc.content.size - 1)
        const placed = view.state.tr.setSelection(TextSelection.create(view.state.doc, pos))
        const item = options.context().item
        const pasted = fragment
          ? pastedFragment(view.state.apply(placed), slice, { html, text }, item)
          : pastedText(view.state.apply(placed), text, item)
        if ('refused' in pasted) {
          options.onRefused(pasted.refused)
          return true
        }
        view.dispatch(placed.replaceSelection(pasted.slice).scrollIntoView())
        view.focus()
        return true
      },
      handleDOMEvents: {
        keydown: (_view, event) => {
          if (options.onKeyDown(event)) return true
          // Escape is no key of the field's: leave it, not prevented, to
          // the page or the dialog around it.
          return event.key === 'Escape'
        },
        compositionstart: () => {
          composing = true
          if (composeEnd) clearTimeout(composeEnd)
          composeEnd = null
          return false
        },
        compositionend: (view) => {
          composing = false
          // What a composition changed is checked already; it is drawn,
          // and canonicalized, once the input method is done: after
          // ProseMirror has read the composition's last text (its own
          // compose end, 20 ms on), never under it.
          if (composeEnd) clearTimeout(composeEnd)
          composeEnd = setTimeout(() => {
            composeEnd = null
            if (editor.isDestroyed || composing || view.composing) return
            const { state } = view
            const canonical = checkKey.getState(state)?.findings.check?.canonical
            view.dispatch(
              canonical
                ? replaceWithCanonical(state, canonical)
                : state.tr.setMeta(recheckKey, 'draw').setMeta('addToHistory', false),
            )
          }, COMPOSE_END_MS)
          return false
        },
      },
    },
    onUpdate: ({ transaction }) => {
      if (!transaction.docChanged || transaction.getMeta(EXTERNAL)) return
      options.onChange()
    },
    onSelectionUpdate: ({ transaction }) => {
      if (!transaction.docChanged) options.onSelect()
    },
    onBlur: () => options.onBlur(),
  })

  return {
    editor,
    doc: () => editor.state.doc.toJSON() as ExpressionPmNode,
    findings: () =>
      checkKey.getState(editor.state)?.findings ?? { xml: null, diagnostics: [], check: null },
    setDoc(next) {
      if (blockOf(next) !== block) return false
      const { state, view } = editor
      const doc = state.schema.nodeFromJSON(next)
      if (doc.eq(state.doc)) return true
      view.dispatch(
        state.tr
          .replaceWith(0, state.doc.content.size, doc.content)
          .setMeta('addToHistory', false)
          .setMeta(EXTERNAL, true),
      )
      return true
    },
    recheck() {
      if (editor.isDestroyed) return
      const { state, view } = editor
      view.dispatch(state.tr.setMeta(recheckKey, 'check').setMeta('addToHistory', false))
    },
    caret: () => editor.state.selection.head,
    completions() {
      const answer = completedAt(editor.state.doc, editor.state.selection.head)
      return answer ? { place: answer.place, completions: answer.completions } : null
    },
    mentionQuery() {
      const { state } = editor
      const { $head, empty } = state.selection
      if (!empty || $head.parent.type.name !== 'paragraph') return null
      const before = $head.parent.textBetween(0, $head.parentOffset, null, '\ufffc')
      const found = /@([\p{L}\p{N}_.-]*)$/u.exec(before)
      if (!found) return null
      const from = $head.pos - found[0].length
      // Where the `@` is typed: a user is picked only in code.
      if (completedAt(state.doc, from)?.place !== 'code') return null
      return { from, to: $head.pos, query: found[1] ?? '' }
    },
    insertUser(from, to, id) {
      const { state, view } = editor
      const $from = state.doc.resolve(from)
      const before = $from.parent.textBetween(0, $from.parentOffset, null, '\ufffc')
      // `user(@ana)` is the call the node is: it is not written twice.
      const call = /(?:^|[^\p{L}\p{N}_.])user\($/u.test(before)
      const start = call ? from - 'user('.length : from
      const end = call && state.doc.textBetween(to, Math.min(to + 1, state.doc.content.size)) === ')' ? to + 1 : to
      const node = state.schema.nodes.user.create({ id })
      const tr = state.tr.replaceWith(start, end, node)
      tr.setSelection(TextSelection.create(tr.doc, start + node.nodeSize))
      view.dispatch(tr.scrollIntoView())
    },
    valueQuery() {
      const { state } = editor
      const { $head, empty } = state.selection
      if (!empty || !$head.parent.isTextblock) return null
      const before = $head.parent.textBetween(0, $head.parentOffset, null, '￼')
      // Words, one space apart: a space after the last ends the query.
      const found = /#((?:[\p{L}\p{N}_:-]+(?: [\p{L}\p{N}_:-]+)*)?)$/u.exec(before)
      if (!found) return null
      const from = $head.pos - found[0].length
      // Where the `#` is typed: code, or a text value's text (the core's).
      const place = completedAt(state.doc, from)?.place
      if (place !== 'code' && place !== 'template') return null
      const column = place === 'code' && before.slice(0, before.length - found[0].length).endsWith('.')
      const node = column ? state.doc.resolve(from - 1).nodeBefore : null
      return {
        from,
        to: $head.pos,
        query: found[1] ?? '',
        column,
        before: node?.type.name === 'value' ? node.attrs : null,
      }
    },
    insertValue(from, to, type, attrs) {
      const { state, view } = editor
      const $from = state.doc.resolve(from)
      const before = $from.parent.textBetween(0, $from.parentOffset, null, '￼')
      // `old(#Status)` is the node with `of="old"`: `old(` is not written twice.
      const old = type !== 'column' && /(?:^|[^\p{L}\p{N}_.])old\($/u.test(before)
      const start = old ? from - 'old('.length : from
      const end = old && state.doc.textBetween(to, Math.min(to + 1, state.doc.content.size)) === ')' ? to + 1 : to
      const atom = state.schema.nodes[type].create(old ? { ...attrs, of: 'old' } : attrs)
      // A text value holds a value and an item; anything else in a `code`.
      const $start = state.doc.resolve(start)
      const node = $start.parent.canReplaceWith($start.index(), $start.index(), atom.type)
        ? atom
        : state.schema.nodes.code.create(null, atom)
      // Its own undo step, apart from the `#` and the query typed before it.
      const tr = closeHistory(state.tr).replaceWith(start, end, node)
      tr.setSelection(TextSelection.create(tr.doc, start + node.nodeSize))
      view.dispatch(tr.scrollIntoView())
    },
    acceptCompletion(completion) {
      const { state, view } = editor
      const imported = importExpressionText(completion.insert, options.context().item, false)
      const fragment =
        'doc' in imported
          ? state.schema.nodeFromJSON(imported.doc).firstChild?.content
          : undefined
      const tr = fragment
        ? state.tr.replaceWith(completion.from, completion.to, fragment)
        : state.tr.insertText(completion.insert, completion.from, completion.to)
      const size = fragment ? fragment.size : completion.insert.length
      tr.setSelection(TextSelection.create(tr.doc, completion.from + size))
      view.dispatch(tr.scrollIntoView())
    },
    redraw() {
      for (const draw of drawn) draw()
    },
    setAttributes(attributes) {
      if (editor.isDestroyed) return
      const defined: Record<string, string> = {}
      for (const [name, entry] of Object.entries(attributes))
        if (entry !== undefined) defined[name] = entry
      editor.view.setProps({ attributes: defined })
    },
    focus() {
      editor.view.focus()
    },
    destroy() {
      if (composeEnd) clearTimeout(composeEnd)
      drawn.clear()
      editor.destroy()
    },
  }
}
